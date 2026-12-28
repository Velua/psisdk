//! Wasmtime host for the four compiler binaries pinned by this SDK. Only compiled
//! instructions are shared. Each call owns its WASI descriptors, memory and seed.
#[path = "meter.rs"]
mod meter;
use anyhow::{Context, Result, bail, ensure};
use std::{
    fs, io,
    os::unix::fs::{DirBuilderExt, MetadataExt},
    path::{Path, PathBuf},
    sync::{
        Mutex,
        atomic::{AtomicUsize, Ordering::Relaxed},
    },
};
use wasmtime::{Cache, CacheConfig, Caller, Engine, InstancePre, Linker, Module};
use wasmtime_wasi::{
    FsPerms, I32Exit, WasiCtxBuilder,
    p1::{self, WasiP1Ctx},
    p2::pipe::MemoryOutputPipe,
};

const TOOLS: [&str; 6] = [
    "sdk/rust/rustc.wasm",
    "sdk/cpp/clang.wasm",
    "sdk/cpp/wasm-ld.wasm",
    "sdk/cargo/wasm-opt.wasm",
    "units/sdk/rust/rustc.wasm",
    "units/sdk/cargo/wasm-opt.wasm",
];
const WASI: &str = "wasi_snapshot_preview1";
const FAULT: i32 = 21;

struct Job {
    memory: Option<meter::Reservation>,
    wasi: WasiP1Ctx,
    nanos: u64,
    seed: Option<u32>,
}

// Match cargo-driver.mjs, cpp-service.mjs and cargo-opt.mjs exactly. These
// deterministic values are for the compilers only, never application execution.
fn random_get(mut caller: Caller<'_, Job>, ptr: u32, len: u32) -> i32 {
    let Some(mem) = caller.get_export("memory").and_then(|e| e.into_memory()) else {
        return FAULT;
    };
    let (buf, job) = mem.data_and_store_mut(&mut caller);
    let Some(dst) = buf
        .get_mut(ptr as usize..)
        .and_then(|b| b.get_mut(..len as usize))
    else {
        return FAULT;
    };
    if let Some(seed) = &mut job.seed {
        for byte in dst {
            *seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            *byte = (*seed >> 24) as u8;
        }
    } else {
        dst.fill(0);
    }
    0
}

fn clock_time_get(mut caller: Caller<'_, Job>, _: u32, _: u64, ptr: u32) -> i32 {
    let Some(mem) = caller.get_export("memory").and_then(|e| e.into_memory()) else {
        return FAULT;
    };
    caller.data_mut().nanos += 1_000_000;
    let bytes = caller.data().nanos.to_le_bytes();
    if mem.write(&mut caller, ptr as usize, &bytes).is_err() {
        return FAULT;
    }
    0
}

pub(crate) fn runtime(err: wasmtime::Error) -> anyhow::Error {
    anyhow::Error::from_boxed(err.into())
}

fn disk_cache(root: &Path) -> Result<Cache> {
    // Wasmtime caches machine code. Never use a guest-provided or shared path.
    ensure!(
        root.is_absolute(),
        "Expected an absolute host cache directory"
    );
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(root)?;
    let dir = root.join("wasmtime");
    for (path, mask) in [(root, 0o022), (dir.as_path(), 0o077)] {
        match fs::DirBuilder::new().mode(0o700).create(path) {
            Ok(()) => (),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
            Err(e) => return Err(e.into()),
        }
        let meta = fs::symlink_metadata(path)?;
        ensure!(
            meta.is_dir()
                && meta.uid() == rustix::process::geteuid().as_raw()
                && meta.mode() & mask == 0,
            "Unsafe host cache directory {}",
            path.display()
        );
    }
    let mut cfg = CacheConfig::new();
    cfg.with_directory(dir);
    Cache::new(cfg).map_err(runtime)
}

pub struct Host {
    ide: PathBuf,
    engine: Engine,
    cache: Option<Cache>,
    commands: [Mutex<Option<InstancePre<Job>>>; TOOLS.len()],
    running: AtomicUsize,
    peak: AtomicUsize,
    hits: AtomicUsize,
    loads: AtomicUsize,
    budget: meter::Budget,
}

impl Host {
    pub fn new(ide: &Path, cache_root: Option<&Path>) -> Result<Self> {
        Self::limited(ide, cache_root, None, None, false)
    }

    pub fn limited(
        ide: &Path,
        cache_root: Option<&Path>,
        max_memory: Option<u64>,
        gas_limit: Option<u64>,
        meter: bool,
    ) -> Result<Self> {
        let cache = cache_root.map(disk_cache).transpose()?;
        let mut config = compiler_config(meter || gas_limit.is_some());
        config.wasm_exceptions(true).cache(cache.clone());
        Ok(Self {
            ide: ide.to_owned(),
            engine: Engine::new(&config).map_err(runtime)?,
            cache,
            commands: std::array::from_fn(|_| Mutex::new(None)),
            running: AtomicUsize::new(0),
            peak: AtomicUsize::new(0),
            hits: AtomicUsize::new(0),
            loads: AtomicUsize::new(0),
            budget: meter::Budget::new(max_memory, gas_limit, meter),
        })
    }

