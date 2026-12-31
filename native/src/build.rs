// Build the release from an immutable snapshot. Compiler products and JIT
// entries live in separate stores. A verifier is never given a product store.
use crate::{
    files::{Tree, fingerprint},
    host::Host,
    sdk_read,
    vm::Vm,
};
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::Write,
    os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    thread,
};
use tempfile::{NamedTempFile, TempDir};

type Deps = BTreeMap<String, String>;
const RUST: &str = "sdk/rust/rustc.wasm";
const TARGET: &str = "wasm32-wasip1";
fn scratch() -> Result<TempDir> {
    Ok(tempfile::Builder::new()
        .prefix("psidk-")
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir()?)
}
fn write(dir: &Path, key: &str, bytes: &[u8]) -> Result<()> {
    ensure!(
        key.split('/')
            .all(|s| !s.is_empty() && s != "." && s != ".." && !s.contains('\\')),
        "Invalid compiler input {key}"
    );
    let p = dir.join(key);
    fs::create_dir_all(p.parent().unwrap())?;
    crate::sandbox::before_write(bytes.len() as u64)?;
    fs::write(&p, bytes)?;
    fs::File::open(&p)?
        .set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(946684800))?;
    Ok(())
}
fn output(path: &Path) -> Result<Vec<u8>> {
    let m = fs::symlink_metadata(path)?;
    ensure!(
        m.is_file() && m.len() > 0 && m.len() <= 64 << 20,
        "Invalid compiler output"
    );
    Ok(fs::read(path)?)
}
pub struct Builder<'a> {
    pub ide: &'a Path,
    pub platform: Option<&'a crate::platform::Platform>,
    pub host: Host,
    pub jobs: usize,
    pub cache: Option<PathBuf>,
}
impl Builder<'_> {
    fn mount_platform(&self, dir: &Path) -> Result<()> {
        for (name, bytes) in self.platform.context("Missing verified platform")?.libs() {
            let path = format!("deps/{name}");
            ensure!(!dir.join(&path).try_exists()?, "Platform mount collision");
            write(dir, &path, bytes)?;
        }
        Ok(())
    }
    fn cached(
        &self,
        label: &str,
        key: Value,
        compile: impl FnOnce() -> Result<Vec<u8>>,
    ) -> Result<Vec<u8>> {
        let Some(cache) = &self.cache else {
            return compile();
        };
        let mut h = Sha256::new();
        h.update(b"psidk-project-v2");
        if let Some(p) = self.platform {
            h.update(b"/platform-v1/");
            h.update(p.handle.as_bytes())
        }
        // The profile inventories include compiler bytes and recipes. UI,
        // documentation and unrelated starter edits do not invalidate them.
        h.update(include_bytes!("../../inputs.json"));
        h.update(serde_json::to_vec(&key)?);
        let id = format!("{:x}", h.finalize());
        let path = cache.join(&id);
        if let Ok(bytes) = output(&path)
            && bytes.len() > 32
            && Sha256::digest([id.as_bytes(), &bytes[32..]].concat())[..] == bytes[..32]
        {
            eprintln!("Cache  Hit {label}");
            return Ok(bytes[32..].to_vec());
        }
        eprintln!("Cache  Miss {label}");
        let bytes = compile()?;
        let mut tmp = NamedTempFile::new_in(cache)?;
        tmp.write_all(&Sha256::digest([id.as_bytes(), &bytes].concat()))?;
        tmp.write_all(&bytes)?;
        tmp.persist(&path)?;
        Ok(bytes)
    }
    fn parallel<T: Sync, R: Send>(
        &self,
        list: &[T],
        f: impl Fn(&T) -> Result<R> + Sync,
    ) -> Result<Vec<R>> {
        let mut out = vec![];
        for chunk in list.chunks(self.jobs) {
            thread::scope(|s| -> Result<()> {
                let jobs: Vec<_> = chunk.iter().map(|item| s.spawn(|| f(item))).collect();
                for j in jobs {
                    out.push(
                        j.join()
                            .map_err(|_| anyhow::anyhow!("compiler worker panicked"))??,
                    );
                }
                Ok(())
            })?;
        }
        Ok(out)
    }
    fn optimize(&self, name: &str, input: &[u8]) -> Result<Vec<u8>> {
        self.optimize_with(name, input, "sdk/cargo/wasm-opt.wasm", None)
    }
    fn optimize_with(
        &self,
        name: &str,
        input: &[u8],
        tool: &str,
        level: Option<&str>,
    ) -> Result<Vec<u8>> {
        if level == Some("0") {
            return Ok(input.to_owned());
        }
        let digest = if let Some(key) = tool.strip_prefix("units/") {
            &crate::install::units().files[key]
        } else {
            &crate::hashes()[tool]
        };
        self.cached(name,json!(["opt",digest,level,format!("{:x}",Sha256::digest(input))]),||{
            let dir=scratch()?;let root=dir.path();
            write(root,"input.wasm",input)?;
            let opt=level.map(|level|format!("-O{level}")).unwrap_or_else(||"-O2 --shrink-level=1".to_owned());
            let args=format!("wasm-opt /input.wasm {opt} --enable-bulk-memory --enable-nontrapping-float-to-int --enable-sign-ext --enable-simd --enable-wide-arithmetic --enable-multivalue -o /output.wasm").split_whitespace().map(str::to_owned).collect::<Vec<_>>();
            eprintln!("Binaryen  {name}");
            self.host.run(tool,&[("/",root,true)],&args,&[("LANG".into(),"C".into()),("BINARYEN_CORES".into(),"1".into())])?;
            output(&root.join("output.wasm"))
        })
    }
}
pub fn store(dir: &Path) -> Result<PathBuf> {
    ensure!(dir.is_absolute(), "Expected absolute cache root");
    let path = dir.join("psidk-objects-v1");
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&path)?;
    for entry in [dir, path.as_path()] {
        let meta = entry.symlink_metadata()?;
        ensure!(
            meta.is_dir()
                && meta.uid() == rustix::process::geteuid().as_raw()
                && meta.mode() & 0o022 == 0,
            "Unsafe compiler store"
        );
    }
    Ok(path)
}

