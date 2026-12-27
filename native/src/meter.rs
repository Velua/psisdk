//! One budget per build. Charge only Wasm compiler execution and live linear
//! memory. Host work, JIT compilation, tables, and reserved address space are
//! outside these two measurements.
use super::Job;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicU64, Ordering::Relaxed},
};
use wasmtime::{InstancePre, ResourceLimiter, Result, Store, Trap};

pub(super) struct Budget {
    metered: bool,
    gas_limit: Option<u64>,
    used: AtomicU64,
    exclusive: Mutex<()>,
    memory: Option<Arc<Pool>>,
}

impl Budget {
    pub(super) fn new(memory: Option<u64>, gas_limit: Option<u64>, meter: bool) -> Self {
        Self {
            metered: meter || gas_limit.is_some(),
            gas_limit,
            used: AtomicU64::new(0),
            exclusive: Mutex::new(()),
            memory: (meter || memory.is_some()).then(|| {
                Arc::new(Pool {
                    limit: memory,
                    live: AtomicU64::new(0),
                    peak: AtomicU64::new(0),
                })
            }),
        }
    }

    pub(super) fn gas_used(&self) -> u64 {
        self.used.load(Relaxed)
    }

    pub(super) fn peak_memory(&self) -> u64 {
        self.memory.as_ref().map_or(0, |m| m.peak.load(Relaxed))
    }

    pub(super) fn stats(&self) -> String {
        let mut stats = String::new();
        if self.metered {
            stats.push_str(&format!(" gas_used={}", self.gas_used()));
        }
        if let Some(cap) = self.gas_limit {
            stats.push_str(&format!(" gas_limit={cap}"));
        }
        if let Some(pool) = &self.memory {
            stats.push_str(&format!(" wasm_peak_bytes={}", self.peak_memory()));
            if let Some(cap) = pool.limit {
                stats.push_str(&format!(" wasm_limit_bytes={cap}"));
            }
        }
        stats
    }

    pub(super) fn invoke(&self, command: &InstancePre<Job>, mut job: Job) -> Result<()> {
        // Synchronous Wasmtime fuel belongs to one Store. With a hard cap
        // only, give one command at a time the entire remaining balance. A
        // fixed split between threads would reject valid unbalanced builds.
        let _guard = self
            .gas_limit
            .map(|_| self.exclusive.lock())
            .transpose()
            .map_err(|_| wasmtime::format_err!("Compiler gas budget unavailable"))?;
        let balance = match self.gas_limit {
            Some(limit) => {
                let used = self.gas_used();
                wasmtime::ensure!(
                    used < limit,
                    "Compiler gas limit exhausted: used={used} limit={limit}"
                );
                limit - used
            }
            None => u64::MAX,
        };
        job.memory = self.memory.as_ref().map(|pool| Reservation {
            pool: pool.clone(),
            bytes: 0,
        });
        let mut store = Store::new(command.module().engine(), job);
        if self.memory.is_some() {
            store.limiter(|job| job.memory.as_mut().expect("active memory budget"));
        }
        // Wasmtime checks fuel at control-flow boundaries. A straight-line
        // final block can reach zero without a trap, and get_fuel saturates
        // at zero. A sentinel distinguishes an exact fit from an overrun.
        // Never grant that sentinel to the build or accept output that spent it.
        let grant = balance.saturating_add(1);
        if self.metered {
            store.set_fuel(grant)?;
        }
        let result = command
            .instantiate(&mut store)
            .and_then(|i| i.get_typed_func::<(), ()>(&mut store, "_start"))
            .and_then(|start| start.call(&mut store, ()));
        let result = if self.metered {
            let exhausted = matches!(
                result
                    .as_ref()
                    .err()
                    .and_then(|err| err.downcast_ref::<Trap>()),
                Some(Trap::OutOfFuel)
            );
            // get_fuel can be approximate after a trap. Never refund any
            // balance after an out-of-fuel trap, even to a waiting job.
            let remaining = if exhausted { 0 } else { store.get_fuel()? };
            let charged = grant.saturating_sub(remaining).min(balance);
            self.used
                .update(Relaxed, Relaxed, |n| n.saturating_add(charged));
            if exhausted || remaining == 0 {
                Err(wasmtime::format_err!("Compiler gas limit exhausted"))
            } else {
                result
            }
        } else {
            result
        };
        // Release the reservation only after the store's memories are gone.
        drop(store.into_data());
        result
    }
}

struct Pool {
    limit: Option<u64>,
    live: AtomicU64,
    peak: AtomicU64,
}

pub(super) struct Reservation {
    pool: Arc<Pool>,
    bytes: u64,
}

impl Drop for Reservation {
    fn drop(&mut self) {
        self.pool.live.fetch_sub(self.bytes, Relaxed);
    }
}

