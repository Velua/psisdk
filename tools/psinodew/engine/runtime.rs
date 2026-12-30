use super::claim_draws;
use super::error::{CallError, HostFailure, HostMemoryError, TrapKind};
use super::host::Import;
use super::meter::{self, Mode};
use crate::admission::{admit_for_a_claim, admit_with, Refusal, Scope, VmOptions};
use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::mem::MaybeUninit;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use wasmi::errors::LimiterError;
use wasmi::{
    AsContextMut, Caller, Config, Engine, FuncType, Global, Linker, Memory, Store, StoreContextMut,
    StoreLimits, StoreLimitsBuilder, TrapCode, Val, ValType,
};

include!("pinned.rs");

#[derive(Clone, Copy)]
pub struct ValRaw(i64);
impl ValRaw {
    pub fn i32(v: i32) -> Self {
        Self(v.into())
    }
    pub fn i64(v: i64) -> Self {
        Self(v)
    }
    pub fn get_i32(self) -> i32 {
        self.0 as i32
    }
    pub fn get_i64(self) -> i64 {
        self.0
    }
}
impl wasmi::errors::HostError for HostFailure {}

#[derive(Clone)]
pub struct Module {
    module: wasmi::Module,
    pages: u64,
}
impl Module {
    pub fn memory_pages(&self) -> u64 {
        self.pages
    }
    pub fn has_entry(&self, entry: EntryPoint) -> bool {
        self.module.get_export(entry.name()).is_some()
    }
}

pub struct ArtifactCache;
pub struct Runtimes<T: 'static> {
    engine: Engine,
    linker: Linker<State<T>>,
    mode: Mode,
}

fn ty(code: &u8) -> ValType {
    match code {
        0x7f => ValType::I32,
        0x7e => ValType::I64,
        _ => unreachable!(),
    }
}

impl<T: 'static> Runtimes<T> {
    pub fn with_defaults(_: bool, imports: &[Import<T>]) -> Result<Self, String> {
        Self::make(Mode::Service, imports)
    }
    pub fn metered(_: bool, _: u32, imports: &[Import<T>]) -> Result<Self, String> {
        Self::make(Mode::Index, imports)
    }
    pub fn metered_every_operator(_: bool, _: u32, imports: &[Import<T>]) -> Result<Self, String> {
        Self::make(Mode::Claim, imports)
    }
    pub fn tick(&self) {}
    fn make(mode: Mode, imports: &[Import<T>]) -> Result<Self, String> {
        let mut config = Config::default();
        config
            .wasm_wide_arithmetic(true)
            .wasm_tail_call(true)
            .allow_start_fn(false)
            .consume_fuel(true)
            .set_max_recursion_depth(65536)
            .set_max_stack_height(32 << 20);
        let engine = Engine::new(&config);
        let mut linker = Linker::new(&engine);
        for import in imports {
            let signature =
                FuncType::new(import.params.iter().map(ty), import.results.iter().map(ty));
            let call = import.call;
            let results = import.results;
            linker
                .func_new(
                    "env",
                    import.name,
                    signature,
                    move |caller, params, returned| {
                        let mut slots = [MaybeUninit::new(ValRaw(0)); 16];
                        if params.len() > slots.len() {
                            return Err(wasmi::Error::new("too many host arguments"));
                        }
                        for (value, slot) in params.iter().zip(&mut slots) {
                            slot.write(match value {
                                Val::I32(v) => ValRaw::i32(*v),
                                Val::I64(v) => ValRaw::i64(*v),
                                _ => {
                                    return Err(wasmi::Error::new("unexpected host parameter type"))
                                }
                            });
                        }
                        call(&mut HostContext { caller }, &mut slots)
                            .map_err(|err| wasmi::Error::host(HostFailure(err)))?;
                        for ((out, ty), slot) in returned.iter_mut().zip(results).zip(&slots) {
                            // Initialized above. The native argument adapter writes only integer slots.
                            let value = unsafe { slot.assume_init_ref() };
                            *out = if *ty == 0x7f {
                                Val::I32(value.get_i32())
                            } else {
                                Val::I64(value.get_i64())
                            };
                        }
                        Ok(())
                    },
                )
                .map_err(|e| e.to_string())?;
        }
        Ok(Self {
            engine,
            linker,
            mode,
        })
    }
}

pub struct ModuleCache<'a, T: 'static> {
    runtimes: &'a Runtimes<T>,
    capacity: usize,
    entries: RefCell<VecDeque<(CodeKey, Compiled)>>,
    stats: Cell<CacheStats>,
}