#[derive(Deserialize, Clone, Default)]
#[serde(default, rename_all = "camelCase")]
struct Unit {
    name: String,
    entry: String,
    root: String,
    externs: Deps,
    cfg: Vec<String>,
    types: Vec<String>,
    package: Value,
    edition: String,
    pkg_version: String,
    out_dir: String,
    role: String,
}
#[derive(Deserialize)]
struct Graph {
    modules: Vec<(String, String)>,
    externs: Vec<String>,
    generator: String,
    units: BTreeMap<String, Unit>,
    pkg: Value,
    hack: String,
}
fn lib(name: &str) -> String {
    format!("lib{}.rlib", name.replace('-', "_"))
}
fn dependencies(unit: &Unit) -> impl Iterator<Item = &str> {
    unit.externs.values().filter_map(|s| s.strip_prefix('@'))
}
pub(crate) fn bootstrap(ide: &Path, dir: &Path) -> Result<()> {
    mount_bootstrap(ide, dir, "")
}
fn mount_bootstrap(ide: &Path, dir: &Path, prefix: &str) -> Result<()> {
    let libs = sdk_read(ide, &format!("{prefix}sdk/rust/libs.mjs"))?;
    let list = std::str::from_utf8(&libs)?
        .trim()
        .strip_prefix("export default ")
        .context("No sysroot")?
        .trim_end_matches(';');
    for name in serde_json::from_str::<Vec<String>>(list)? {
        write(
            dir,
            &format!("sysroot/lib/rustlib/{TARGET}/lib/{name}"),
            &sdk_read(ide, &format!("{prefix}sdk/rust/{name}"))?,
        )?;
    }
    Ok(())
}
struct Workspace<'a> {
    spec: Graph,
    root: TempDir,
    project: String,
    key: String,
    b: &'a Builder<'a>,
    recipe: Option<&'a crate::profile::Profile>,
}
impl Workspace<'_> {
    fn compile(&self, u: &Unit, ty: &str, helper: Option<&[u8]>, libs: &Tree) -> Result<Vec<u8>> {
        let name = &u.name;
        let crate_name = name.replace('-', "_");
        let entry = if helper.is_some() {
            format!("/out/{name}.rs")
        } else {
            format!("{}/{}", self.project, u.entry)
        };
        let dir = if helper.is_some() {
            "/out".to_string()
        } else if u.root.is_empty() {
            self.project.clone()
        } else {
            format!("{}/{}", self.project, u.root)
        };
        let file = if ty == "rlib" {
            lib(name)
        } else {
            format!("{name}.wasm")
        };
        let version = if u.pkg_version.is_empty() {
            self.spec.pkg["version"]
                .as_str()
                .context("Missing workspace version")?
        } else {
            &u.pkg_version
        };
        let v = version.split('.').collect::<Vec<_>>();
        ensure!(v.len() >= 3, "Malformed package version");
        let debug = self.recipe.is_some_and(|r| r.debug);
        let cwd = if debug { &self.project } else { &dir };
        let env = [
            ("RUST_SYSROOT", "/sysroot"),
            ("TMPDIR", "/tmp"),
            ("PSISERVE_WASM_CWD", cwd),
            ("PWD", cwd),
            ("HOME", "/work"),
            ("LANG", "C"),
            ("CARGO", "/sdk/cargo"),
            ("RUSTC", "/sdk/rustc"),
            ("RUSTC_BOOTSTRAP", "1"),
            ("CARGO_CRATE_NAME", &crate_name),
            ("CARGO_MANIFEST_DIR", &dir),
            ("CARGO_MANIFEST_PATH", &format!("{dir}/Cargo.toml")),
            ("CARGO_PKG_NAME", name),
            ("CARGO_PKG_VERSION", version),
            (
                "CARGO_PKG_DESCRIPTION",
                u.package["description"].as_str().unwrap_or(""),
            ),
            ("CARGO_PKG_VERSION_MAJOR", v[0]),
            ("CARGO_PKG_VERSION_MINOR", v[1]),
            ("CARGO_PKG_VERSION_PATCH", v[2]),
            ("CARGO_PKG_VERSION_PRE", ""),
            ("CARGO_PKG_AUTHORS", ""),
            (
                "CARGO_PKG_REPOSITORY",
                self.spec.pkg["repository"].as_str().unwrap_or(""),
            ),
            ("SOURCE_DATE_EPOCH", "946684800"),
            (
                "OUT_DIR",
                if u.out_dir.is_empty() {
                    "/out"
                } else {
                    &u.out_dir
                },
            ),
            ("TARGET", TARGET),
            ("HOST", TARGET),
            ("PROFILE", if debug { "debug" } else { "release" }),
        ]
        .map(|(k, v)| (k.to_owned(), v.to_owned()));
        let mut args = [
            "rustc",
            "--sysroot",
            "/sysroot",
            &format!(
                "--edition={}",
                if u.edition.is_empty() {
                    "2021"
                } else {
                    &u.edition
                }
            ),
            "--target=wasm32-wasip1",
            "-Zwasm-proc-macros",
            "--crate-name",
            &crate_name,
            "--crate-type",
            ty,
            "-Clink-arg=--import-undefined",
        ]
        .map(str::to_owned)
        .to_vec();
        // A wrapper is the final link. Only its service's typed manifest
        // controls the stack. Do not pass arbitrary application flags.
        if ty == "cdylib"
            && helper.is_some()
            && let Some(service) = u.externs.get("service").and_then(|x| x.strip_prefix('@'))
            && let Some(unit) = self.spec.units.get(service)
            && let Some(stack) = unit.package.pointer("/metadata/psibase/stack-size")
        {
            let size = stack
                .as_u64()
                .filter(|n| *n > 0 && *n <= u32::MAX as u64 && n % 16 == 0)
                .context("Invalid Psibase stack-size. Use a positive aligned multiple of 16.")?;
            args.extend([
                "-Clink-arg=-z".to_owned(),
                format!("-Clink-arg=stack-size={size}"),
            ]);
        }
        let compiler = if self.recipe.is_some() {
            let level = if debug { "0" } else { "s" };
            args.push(format!("-Copt-level={level}"));
            args.extend(["-Ccodegen-units=1", "-Cembed-bitcode=no"].map(str::to_owned));
            if debug {
                args.extend(
                    ["-Cdebuginfo=2", "-Cdwarf-version=4", "-Cstrip=none"].map(str::to_owned),
                )
            } else {
                args.push("-Cstrip=symbols".to_owned())
            }
            "units/sdk/rust/rustc.wasm"
        } else {
            args.extend(
                [
                    "-Copt-level=z",
                    "-Ccodegen-units=1",
                    "-Clinker-plugin-lto",
                    "-Cstrip=symbols",
                ]
                .map(str::to_owned),
            );
            if ty == "cdylib" {
                args.extend(["-Clink-arg=--lto-O2", "-Clink-arg=--threads=1"].map(str::to_owned));
            }
            RUST
        };
        args.extend(
            [
                "-Cpanic=abort",
                "--color=never",
                "-Ldependency=/deps",
                "-Ldependency=/out",
            ]
            .map(str::to_owned),
        );
        for feature in &u.cfg {
            args.extend(["--cfg".to_owned(), feature.clone()]);
        }
        for (alias, dep) in &u.externs {
            let path = if let Some(local) = dep.strip_prefix('@') {
                format!("/out/{}", lib(local))
            } else {
                format!("/deps/{dep}")
            };
            args.extend(["--extern".to_owned(), format!("{alias}={path}")]);
        }
        args.extend([entry, "-o".to_owned(), format!("/out/{file}")]);
        let mut needs = BTreeSet::new();
        let mut pending: Vec<_> = dependencies(u).collect();
        while let Some(key) = pending.pop() {
            if needs.insert(key) {
                pending.extend(dependencies(&self.spec.units[key]));
            }
        }
        let mut h = Sha256::new();
        for key in &needs {
            h.update(Sha256::digest(
                libs.get(*key)
                    .with_context(|| format!("missing crate {key}"))?,
            ))
        }
        h.update(helper.unwrap_or_default());
        self.b.cached(
            name,
            json!(["rustc", self.key, args, env, format!("{:x}", h.finalize())]),
            || {
                eprintln!("rustc  {name} · {ty}");
                let tmp = scratch()?;
                let root = tmp.path();
                for d in ["tmp", "out"] {
                    fs::create_dir(root.join(d))?;
                }
                for key in needs {
                    write(root, &format!("out/{}", lib(key)), &libs[key])?
                }
                if let Some(bytes) = helper {
                    write(root, &format!("out/{name}.rs"), bytes)?;
                }
                let base = self.root.path();
                self.b
                    .host
                    .run(
                        compiler,
                        &[
                            ("/", root, true),
                            ("/work", &base.join("work"), false),
                            ("/sysroot", &base.join("sysroot"), false),
                            ("/deps", &base.join("deps"), false),
                        ],
                        &args,
                        &env,
                    )
                    .with_context(|| format!("Compiling {name}"))?;
                output(&root.join("out").join(file))
            },
        )
    }
}

