mod agent;
mod browser_cmd;
mod build;
mod cpp;
mod files;
mod host;
mod install;
mod limits;
mod locate;
mod network;
mod pages;
mod platform;
mod profile;
mod project;
mod sandbox;
mod single;
mod tester;
mod verify;
mod vm;
mod web;
use anyhow::{Context, Result, ensure};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, path::Path, sync::OnceLock};
fn hashes() -> &'static BTreeMap<String, String> {
    static PINS: OnceLock<BTreeMap<String, String>> = OnceLock::new();
    PINS.get_or_init(|| serde_json::from_str(include_str!("../ide-hashes.json")).unwrap())
}
fn sdk_read(ide: &Path, key: &str) -> Result<Vec<u8>> {
    let (expected, file) = if let Some(name) = key.strip_prefix("units/") {
        (
            install::units().files.get(name),
            install::units_input(ide, name)?,
        )
    } else {
        (hashes().get(key), ide.join(key))
    };
    let expected = expected.with_context(|| format!("Untrusted SDK file {key}"))?;
    ensure!(
        std::fs::symlink_metadata(&file)?.is_file(),
        "not a regular SDK input"
    );
    let data = std::fs::read(&file)?;
    ensure!(
        &format!("{:x}", Sha256::digest(&data)) == expected,
        "modified SDK input {key}"
    );
    Ok(data)
}
use anyhow::bail;
use files::Tree;
use std::{env, io::Write, path::PathBuf, time::Instant};
const HELP: &str = r#"PsiSDK • pinned WebAssembly toolchains for macOS and Linux

  psidk install --dest DIR [--offline DIR] [--sdk all|rust|cpp|units]
  psidk new DIR --account NAME [--template react|rust|cpp]
  psidk lock PROJECT
  psidk platform install PROJECT --source DIR
  psidk platform check PROJECT
  psidk tester install PROJECT --source DIR
  psidk tester check PROJECT
  psidk tester lock FOLDER
  psidk build PROJECT --out DIR [--zip FILE] [--profile release|debug] [--clean] [--clear-cache] [--release] [-j N]
  psidk verify DIR_OR_ZIP [--profile release|debug] [--report json] [--record FILE] [-j N]
  psidk verify @ACCOUNT [-a URL] [--ca FILE] [--proxy URL] [--report json] [-j N]
  psidk audit [PROJECT] [--json] [--migrate-deployed]
  psidk audit --release DIR [--json]
  psidk audit --standards [--json]
  psidk deps list|fetch|check|bindings|add|update|remove|export|vendor PROJECT [options]
  psidk deps fetch PROJECT [--source DIR | --github | --network URL] [--out NEW_DIR]
  psidk locate DIR_OR_ZIP --module PATH --offset BYTE
  psidk test PROJECT [options]
  psidk test-ui PROJECT [options]
  psidk efficiency PROJECT [options]
  psidk debug PROJECT [options]
  psidk agent [--project DIR] --tool TOOL [options]
  psidk agent [--project DIR] --output NEW_DIR -- "prompt"
  psidk deploy DIR_OR_ZIP --account NAME [-a URL] [options]
  psidk web [--port PORT] [--network URL] [--github]
      Defaults to http://127.0.0.1:4184/ for persistent browser storage.
      Use --port 0 for an ephemeral port and a separate browser origin.
  psidk stage-pages DIR
  psidk doctor [-a URL]

Build / verify resource controls
  --sandbox                  8 GiB memory, 2 GiB scratch, 600 CPU seconds
  --max-memory SIZE          process RSS and combined compiler linear memory
  --max-disk SIZE            private scratch and release bytes (sampled)
  --max-cpu SECONDS          total process CPU across all threads
  --measure-gas              report Wasmtime compiler fuel
  --gas-limit N              stop at a combined compiler fuel budget
Use positive integers. Sizes accept bytes, KiB, MiB or GiB. Limits can
be set individually. Metering bypasses the project cache.

Live reads use the active psicl network and offer sign-in in a terminal.
  -a, --api URL, --network URL   override the network API address
  --ca FILE, --proxy URL         connection settings for a new network
  --use-login                    use PSIBASE_TOKEN with an explicit API address