impl<'a, T: 'static> ModuleCache<'a, T> {
    pub fn new(runtimes: &'a Runtimes<T>, capacity: usize, _: Option<ArtifactCache>) -> Self {
        Self {
            runtimes,
            capacity,
            entries: Default::default(),
            stats: Default::default(),
        }
    }
    pub fn stats(&self) -> CacheStats {
        self.stats.get()
    }
    pub fn get(&self, key: &CodeKey) -> Option<Compiled> {
        let mut entries = self.entries.borrow_mut();
        let index = entries.iter().position(|e| e.0 == *key)?;
        let entry = entries.remove(index)?;
        let compiled = entry.1.clone();
        entries.push_back(entry);
        Some(compiled)
    }
    pub fn add(&self, key: &CodeKey, compiled: &Compiled) {
        if self.capacity == 0 || self.get(key).is_some() {
            return;
        }
        let mut entries = self.entries.borrow_mut();
        if entries.len() >= self.capacity {
            entries.pop_front();
        }
        entries.push_back((key.clone(), compiled.clone()));
    }
    pub fn obtain<E>(
        &self,
        key: &CodeKey,
        options: &VmOptions,
        scope: Scope,
        code: impl FnOnce() -> Result<Vec<u8>, E>,
        _: Option<()>,
    ) -> Result<Compiled, ObtainError<E>> {
        if let Some(hit) = self.get(key) {
            return Ok(hit);
        }
        let bytes = code().map_err(ObtainError::Code)?;
        let mode = self.runtimes.mode;
        let admit = if mode == Mode::Claim {
            admit_for_a_claim
        } else {
            admit_with
        };
        let admitted =
            admit(&bytes, options, key.vm_version, scope).map_err(ObtainError::Refused)?;
        let engine = &self.runtimes.engine;
        wasmi::Module::validate(engine, &bytes).map_err(|e| ObtainError::Compile(e.to_string()))?;
        let (instrumented, pages) = meter::prepare(&bytes, &admitted.costs, mode)
            .map_err(|e| ObtainError::Compile(e.to_string()))?;
        let module = wasmi::Module::new(engine, &instrumented)
            .map_err(|e| ObtainError::Compile(e.to_string()))?;
        let mut stats = self.stats.get();
        stats.compiled += 1;
        self.stats.set(stats);
        let compiled = Compiled {
            module: Module { module, pages },
            poolless: true,
        };
        self.add(key, &compiled);
        Ok(compiled)
    }
    pub fn instantiate(
        &self,
        _: &CodeKey,
        compiled: &Compiled,
        host: impl Fn() -> T,
        limits: InstanceLimits,
    ) -> Result<Instance<T>, CallError> {
        let runtime = self.runtimes;
        let limits = StoreLimitsBuilder::new()
            .memory_size(limits.max_memory_bytes.min(usize::MAX as u64) as usize)
            .table_elements(limits.max_table_elements as usize)
            .build();
        let mut store = Store::new(
            &runtime.engine,
            State {
                host: host(),
                limits: Limits {
                    store: limits,
                    gate: None,
                },
                guest: None,
                interrupt: Default::default(),
            },
        );
        store.limiter(|s| &mut s.limits);
        // A local work limit is separate from the protocol's weighted gas meter.
        store
            .set_fuel(2_000_000_000)
            .map_err(|e| CallError::Engine(e.to_string()))?;
        let instance = runtime
            .linker
            .instantiate_and_start(&mut store, &compiled.module.module)
            .map_err(|e| CallError::Instantiation(e.to_string()))?;
        let guest = Guest {
            instance,
            memory: instance.get_memory(&store, meter::MEMORY),
            stack: instance.get_global(&store, meter::STACK).unwrap(),
            trap: instance.get_global(&store, meter::TRAP).unwrap(),
            gas: instance.get_global(&store, meter::GAS),
        };
        store.data_mut().guest = Some(guest);
        Ok(Instance { store })
    }
}

#[derive(Clone, Copy)]
struct Guest {
    instance: wasmi::Instance,
    memory: Option<Memory>,
    stack: Global,
    trap: Global,
    gas: Option<Global>,
}

struct State<T> {
    host: T,
    limits: Limits,
    guest: Option<Guest>,
    interrupt: Interrupter,
}
impl<T> State<T> {
    fn guest(&self) -> Guest {
        self.guest.expect("guest linked before start")
    }
}