fn unit(name: &str, deps: Deps) -> Unit {
    Unit {
        name: name.into(),
        externs: deps,
        ..Default::default()
    }
}
impl Builder<'_> {
    fn cargo(&self, vm: &mut Vm, meta: &Value) -> Result<Tree> {
        let (recipe, project) = vm.call("cargo", Value::Null, Tree::new())?;
        let spec: Graph = serde_json::from_value(recipe)?;
        let account = meta["account"].as_str().context("No account")?;
        let cpp = meta["manifest"]["implementation"] == "cpp";
        let root = scratch()?;
        let dir = root.path();
        bootstrap(self.ide, dir)?;
        let packages: Value =
            serde_json::from_slice(&sdk_read(self.ide, "sdk/cargo/manifest.json")?)?;
        for file in packages["files"]
            .as_array()
            .context("Missing dependency list")?
        {
            let key = file["sha256"].as_str().context("missing digest")?;
            let name = file["path"]
                .as_str()
                .context("dependency path")?
                .trim_start_matches('/');
            let bytes = sdk_read(self.ide, &format!("sdk/cargo/files/{key}"))?;
            write(dir, name, &bytes)?;
        }
        self.mount_platform(dir)?;
        let name = format!("{}{}", account[..1].to_uppercase(), &account[1..]);
        let folder = dir.join("work").join(&name);
        for (p, bytes) in &project {
            write(&folder, p, bytes)?;
        }
        write(&folder, "client-plugin/api/schema.bin", &[])?;
        let mut ws = Workspace {
            spec,
            root,
            key: fingerprint(&project),
            project: format!("/work/{name}"),
            b: self,
            recipe: None,
        };
        let mut libs = Tree::new();
        let mut unbuilt = ws
            .spec
            .units
            .values()
            .filter(|u| !u.types.iter().any(|s| s == "cdylib"))
            .collect::<Vec<_>>();
        while !unbuilt.is_empty() {
            let (ready, pending): (Vec<_>, Vec<_>) = unbuilt
                .into_iter()
                .partition(|u| dependencies(u).all(|name| libs.contains_key(name)));
            ensure!(!ready.is_empty(), "Unresolved dependencies in SDK graph");
            let outputs = self.parallel(&ready, |u| {
                Ok((u.name.clone(), ws.compile(u, "rlib", None, &libs)?))
            })?;
            libs.extend(outputs);
            unbuilt = pending;
        }
        let mut pkg = unit(
            &format!("{account}-pkg"),
            BTreeMap::from([
                (account.to_owned(), format!("@{account}")),
                (format!("r_{account}"), format!("@r-{account}")),
                ("psibase_user_workspace_hack".into(), ws.spec.hack.clone()),
            ]),
        );
        pkg.entry = format!("{account}_package.rs");
        if let Some(name) = meta["manifest"]["validator"].as_str() {
            pkg.externs
                .insert(name.replace('-', "_"), format!("@{name}"));
        }
        ws.compile(&pkg, "rlib", None, &libs)?;
        let mut externs = BTreeMap::new();
        for key in &ws.spec.externs {
            let value = if key == "psio" {
                ws.spec.units[account].externs["psio"].clone()
            } else {
                format!("@{}", key.replace('_', "-"))
            };
            externs.insert(key.clone(), value);
        }
        let generator = ws.compile(
            &unit("schema_generator", externs),
            "cdylib",
            Some(ws.spec.generator.as_bytes()),
            &libs,
        )?;
        let (_, schemas) = vm.call(
            "schemas",
            Value::Null,
            Tree::from([("generator".to_owned(), generator)]),
        )?;
        for (path, b) in &schemas {
            write(&folder, path, b)?;
        }
        eprintln!(
            "Schema  {} records from the compiled generator",
            schemas.len()
        );
        ws.key.push_str(&fingerprint(&schemas));
        let api = format!("{account}-client-api");
        libs.insert(
            api.clone(),
            ws.compile(&ws.spec.units[&api], "rlib", None, &libs)?,
        );
        let headers = if cpp {
            vm.call("cpp", Value::Null, Tree::new())?.1
        } else {
            Tree::new()
        };
        let wrapper = sdk_read(self.ide, "sdk/cargo/service.rs")?;
        let jobs = self.parallel(&ws.spec.modules, |(name, path)| {
            if cpp && name == account {
                let data = self.cached(name, json!(["cpp", fingerprint(&headers)]), || {
                    crate::cpp::service(
                        &self.host,
                        self.ide,
                        &headers,
                        &format!("services/{account}.cpp"),
                    )
                })?;
                return Ok((name.clone(), data));
            }
            if path.starts_with("server/") {
                let u = unit(
                    &format!("wrap_{}", name.replace('-', "_")),
                    Deps::from([("service".into(), format!("@{name}"))]),
                );
                return Ok((
                    name.clone(),
                    ws.compile(&u, "cdylib", Some(&wrapper), &libs)?,
                ));
            }
            Ok((
                name.clone(),
                ws.compile(&ws.spec.units[name], "cdylib", None, &libs)?,
            ))
        })?;
        let mut linked = Tree::new();
        let mut raw = Tree::new();
        for (name, bytes) in jobs {
            if (cpp && name == account) || ws.spec.units[&name].types.iter().any(|s| s == "cdylib")
            {
                linked.insert(name, bytes);
            } else {
                raw.insert(name, bytes);
            }
        }
        linked.extend(vm.call("link", Value::Null, raw)?.1);
        let services = ws
            .spec
            .modules
            .iter()
            .filter(|(_, p)| p.starts_with("server/"))
            .collect::<Vec<_>>();
        let done = self.parallel(&services, |(name, _)| {
            Ok((name.clone(), self.optimize(name, &linked[name])?))
        })?;
        linked.extend(done);
        // Preserve the profile's insertion order for the imports.json digest list.
        Ok(vm.call("embed", Value::Null, linked)?.1)
    }
    pub fn build_with_profile(
        &self,
        vm: &mut Vm,
        meta: &Value,
        mode: &crate::profile::Profile,
    ) -> Result<Tree> {
        if meta["profile"] == "units" {
            return self.units(vm, meta, mode);
        }
        if mode.marker().is_some() {
            ensure!(
                matches!(meta["profile"].as_str(), Some("cpp" | "rust")),
                "Configurable optimization and DWARF builds require a standalone Rust or C++ project"
            );
        }
        let m = &meta["manifest"];
        {
            vm.call("resolve", Value::Null, Tree::new())?;
            let generated = if m.get("cargo").is_some() {
                self.cargo(vm, meta)?
            } else {
                Tree::new()
            };
            let mut modules = Tree::new();
            for kind in ["cpp", "rust"] {
                let mut names = BTreeSet::new();
                if let Some(name) = m[kind].as_str() {
                    names.insert(name);
                }
                for a in m["artifacts"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|v| v["kind"] == kind)
                {
                    names.insert(a["source"].as_str().context("artifact input")?);
                }
                for path in names {
                    let (plan, inputs) = vm.call(
                        "single",
                        json!({"kind":kind,"path":path,"debug":mode.debug}),
                        Tree::new(),
                    )?;
                    let bytes = self.cached(
                        path,
                        json!(["single", kind, fingerprint(&inputs), plan, mode.marker()]),
                        || match kind {
                            "cpp" => crate::cpp::standalone(&self.host, &inputs, mode, path),
                            _ => crate::single::rust(
                                &self.host, self.ide, &inputs, &plan, mode, path,
                            ),
                        },
                    )?;
                    modules.insert(path.to_owned(), bytes);
                }
            }
            vm.call("web", Value::Null, modules)?;
            vm.call("append", Value::Null, generated)?;
            vm.call("docs", Value::Null, Tree::new())?;
            vm.call("interfaces", Value::Null, Tree::new())?;
        }
        if m["typescript"] == "strict" {
            vm.call("types", Value::Null, Tree::new())?;
        }
        let mut result = vm.call("finish", Value::Null, Tree::new())?.1;
        if let Some(marker) = mode.marker() {
            ensure!(
                result
                    .insert("build-profile.json".into(), serde_json::to_vec(&marker)?)
                    .is_none(),
                "Reserved build profile path"
            );
        }
        Ok(result)
    }
}

#[path = "units.rs"]
mod units;

#[path = "unit_cpp.rs"]
mod unit_cpp;

// Clear only completed compiler objects. Do not touch JIT caches, temporary
// files of concurrent jobs, or other entries in the user-selected directory.
pub fn clear_cache(root: &Path) -> Result<()> {
    let path = store(root)?;
    for item in fs::read_dir(path)? {
        let item = item?;
        let name = item.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if name.len() == 64
            && name.bytes().all(|c| c.is_ascii_hexdigit())
            && item.file_type()?.is_file()
            && let Err(e) = fs::remove_file(item.path())
            && e.kind() != std::io::ErrorKind::NotFound
        {
            return Err(e.into());
        }
    }
    Ok(())
}
#[test]
fn cache_clear_is_scoped_to_compiler_objects() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let cache = store(dir.path())?;
    let artifact = cache.join("a".repeat(64));
    let sibling = cache.join("notes");
    fs::write(&artifact, "test")?;
    fs::write(&sibling, "keep")?;
    std::os::unix::fs::symlink(&sibling, cache.join("b".repeat(64)))?;
    clear_cache(dir.path())?;
    assert!(!artifact.exists());
    assert!(sibling.exists() && cache.join("b".repeat(64)).exists());
    Ok(())
}