The default SDK (all) includes Rust, C++ and multi-crate Rust units.
Use app.toml for the project and psidk lock to pin its SDK in pside.lock.
Local builds reuse the installed SDK offline. Missing packs download once.
Use PSIDK_HOME to select a manual SDK installation.
Use WASM_TOOLKIT_CACHE_DIR for a private absolute cache path. Verification
always recompiles from source. --no-jit-cache disables the Wasmtime disk cache.
"#;
struct Options {
    flags: BTreeMap<String, String>,
    arg: Option<PathBuf>,
}
impl Options {
    fn parse(cmd: &str, args: impl Iterator<Item = String>) -> Result<Self> {
        let allowed = match cmd {
            "new" => &["--template", "--account"][..],
            "install" => &["--dest", "--sdk", "--offline"],
            "web" => &["--port", "--network", "--github"],
            "build" => &[
                "--profile",
                "--release",
                "--out",
                "--zip",
                "--clean",
                "--clear-cache",
                "-j",
                "--no-jit-cache",
            ],
            "locate" => &["--module", "--offset"],
            "deps" => &[
                "--github",
                "--use-login",
                "--network",
                "--source",
                "--out",
                "--report",
                "--publisher",
                "--methods",
                "--account",
            ],
            "verify" => &[
                "--profile",
                "--network",
                "--record",
                "--report",
                "-j",
                "--no-jit-cache",
            ],
            "doctor" | "stage-pages" | "lock" => &[],
            _ => bail!("Unknown command {cmd}\n{HELP}"),
        };
        let mut flags = BTreeMap::new();
        let mut arg = None;
        let mut args = args.peekable();
        while let Some(a) = args.next() {
            if !a.starts_with('-') {
                ensure!(arg.is_none(), "Unexpected argument {a}");
                arg = Some(PathBuf::from(a));
                continue;
            }
            let (key, attached) = if matches!(a.as_str(), "-a" | "--api") {
                ("--network", None)
            } else if a == "--max-mem" {
                ("--max-memory", None)
            } else if a == "--jobs" {
                ("-j", None)
            } else if a.starts_with("-j") && a.len() > 2 {
                ("-j", Some(a[2..].to_owned()))
            } else {
                (a.as_str(), None)
            };
            let budget = matches!(cmd, "build" | "verify")
                && matches!(
                    key,
                    "--sandbox"
                        | "--max-memory"
                        | "--max-cpu"
                        | "--max-disk"
                        | "--measure-gas"
                        | "--gas-limit"
                );
            let network_option = matches!(cmd, "doctor" | "build" | "verify" | "new")
                && matches!(key, "--network" | "--ca" | "--proxy" | "--use-login");
            ensure!(
                budget || network_option || allowed.contains(&key),
                "Unknown option {a}"
            );
            let value = match key {
                "--github" | "--use-login" | "--release" | "--clean" | "--clear-cache"
                | "--no-jit-cache" | "--measure-gas" | "--sandbox" => String::new(),
                _ => attached
                    .or_else(|| args.next())
                    .filter(|v| !v.is_empty() && !v.starts_with('-'))
                    .with_context(|| format!("Expected value for {a}"))?,
            };
            ensure!(
                flags.insert(key.to_owned(), value).is_none(),
                "Repeated {a}"
            );
        }
        ensure!(
            arg.is_some()
                == matches!(
                    cmd,
                    "deps" | "locate" | "build" | "verify" | "new" | "stage-pages" | "lock"
                ),
            "Incorrect arguments for {cmd}\n{HELP}"
        );
        Ok(Self { flags, arg })
    }
    fn get(&self, key: &str) -> Option<&str> {
        self.flags.get(key).map(String::as_str)
    }
    fn need(&self, key: &str) -> Result<&str> {
        self.get(key).with_context(|| format!("Expected {key}"))
    }
    fn jobs(&self) -> Result<usize> {
        let env = env::var("PSIDE_BUILD_THREADS").ok();
        let jobs = match self.get("-j").or(env.as_deref()) {
            None | Some("auto") => std::thread::available_parallelism()
                .map_or(1, usize::from)
                .min(3),
            Some(s) => s.parse().context("Expected a positive worker count")?,
        };
        ensure!((1..=64).contains(&jobs), "Choose 1 to 64 jobs");
        Ok(jobs)
    }
}
fn cache_root() -> Result<PathBuf> {
    if let Some(p) = env::var_os("WASM_TOOLKIT_CACHE_DIR") {
        return Ok(p.into());
    }
    if !cfg!(target_os = "macos")
        && let Some(p) = env::var_os("XDG_CACHE_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
    {
        return Ok(p.join("wasm-toolkit"));
    }
    let home = PathBuf::from(env::var_os("HOME").context("Set HOME or WASM_TOOLKIT_CACHE_DIR")?);
    Ok(home.join(if cfg!(target_os = "macos") {
        "Library/Caches/wasm-toolkit"
    } else {
        ".cache/wasm-toolkit"
    }))
}
fn new(ide: &Path, dest: &Path, opts: &Options) -> Result<()> {
    let account = opts.need("--account")?;
    let template = opts.get("--template").unwrap_or("react");
    ensure!(
        matches!(template, "react" | "cpp" | "rust"),
        "Choose react, rust or cpp"
    );
    let (_, source) = vm::Vm::new(ide)?.call(
        "create",
        json!({"account": account, "template": template}),
        Tree::new(),
    )?;
    ensure!(!dest.try_exists()?, "Project destination already exists");
    files::write_dir(dest, &source)?;
    eprintln!("Created {} files in {}", source.len(), dest.display());
    Ok(())
}
fn receipt_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(".pside.json");
    name.into()
}
fn create(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut tmp = tempfile::NamedTempFile::new_in(
        path.parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new(".")),
    )?;
    tmp.write_all(bytes)?;
    tmp.persist_noclobber(path)?;
    Ok(())
}
// Resolve aliases of existing parents and reject ambiguous output paths.
fn output_path(path: &Path) -> Result<PathBuf> {
    let full = std::path::absolute(path)?;
    let mut base = full.as_path();
    let mut parts = vec![];
    while !base.try_exists()? {
        parts.push(base.file_name().context("Invalid output path")?);
        base = base.parent().context("Invalid output directory")?;
    }
    let mut result = base.canonicalize()?;
    for part in parts.into_iter().rev() {
        result.push(part);
    }
    Ok(result)
}
fn check_output(opts: &Options, ide: &Path) -> Result<()> {
    let src = opts.arg.as_ref().unwrap().canonicalize()?;
    let out = output_path(Path::new(opts.need("--out")?))?;
    let sdk = ide.canonicalize()?;
    ensure!(
        !out.starts_with(&src) && !out.starts_with(&sdk),
        "Choose a release directory outside the source and SDK"
    );
    if let Some(zip) = opts.get("--zip") {
        let z = output_path(Path::new(zip))?;
        ensure!(
            !z.starts_with(&out)
                && !z.starts_with(&src)
                && !z.starts_with(&sdk)
                && !z.try_exists()?,
            "Choose a new ZIP outside the project, SDK and output"
        );
    }
    Ok(())
}
fn lock(ide: &Path, dir: &Path) -> Result<()> {
    let src = project::hydrate(ide, files::read_source(dir)?)?;
    let (profile, _) = vm::Vm::new(ide)?.call("profile", json!(null), src)?;
    let bytes = if profile == "units" {
        install::ensure_units(ide)?;
        sdk_read(ide, "units/network/sdk/units.lock")?
    } else {
        sdk_read(
            ide,
            &format!("sdk/{}.lock", profile.as_str().context("SDK profile")?),
        )?
    };
    let dest = dir.join("pside.lock");
    if !dest.try_exists()? {
        create(&dest, &bytes)?
    } else {
        ensure!(
            std::fs::read(&dest)? == bytes,
            "Project already has a different lock. Review the SDK change first."
        )
    }
    eprintln!("Pinned {}", dest.display());
    Ok(())
}
fn write_zip(path: &Path, out: &Tree) -> Result<()> {
    let archive = files::zip(out)?;
    create(path, &archive)?;
    eprintln!(
        "ZIP  {} bytes  {:x}  {}",
        archive.len(),
        Sha256::digest(&archive),
        path.display()
    );
    Ok(())
}
fn run(
    ide: &Path,
    project: &Path,
    opts: &Options,
    verify: bool,
    mut network: Option<network::sdk::Network>,
    policy: &sandbox::Policy,
) -> Result<()> {
    let jobs = opts.jobs()?;
    let json_report = opts.get("--report") == Some("json");
    ensure!(
        opts.get("--report").is_none() || json_report,
        "Expected --report json"
    );
    if !verify {
        opts.need("--out")?;
    }
    let (bundle, listed) = if verify {
        match (
            project.to_str().and_then(|s| s.strip_prefix('@')),
            network.as_mut(),
        ) {
            (Some(account), Some(connection)) => {
                let (files, cid) = connection
                    .release
                    .take()
                    .context("Missing App Store snapshot")?;
                eprintln!("Rebuilding @{account} from App Store release {cid}");
                (files, Some((account, cid)))
            }
            (None, _) => (files::read_bundle(project)?, None),
            _ => bail!("Use verify @ACCOUNT or verify DIR_OR_ZIP"),
        }
    } else {
        (Tree::new(), None)
    };
    let src = if verify {
        bundle
            .iter()
            .filter_map(|(p, b)| p.strip_prefix("source/").map(|s| (s.to_owned(), b.clone())))
            .collect()
    } else {
        files::read_source(project)?
    };
    ensure!(!src.is_empty(), "No source snapshot");
    let selected = profile::preflight(&src)?;
    let units = selected == Some("units");
    ensure!(
        network.as_ref().is_none_or(|c| c.profile == selected),
        "SDK profile changed while selecting the network"
    );
    let mode = profile::Profile::choose(opts.get("--profile"), verify.then_some(&bundle))?;
    if opts.get("--release").is_some() || opts.get("--quiet-verify").is_some() {
        ensure!(
            !mode.debug,
            "A development build cannot be published as a release"
        );
    }
    let src = project::resolve(ide, src, verify)?;
    let mut vm = vm::Vm::for_project(ide, units)?;
    let platform_lock = src.get("platform.lock").cloned();
    let (meta, _) = vm.call("validate", json!(null), src)?;
    if let Some((account, _)) = &listed {
        ensure!(
            meta["account"].as_str() == Some(*account),
            "Release belongs to a different account"
        );
    }
    let profile = meta["profile"].as_str().context("Missing SDK profile")?;
    ensure!(
        selected.is_none_or(|name| profile == name),
        "pside.lock does not match app.toml"
    );
    let pins: serde_json::Value = serde_json::from_str(include_str!("../../inputs.json"))?;
    ensure!(
        meta["sdk"].is_string() && pins["profiles"][profile] == meta["sdk"],
        "Unsupported SDK profile {profile}"
    );

    let with_record = opts.get("--release").is_some() || opts.get("--record").is_some();
    ensure!(
        !with_record || meta["locked"] == true,
        "A snapshot record needs a pinned pside.lock"
    );
    let clean = with_record
        || policy.supervise()
        || policy.meter
        || verify
        || opts.get("--clean").is_some()
        || meta["locked"] != true;
    let jit = policy.disk.is_none() && opts.get("--no-jit-cache").is_none();
    let purge = opts.get("--clear-cache").is_some();
    let root = if jit || !clean || purge {
        cache_root()?
    } else {
        PathBuf::new()
    };
    eprintln!(
        "{}  {} · {} jobs · {}",
        if verify { "Verify" } else { "Build" },
        profile,
        jobs,
        if clean { "clean" } else { "incremental" }
    );
    if clean {
        eprintln!("Cache  Clean build");
    }
    let host = if policy.meter || policy.memory.is_some() {
        host::Host::limited(
            ide,
            jit.then_some(root.as_path()),
            policy.memory,
            policy.gas,
            policy.meter,
        )?
    } else {
        host::Host::new(ide, jit.then_some(root.as_path()))?
    };
    if purge {
        build::clear_cache(&root)?;
    }
    let platform = crate::platform::load(&mut vm, profile, platform_lock)?;
    let builder = build::Builder {
        platform: platform.as_ref(),
        ide,
        jobs,
        host,
        cache: if clean {
            None
        } else {
            Some(build::store(&root)?)
        },
    };
    let result = builder.build_with_profile(&mut vm, &meta, &mode);
    if result.is_err() && (policy.meter || policy.memory.is_some()) {
        eprintln!("Resources  {}", builder.host.stats());
    }
    let result = result?;
    policy.check()?;
    eprintln!(
        "{} files  {}  {}",
        result.len(),
        files::fingerprint(&result),
        builder.host.stats()
    );
    let peak = builder.host.peak_jobs();
    eprintln!("Compiler jobs  limit {jobs} · peak {peak} · fallbacks 0");
    let receipt = if with_record {
        let (identity, _) = vm.call("identity", json!(null), Tree::new())?;
        Some(
            json!({"format":1,"account":meta["account"],"source":{"git":"sha1","commit":identity["head"],"tree":identity["tree"],"files":identity["files"]},"profile":profile,"sdk":meta["sdk"],"release":files::fingerprint(&result)}),
        )
    } else {
        None
    };
    if verify {
        if let Some(path) = opts.get("--record") {
            let m = std::fs::symlink_metadata(path)?;
            ensure!(
                m.is_file() && m.len() <= 16384,
                "Expected a small snapshot record"
            );
            let expected: serde_json::Value = serde_json::from_slice(&std::fs::read(path)?)?;
            ensure!(
                Some(expected) == receipt,
                "This source snapshot or release differs from the record"
            );
        }
        let mut report = verify::report(&bundle, &result, &meta)?;
        report["jobs"] = json!({"limit":jobs,"peak":peak,"fallbacks":0});
        if let Some(marker) = mode.marker() {
            report["buildProfile"] = marker;
        }
        if let Some(net) = network {
            report["chainId"] = json!(net.id);
        }
        if let Some((_, cid)) = listed {
            report["cid"] = json!(cid);
        }
        if policy.meter {
            report["compilerFuel"] = json!(builder.host.gas_used());
        }
        if policy.meter || policy.memory.is_some() {
            report["peakCompilerMemory"] = json!(builder.host.peak_memory());
        }
        if json_report {
            println!("{}", serde_json::to_string_pretty(&report)?)
        } else {
            for row in report["files"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|f| f["status"] != "match")
            {
                eprintln!("{}  {}", row["status"], row["path"])
            }
            if opts.get("--quiet-verify").is_none() {
                println!("{}", report["summary"].as_str().unwrap_or_default());
            }
        }
        ensure!(
            report["ok"] == true,
            "Verification failed ({})",
            report["status"]
        );
    } else {
        sandbox::before_write(result.values().map(|v| v.len() as u64).sum())?;
        let out = Path::new(opts.need("--out")?);
        files::write_dir(out, &result)?;
        if let Some(record) = receipt {
            let path = receipt_path(out);
            create(
                &path,
                format!("{}\n", serde_json::to_string_pretty(&record)?).as_bytes(),
            )?;
            eprintln!(
                "Snapshot {}  {}",
                record["source"]["commit"],
                path.display()
            );
        }
        if let Some(p) = opts.get("--zip") {
            write_zip(Path::new(p), &result)?
        }
    }
    Ok(())
}
fn main() -> Result<()> {
    let start = Instant::now();
    let mut args = env::args().skip(1).peekable();
    let worker = args.next_if_eq(&"--build-worker".to_owned()).is_some();
    let mut global = vec![];
    while args.peek().is_some_and(|s| {
        matches!(
            s.as_str(),
            "-a" | "--api" | "--network" | "--ca" | "--proxy" | "--use-login"
        )
    }) {
        let flag = args.next().unwrap();
        if flag == "--use-login" {
            global.push(flag);
        } else {
            let value = args
                .next()
                .with_context(|| format!("Expected value for {flag}"))?;
            global.extend([flag, value]);
        }
    }
    let Some(cmd) = args.next() else {
        ensure!(global.is_empty(), "Expected a command, for example doctor");
        print!("{HELP}");
        return Ok(());
    };
    if matches!(cmd.as_str(), "--help" | "-h" | "help") {
        print!("{HELP}");
        return Ok(());
    }
    if cmd == "web"
        && args
            .peek()
            .is_some_and(|v| matches!(v.as_str(), "--help" | "-h"))
    {
        println!("{}", web::HELP);
        return Ok(());
    }
    if matches!(cmd.as_str(), "--version" | "-V") {
        println!(
            concat!(
                "psidk ",
                env!("CARGO_PKG_VERSION"),
                " (SDK packs {}, digest {})"
            ),
            install::pack_tag()?,
            network::sdk::sdk_digest()
        );
        return Ok(());
    }
    ensure!(
        global.is_empty()
            || matches!(
                cmd.as_str(),
                "doctor" | "build" | "verify" | "new" | "deploy"
            ),
        "Global network options apply to doctor, new, build, verify and deploy"
    );
    if !worker
        && matches!(
            cmd.as_str(),
            "agent"
                | "test"
                | "test-ui"
                | "efficiency"
                | "debug"
                | "deploy"
                | "platform"
                | "tester"
                | "deps"
                | "audit"
                | "locate"
        )
    {
        let words = global.into_iter().chain(args).collect::<Vec<_>>();
        if cmd == "locate" {
            return locate::run(&words);
        }
        let ide = network::sdk::resolve(false)?;
        return match cmd.as_str() {
            "agent" => agent::run(&ide, &words),
            "deploy" => network::deploy(&ide, &words),
            "platform" => platform::run(&ide, &words),
            "tester" => tester::run(&ide, &words),
            "deps" | "audit" => project::run(&ide, &cmd, &words),
            _ => browser_cmd::run(&ide, &cmd, &words),
        };
    }
    let opt = Options::parse(&cmd, global.into_iter().chain(args))?;
    let policy = sandbox::Policy::parse(&opt)?;
    if worker {
        ensure!(policy.supervise(), "Invalid build worker");
    }

    if worker {
        policy.activate()?;
    }
    if cmd == "install" {
        return install::install(
            Path::new(opt.need("--dest")?),
            opt.get("--offline").map(Path::new),
            opt.get("--sdk").unwrap_or("all"),
        );
    }
    if policy.supervise() && !worker {
        if cmd == "build" {
            let (ide, _) = network::sdk::prepare(&cmd, &opt)?;
            check_output(&opt, &ide)?;
        }
        return policy.supervise_build(&cmd, &opt);
    }
    // An editor connection permission must never select a chain SDK or
    // cause sign-in. Only the browser reads from the configured origins.
    if cmd == "web" {
        return web::serve(
            &network::sdk::resolve(false)?,
            web::editor_port(opt.get("--port"))?,
            opt.get("--network"),
            opt.get("--github").is_some(),
        );
    }
    let (ide, network) = network::sdk::prepare(&cmd, &opt)?;
    if cmd == "build" {
        check_output(&opt, &ide)?;
    }
    match cmd.as_str() {
        "stage-pages" => pages::stage(&ide, opt.arg.as_ref().unwrap())?,
        "lock" => lock(&ide, opt.arg.as_ref().unwrap())?,
        "doctor" => println!("Verified SDK {}", ide.display()),
        "new" => new(&ide, opt.arg.as_ref().unwrap(), &opt)?,
        "build" | "verify" => run(
            &ide,
            opt.arg.as_ref().unwrap(),
            &opt,
            cmd == "verify",
            network,
            &policy,
        )?,
        _ => unreachable!(),
    }
    policy.check()?;
    let (cpu, rss) = limits::usage()?;
    eprintln!(
        "elapsed_s={:.3} cpu_s={cpu:.3} rss_peak_bytes={rss}",
        start.elapsed().as_secs_f64()
    );
    Ok(())
}