#[derive(Clone, Default)]
pub struct Interrupter(Arc<AtomicBool>);
impl Interrupter {
    pub fn fire(&self) {
        self.0.store(true, Ordering::Relaxed);
    }
    pub fn fired(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }
}

fn call<T>(
    mut cx: StoreContextMut<'_, State<T>>,
    name: &str,
    args: &[Val],
    returns: bool,
) -> Result<u32, CallError> {
    let guest = cx.data().guest();
    if cx.data().interrupt.fired() {
        return Err(CallError::Trap {
            kind: TrapKind::Interrupt,
            message: "interrupted".into(),
        });
    }
    let func = guest
        .instance
        .get_func(&cx, name)
        .ok_or_else(|| CallError::NoExport(format!("no callable export named {name}")))?;
    let mut result = [Val::I32(0)];
    let stack = guest.stack.get(&cx);
    let outcome = func.call(&mut cx, args, &mut result[..usize::from(returns)]);
    guest.stack.set(&mut cx, stack).unwrap();
    match outcome {
        Ok(()) => Ok(result[0].i32().unwrap() as u32),
        Err(error) => {
            if error.downcast_ref::<HostFailure>().is_some() {
                return Err(CallError::Host(error.downcast::<HostFailure>().unwrap().0));
            }
            let fault = guest.trap.get(&cx).i32();
            let kind = match (fault, error.as_trap_code()) {
                (Some(meter::STACK_EXCEEDED), _) | (_, Some(TrapCode::StackOverflow)) => {
                    TrapKind::StackOverflow
                }
                (_, Some(TrapCode::MemoryOutOfBounds)) => TrapKind::MemoryOutOfBounds,
                (_, Some(TrapCode::TableOutOfBounds)) => TrapKind::TableOutOfBounds,
                (_, Some(TrapCode::IndirectCallToNull)) => TrapKind::IndirectCallToNull,
                (_, Some(TrapCode::BadSignature)) => TrapKind::BadSignature,
                (_, Some(TrapCode::IntegerOverflow)) => TrapKind::IntegerOverflow,
                (_, Some(TrapCode::IntegerDivisionByZero)) => TrapKind::IntegerDivisionByZero,
                (_, Some(TrapCode::BadConversionToInteger)) => TrapKind::BadConversionToInteger,
                (_, Some(TrapCode::UnreachableCodeReached)) => TrapKind::Unreachable,
                (_, Some(TrapCode::OutOfFuel)) => {
                    return Err(CallError::Engine(
                        "psinodew guest instruction limit reached".into(),
                    ))
                }
                _ => TrapKind::Other,
            };
            Err(CallError::Trap {
                kind,
                message: error.to_string(),
            })
        }
    }
}

fn enter<T>(
    cx: StoreContextMut<'_, State<T>>,
    entry: EntryPoint,
    args: &[u64],
) -> Result<u32, CallError> {
    if entry.params().len() != args.len() {
        return Err(CallError::NoExport(entry.name().into()));
    }
    let mut vals = [const { Val::I32(0) }; ENTRY_PARAMS];
    for ((slot, arg), wide) in vals.iter_mut().zip(args).zip(entry.params()) {
        *slot = if *wide {
            Val::I64(*arg as i64)
        } else {
            Val::I32(*arg as i32)
        };
    }
    call(cx, entry.name(), &vals[..args.len()], entry.returns())
}

pub struct Instance<T: 'static> {
    store: Store<State<T>>,
}
pub struct HostContext<'a, T: 'static> {
    caller: Caller<'a, State<T>>,
}

