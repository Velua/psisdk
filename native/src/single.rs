//! Freestanding Rust 2021 release recipe shared with the browser's rust.mjs.
//! The validated library plan is already in dependency order. Keep that order
//! both when staging source and when passing --extern to the final crate.
use crate::{build::bootstrap, files::Tree, host::Host};
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::BTreeSet,
    fs::{self, File},
    io::Write,
    os::unix::fs::PermissionsExt,
    path::Path,
};

#[derive(Deserialize)]
struct Library {
    rust: bool,
    features: Vec<String>,
    dependencies: Vec<String>,
}

fn name_ok(name: &str) -> bool {
    name.len() <= 63
        && name.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn source(root: &Path, path: &str, data: &[u8]) -> Result<()> {
    ensure!(
        path.ends_with(".rs")
            && !path.contains('\\')
            && path.split('/').all(|p| !matches!(p, "" | "." | "..")),
        "Invalid Rust input {path:?}"
    );
    let path = root.join(path);
    fs::create_dir_all(path.parent().context("Missing source directory")?)?;
    crate::sandbox::before_write(data.len() as u64)?;
    File::create_new(path)?.write_all(data)?;
    Ok(())
}

fn compile(
    host: &Host,
    root: &Path,
    has_plan: bool,
    entry: &str,
    out: &str,
    id: Option<&str>,
    options: Vec<String>,
) -> Result<()> {
    let mut args = [
        "rustc",
        "--sysroot",
        "/sysroot",
        "--target",
        "wasm32-wasip1",
        "--edition",
        "2021",
        "--crate-type",
    ]
    .map(str::to_owned)
    .to_vec();
    if let Some(id) = id {
        args.extend(["rlib", "--crate-name", id].map(str::to_owned));
    } else {
        args.push("cdylib".into());
    }
    args.extend(
        [
            "--color",
            "never",
            "-Cpanic=abort",
            "-Copt-level=z",
            "-Ccodegen-units=1",
            "-Clinker-plugin-lto",
            "-Cstrip=symbols",
        ]
        .map(str::to_owned),
    );
    if id.is_none() {
        args.extend(["-Clink-arg=--lto-O2", "-Clink-arg=--threads=1"].map(str::to_owned));
    }
    args.push("-Clink-self-contained=no".into());
    if has_plan {
        args.push("-Ldependency=/work".into());
    }
    args.extend(options);
    args.extend([format!("/{entry}"), "-o".into(), format!("/{out}")]);
    let env = [
        ("RUST_SYSROOT", "/sysroot"),
        ("TMPDIR", "/tmp"),
        ("PSISERVE_WASM_CWD", "/work"),
        ("PWD", "/work"),
        ("HOME", "/work"),
        ("LANG", "C"),
    ]
    .map(|(k, v)| (k.to_owned(), v.to_owned()));
    host.run(
        "sdk/rust/rustc.wasm",
        &[
            ("/", root, false),
            ("/sysroot", &root.join("sysroot"), false),
            ("/work", &root.join("work"), true),
            ("/tmp", &root.join("tmp"), true),
        ],
        &args,
        &env,
    )
    .with_context(|| format!("Compiling /{entry}"))?;
    let meta = fs::symlink_metadata(root.join(out))?;
    ensure!(
        meta.is_file() && (1..=64 << 20).contains(&meta.len()),
        "Invalid rustc output /{out}"
    );
    Ok(())
}

pub fn rust(host: &Host, ide: &Path, inputs: &Tree, plan: &Value) -> Result<Vec<u8>> {
    let libs: Vec<(String, Library)> = serde_json::from_value(plan.clone())?;
    let has_plan = !libs.is_empty();
    let dir = tempfile::Builder::new()
        .prefix("psidk-rust-")
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir()?;
    let root = dir.path();
    fs::create_dir(root.join("tmp"))?;
    bootstrap(ide, root)?;
    source(
        root,
        "work/lib.rs",
        inputs.get("work/lib.rs").context("Missing work/lib.rs")?,
    )?;

    let mut crates: Vec<(String, String)> = Vec::new();
    let mut names = BTreeSet::new();
    for (name, lib) in libs {
        if !lib.rust {
            continue;
        }
        let id = name.replace('-', "_");
        ensure!(
            name_ok(&name) && names.insert(id.clone()),
            "Invalid or duplicate Rust library {name}"
        );
        let base = format!("work/libraries/{name}/");
        let entry = format!("{base}src/lib.rs");
        ensure!(inputs.contains_key(&entry), "Missing /{entry}");
        // As in rust.mjs, only expose .rs files and only as each library
        // enters the build. Earlier crates cannot include a later crate's files.
        for (key, data) in inputs
            .range(base.clone()..)
            .take_while(|(p, _)| p.starts_with(&base))
        {
            if key.ends_with(".rs") {
                source(root, key, data)?;
            }
        }
        let mut options = Vec::new();
        for feature in lib.features {
            ensure!(name_ok(&feature), "Invalid Rust library feature");
            options.extend(["--cfg".into(), format!("feature=\"{feature}\"")]);
        }
        for dep in lib.dependencies {
            let (_, path) = crates
                .iter()
                .find(|(key, _)| key == &dep)
                .with_context(|| format!("Missing Rust library {dep}"))?;
            options.extend(["--extern".into(), path.clone()]);
        }
        let out = format!("work/lib{id}.rlib");
        compile(host, root, has_plan, &entry, &out, Some(&id), options)?;
        crates.push((name, format!("{id}=/{out}")));
    }
    let external = crates
        .into_iter()
        .flat_map(|(_, path)| ["--extern".into(), path])
        .collect();
    compile(
        host,
        root,
        has_plan,
        "work/lib.rs",
        "work/lib.wasm",
        None,
        external,
    )?;
    let code = fs::read(root.join("work/lib.wasm"))?;
    wasmtime::Module::validate(&wasmtime::Engine::default(), &code)
        .map_err(|e| anyhow::anyhow!("Invalid linked Rust module: {e:#}"))?;
    Ok(code)
}