impl ResourceLimiter for Reservation {
    fn memory_growing(
        &mut self,
        current: usize,
        desired: usize,
        maximum: Option<usize>,
    ) -> Result<bool> {
        if maximum.is_some_and(|max| desired > max) {
            return Ok(false);
        }
        // Covers initial allocation (current == 0) as well as memory.grow.
        let delta = (desired - current) as u64;
        let limit = self.pool.limit.unwrap_or(u64::MAX);
        let before = self.pool.live.try_update(Relaxed, Relaxed, |live| {
            live.checked_add(delta).filter(|&next| next <= limit)
        }).map_err(|live| wasmtime::format_err!(
            "Compiler linear memory limit exceeded: used={live} additional={delta} limit={limit} bytes"
        ))?;
        self.bytes += delta;
        self.pool.peak.fetch_max(before + delta, Relaxed);
        Ok(true)
    }

    fn memory_grow_failed(&mut self, err: wasmtime::Error) -> Result<()> {
        // A failed host allocation may have no matching growth callback.
        // Abort this job to unwind its exact reservation in one place.
        Err(err)
    }

    fn table_growing(&mut self, _: usize, _: usize, _: Option<usize>) -> Result<bool> {
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{sync::Barrier, thread};
    use wasmtime::{Config, Engine, Module};
    use wasmtime_wasi::WasiCtxBuilder;

    const PAGE: u64 = 65536;

    fn job() -> Job {
        Job {
            memory: None,
            wasi: WasiCtxBuilder::new().build_p1(),
            seed: None,
            nanos: 0,
        }
    }

    fn command() -> Result<InstancePre<Job>> {
        let engine = Engine::new(Config::new().consume_fuel(true))?;
        // (module (memory 1) (func (export "_start")
        //   (drop (memory.grow (i32.const 1)))))
        let wasm = b"\0asm\x01\0\0\0\x01\x04\x01\x60\0\0\x03\x02\x01\0\x05\x03\x01\0\x01\x07\x0a\x01\x06_start\0\0\x0a\x09\x01\x07\0\x41\x01\x40\0\x1a\x0b";
        super::super::link(&engine, &Module::from_binary(&engine, wasm)?)
    }

    #[test]
    fn linear_memory_charges_initial_and_growth_then_releases() -> Result<()> {
        let cmd = command()?;
        for limit in [PAGE - 1, 2 * PAGE - 1] {
            let budget = Budget::new(Some(limit), None, true);
            let err = budget.invoke(&cmd, job()).unwrap_err();
            assert!(format!("{err:#}").contains("linear memory limit"));
            assert_eq!(budget.memory.as_ref().unwrap().live.load(Relaxed), 0);
        }
        let budget = Budget::new(Some(2 * PAGE), None, true);
        budget.invoke(&cmd, job())?;
        budget.invoke(&cmd, job())?;
        assert_eq!(budget.peak_memory(), 2 * PAGE);
        Ok(())
    }

    #[test]
    fn parallel_jobs_share_one_reservation_limit() {
        let budget = Budget::new(Some(3 * PAGE), None, false);
        let pool = budget.memory.as_ref().unwrap();
        let barrier = Barrier::new(8);
        thread::scope(|scope| {
            let mut workers = Vec::new();
            for _ in 0..8 {
                workers.push(scope.spawn(|| {
                    let mut job = Reservation {
                        pool: pool.clone(),
                        bytes: 0,
                    };
                    let allowed = job.memory_growing(0, PAGE as usize, None).is_ok();
                    barrier.wait();
                    allowed
                }));
            }
            let count = workers
                .into_iter()
                .map(|t| t.join().unwrap())
                .filter(|&b| b)
                .count();
            assert_eq!(count, 3);
        });
        assert_eq!(budget.peak_memory(), 3 * PAGE);
        assert_eq!(pool.live.load(Relaxed), 0);
    }

    #[test]
    fn gas_limit_is_shared_across_commands() -> Result<()> {
        let cmd = command()?;
        let measured = Budget::new(None, None, true);
        measured.invoke(&cmd, job())?;
        let cost = measured.gas_used();
        assert!(cost > 0);
        measured.invoke(&cmd, job())?;
        assert_eq!(measured.gas_used(), cost * 2);
        let exact = Budget::new(None, Some(cost), false);
        exact.invoke(&cmd, job())?;
        assert_eq!(exact.gas_used(), cost);
        assert!(exact.invoke(&cmd, job()).is_err());
        let limited = Budget::new(None, Some(cost + cost / 2), false);
        thread::scope(|scope| {
            let a = scope.spawn(|| limited.invoke(&cmd, job()));
            let b = scope.spawn(|| limited.invoke(&cmd, job()));
            assert_ne!(a.join().unwrap().is_ok(), b.join().unwrap().is_ok());
        });
        assert_eq!(limited.gas_used(), cost + cost / 2);
        assert!(limited.invoke(&cmd, job()).is_err());
        Ok(())
    }
}