    fn prepare(&self, tool: &str) -> Result<InstancePre<Job>> {
        let index = TOOLS
            .iter()
            .position(|&key| key == tool)
            .context("Unknown SDK compiler")?;
        // Serialize only the first compilation of each tool. Unrelated compilers
        // can prepare in parallel and no lock is held while running a command.
        let mut slot = self.commands[index]
            .lock()
            .map_err(|_| anyhow::anyhow!("Compiler setup panicked"))?;
        if let Some(command) = slot.as_ref() {
            self.hits.fetch_add(1, Relaxed);
            return Ok(command.clone());
        }
        let bytes = crate::sdk_read(&self.ide, tool)?;
        let module = Module::from_binary(&self.engine, &bytes).map_err(runtime)?;
        let command = link(&self.engine, &module).map_err(runtime)?;
        *slot = Some(command.clone());
        self.loads.fetch_add(1, Relaxed);
        Ok(command)
    }

    pub fn run(
        &self,
        tool: &str,
        dirs: &[(&str, &Path, bool)],
        args: &[String],
        env: &[(String, String)],
    ) -> Result<()> {
        ensure!(!args.is_empty(), "Missing compiler argv[0]");
        let command = self
            .prepare(tool)
            .with_context(|| format!("Preparing {tool}"))?;
        let stdout = MemoryOutputPipe::new(1 << 20);
        let stderr = MemoryOutputPipe::new(1 << 20);
        let mut wasi = WasiCtxBuilder::new();
        wasi.args(args)
            .envs(env)
            .stdout(stdout.clone())
            .stderr(stderr.clone())
            .allow_blocking_current_thread(true)
            .allow_ip_name_lookup(false)
            .allow_tcp(false)
            .allow_udp(false);
        for &(guest, path, writable) in dirs {
            ensure!(
                Path::new(guest).is_absolute() && fs::symlink_metadata(path)?.is_dir(),
                "Invalid compiler mount {guest}"
            );
            let perms = if writable {
                FsPerms::ReadWrite
            } else {
                FsPerms::ReadOnly
            };
            wasi.preopened_dir(path, guest, perms).map_err(runtime)?;
        }
        let mut wasi = wasi.build_p1();
        // Clang hashes source identities while resolving headers. Preserve
        // aliases without exposing the random inodes of each scratch tree.
        if tool == TOOLS[1] {
            wasi.use_compiler_file_ids();
        }
        let job = Job {
            memory: None,
            wasi,
            nanos: 946_684_800_000_000_000,
            seed: (tool == TOOLS[0] || tool == TOOLS[4]).then_some(0x3a81b932),
        };
        let active = self.running.fetch_add(1, Relaxed) + 1;
        self.peak.fetch_max(active, Relaxed);
        let result = self.budget.invoke(&command, job);
        self.running.fetch_sub(1, Relaxed);
        crate::sandbox::before_write(0)?;
        if let Err(err) = result
            && !matches!(err.downcast_ref::<I32Exit>(), Some(I32Exit(0)))
        {
            bail!(
                "{tool} failed: {err:#}{}\n{}\n{}",
                self.budget.stats(),
                String::from_utf8_lossy(&stderr.contents()).trim(),
                String::from_utf8_lossy(&stdout.contents()).trim()
            );
        }
        Ok(())
    }

    pub fn peak_jobs(&self) -> usize {
        self.peak.load(Relaxed)
    }

    pub fn gas_used(&self) -> u64 {
        self.budget.gas_used()
    }

    pub fn peak_memory(&self) -> u64 {
        self.budget.peak_memory()
    }

    pub fn stats(&self) -> String {
        let disk = match &self.cache {
            Some(c) => format!("disk hits={} misses={}", c.cache_hits(), c.cache_misses()),
            None => "disk disabled".to_owned(),
        };
        format!(
            "jit memory hits={} loads={} {disk}{}",
            self.hits.load(Relaxed),
            self.loads.load(Relaxed),
            self.budget.stats()
        )
    }
}

fn link(engine: &Engine, module: &Module) -> wasmtime::Result<InstancePre<Job>> {
    let mut linker = Linker::<Job>::new(engine);
    p1::add_to_linker_sync(&mut linker, |job| &mut job.wasi)?;
    // The compiler may probe for subprocess support. Never delegate to the OS.
    for name in ["poll", "wait", "spawn"] {
        linker.func_wrap("psiserve_process", name, |_: i32, _: i32, _: i32| 52i32)?;
    }
    linker.func_wrap("psiserve_process", "kill", |_: i32| 52i32)?;
    linker.allow_shadowing(true);
    linker.func_wrap(WASI, "clock_time_get", clock_time_get)?;
    linker.func_wrap(WASI, "random_get", random_get)?;
    linker.instantiate_pre(module)
}

// Wasmtime 51 can initialize active data segments using an image mapping
// instead of memory.init. Only the latter is charged fuel. Require the same
// initialization path on all metered hosts, including hard-cap-only runs.
fn compiler_config(metered: bool) -> wasmtime::Config {
    let mut config = wasmtime::Config::new();
    config.consume_fuel(metered).memory_init_cow(!metered);
    config
}

#[test]
fn metering_charges_active_data_before_start() -> wasmtime::Result<()> {
    let engine = wasmtime::Engine::new(&compiler_config(true))?;
    // (module (memory 1) (data (i32.const 0) "test"))
    let module = wasmtime::Module::from_binary(
        &engine,
        &[
            0, 97, 115, 109, 1, 0, 0, 0, 5, 3, 1, 0, 1, 11, 10, 1, 0, 65, 0, 11, 4, 116, 101, 115,
            116,
        ],
    )?;
    let mut store = wasmtime::Store::new(&engine, ());
    store.set_fuel(100)?;
    wasmtime::Instance::new(&mut store, &module, &[])?;
    assert_eq!(100 - store.get_fuel()?, 6);
    Ok(())
}