macro_rules! context_api {
    ($field:ident) => {
        pub fn host(&self) -> &T {
            &self.$field.data().host
        }
        pub fn host_mut(&mut self) -> &mut T {
            &mut self.$field.data_mut().host
        }
        pub fn set_stack_remaining(&mut self, bytes: u32) {
            self.$field
                .data()
                .guest()
                .stack
                .set(&mut self.$field, Val::I32(bytes as i32))
                .unwrap();
        }
        pub fn stack_remaining(&self) -> u32 {
            self.$field
                .data()
                .guest()
                .stack
                .get(&self.$field)
                .i32()
                .unwrap() as u32
        }
        pub fn fuel(&self) -> Option<u64> {
            self.$field
                .data()
                .guest()
                .gas
                .map(|g| g.get(&self.$field).i64().unwrap() as u64)
        }
        pub fn set_fuel(&mut self, fuel: u64) {
            if let Some(gas) = self.$field.data().guest().gas {
                gas.set(&mut self.$field, Val::I64(fuel as i64)).unwrap();
                self.$field.data_mut().limits.gas_is(fuel);
            }
        }
        pub fn grown_paid(&mut self) {
            if let Some(gate) = &mut self.$field.data_mut().limits.gate {
                gate.paid();
            }
        }
        pub fn grows(&self) -> Grows {
            self.$field
                .data()
                .limits
                .gate
                .as_ref()
                .map(|gate| gate.grows)
                .unwrap_or_default()
        }
        pub fn run<R>(&mut self, stack: u32, f: impl FnOnce(&mut Self) -> R) -> R {
            let previous = self.stack_remaining();
            self.set_stack_remaining(stack);
            let result = f(self);
            self.set_stack_remaining(previous);
            result
        }
        pub fn has_entry(&self, entry: EntryPoint) -> bool {
            self.$field
                .data()
                .guest()
                .instance
                .get_func(&self.$field, entry.name())
                .is_some()
        }
        pub fn enter(&mut self, entry: EntryPoint, args: &[u64]) -> Result<(), CallError> {
            enter(self.$field.as_context_mut(), entry, args).map(|_| ())
        }
    };
}

impl<T: 'static> Instance<T> {
    context_api!(store);
    pub fn init(&mut self, stack: u32, service: u64) -> Result<(), CallError> {
        self.set_stack_remaining(stack);
        if self
            .store
            .data()
            .guest()
            .instance
            .get_func(&self.store, meter::START)
            .is_some()
        {
            call(self.store.as_context_mut(), meter::START, &[], false)?;
        }
        if self.has_entry(EntryPoint::Start) {
            self.enter(EntryPoint::Start, &[service])?;
        }
        Ok(())
    }
    pub fn alloc(&mut self, size: u32) -> Result<u32, CallError> {
        enter(
            self.store.as_context_mut(),
            EntryPoint::Alloc,
            &[size.into()],
        )
    }
    pub fn gate_grows(&mut self, page_gas: u64) {
        let gas = self.fuel().unwrap_or(0);
        self.store.data_mut().limits.gate = Some(GrowGate {
            gas,
            page_gas,
            ..Default::default()
        });
    }
    pub fn memory(&self) -> &[u8] {
        self.store
            .data()
            .guest()
            .memory
            .map_or(&[], |m| m.data(&self.store))
    }
    pub fn memory_mut(&mut self) -> &mut [u8] {
        self.store
            .data()
            .guest()
            .memory
            .map_or(&mut [], |m| m.data_mut(&mut self.store))
    }
    pub fn interrupter(&self) -> Interrupter {
        self.store.data().interrupt.clone()
    }
    pub fn set_interrupt_flag(&mut self, flag: Arc<AtomicBool>) {
        self.store.data_mut().interrupt = Interrupter(flag);
    }
}

impl<'a, T: 'static> HostContext<'a, T> {
    context_api!(caller);
    pub fn charge_gas(&mut self, gas: u64) -> bool {
        if let Some(left) = self.fuel() {
            self.set_fuel(left.saturating_sub(gas));
            left >= gas
        } else {
            true
        }
    }
    pub fn alloc_on_this_stack(&mut self, size: u32) -> Result<u32, CallError> {
        enter(
            self.caller.as_context_mut(),
            EntryPoint::Alloc,
            &[size.into()],
        )
    }
    pub fn alloc(&mut self, size: u32) -> Result<Option<u32>, CallError> {
        let Some(remaining) = self
            .stack_remaining()
            .checked_sub(super::STACK_USAGE_FOR_CALL)
        else {
            return Ok(None);
        };
        self.run(remaining, |cx| cx.alloc_on_this_stack(size))
            .map(Some)
    }
    pub fn memory_size(&self) -> usize {
        self.caller
            .data()
            .guest()
            .memory
            .map_or(0, |m| m.data_size(&self.caller))
    }
    pub fn memory_shape(&self) -> (usize, bool) {
        (self.memory_size(), false)
    }
    pub fn memory(&mut self) -> GuestMemory<'_> {
        self.memory_and_host().0
    }
    pub fn memory_and_host(&mut self) -> (GuestMemory<'_>, &mut T) {
        let (data, state) = match self.caller.data().guest().memory {
            Some(m) => m.data_and_store_mut(self.caller.as_context_mut()),
            None => (&mut [][..], self.caller.data_mut()),
        };
        (
            GuestMemory {
                data,
                memory16: false,
            },
            &mut state.host,
        )
    }
}
