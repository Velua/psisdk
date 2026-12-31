//! The tester a project's Rust tests run on, with the packages its test
//! chains install: one immutable Files folder a network builds from its
//! Psibase commit. The project's tester.lock names it.
use crate::{
    files::Tree,
    platform::{FLAGS, bounded, folder},
    vm::Vm,
};
use anyhow::{Context, Result, ensure};
use rustix::fs::{CWD, Dir, Mode, RenameFlags, openat, renameat_with};
use serde_json::Value;
use std::{
    fs::{self, File},
    io::Read,
    os::unix::fs::DirBuilderExt,
    path::{Path, PathBuf},
};

const INDEX: &str = "index.json";
const MODULE: &str = "psitestw.wasm";
const PACKAGES: usize = 255;

// Keep in step with ide/tester.mjs, which holds the set to the index's list.
fn package(name: &str) -> bool {
    name.strip_suffix(".psi").is_some_and(|stem| {
        (1..=63).contains(&stem.len())
            && stem.as_bytes()[0].is_ascii_alphabetic()
            && stem.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
    })
}

fn root() -> Result<PathBuf> {
    Ok(crate::project::cache_root()?.join("testers-v1"))
}

fn file(dir: &File, name: &str) -> Result<Vec<u8>> {
    ensure!(
        name == INDEX || name == MODULE || package(name),
        "Unexpected tester file"
    );
    bounded(dir, name, if name == INDEX { 4 << 20 } else { 64 << 20 })
}

// The loopback server is read-only. No listing, path aliases or project files.
// Each browser independently authenticates the full set before using any bytes.
pub fn asset(key: &str) -> Option<Vec<u8>> {
    let (cid, name) = key.strip_prefix("tester/")?.split_once('/')?;
    file(&folder(&root().ok()?, cid).ok()?, name).ok()
}

fn read(dir: &File) -> Result<Tree> {
    let mut names = Vec::new();
    for entry in Dir::read_from(dir)? {
        let entry = entry?;
        let name = entry.file_name().to_str()?;
        if matches!(name, "." | "..") {
            continue;
        }
        ensure!(names.len() < PACKAGES + 2, "Unexpected file in tester folder");
        names.push(name.to_string());
    }
    names
        .into_iter()
        .map(|name| {
            let data = file(dir, &name)?;
            Ok((name, data))
        })
        .collect()
}

// Authenticate the folder and keep exactly the bytes that were checked.
fn checked(vm: &mut Vm, pin: &Value, base: &Path) -> Result<(String, Tree)> {
    let handle = pin["handle"].as_str().context("Missing tester CID")?;
    let dir = folder(base, handle).with_context(|| {
        format!("Missing tester {handle}. Run psidk tester install PROJECT --source DIR")
    })?;
    let (_, files) = vm.call("verifyTester", pin.clone(), read(&dir)?)?;
    Ok((handle.into(), files))
}

fn install(ide: &Path, lock: Vec<u8>, source: Option<&Path>) -> Result<String> {
    let mut vm = Vm::new(ide)?;
    let pin = vm
        .call(
            "testerLock",
            Value::Null,
            Tree::from([("tester.lock".into(), lock)]),
        )?
        .0;
    let base = root()?;
    let id = pin["handle"].as_str().context("Missing tester handle")?;
    if let Some(pool) = source {
        let dest = base.join(id);
        if !dest.try_exists()? {
            let (handle, files) = checked(&mut vm, &pin, pool)?;
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(&base)?;
            ensure!(
                base.symlink_metadata()?.is_dir(),
                "Expected tester cache directory"
            );
            let stage = tempfile::Builder::new().tempdir_in(&base)?;
            for (name, bytes) in &files {
                fs::write(stage.path().join(name), bytes)?
            }
            match renameat_with(CWD, stage.path(), CWD, &dest, RenameFlags::NOREPLACE) {
                Ok(()) => return Ok(handle),
                Err(rustix::io::Errno::EXIST) => (), // concurrent import: verify the winning copy
                Err(e) => return Err(e.into()),
            }
        }
    }
    Ok(checked(&mut vm, &pin, &base)?.0)
}

pub fn run(ide: &Path, words: &[String]) -> Result<()> {
    let open = |dir: &str| openat(CWD, Path::new(dir), FLAGS | rustix::fs::OFlags::DIRECTORY, Mode::empty());
    let (dir, source) = match words {
        // What a network writes as tester.lock for a folder it has built.
        [cmd, d] if cmd == "lock" => {
            let dir: File = open(d)?.into();
            let tree = read(&dir)?;
            let pin = Vm::new(ide)?.call("lockTester", Value::Null, tree)?.0;
            println!("{}", serde_json::to_string_pretty(&pin)?);
            return Ok(());
        }
        [cmd, d] if cmd == "check" => (d, None),
        [cmd, d, flag, p] if cmd == "install" && flag == "--source" => (d, Some(Path::new(p))),
        _ => anyhow::bail!(
            "Use psidk tester install PROJECT --source DIR, psidk tester check PROJECT or psidk tester lock FOLDER"
        ),
    };
    let f: File = openat(open(dir)?, "tester.lock", FLAGS, Mode::empty())?.into();
    ensure!(f.metadata()?.is_file(), "Expected a tester.lock file");
    let mut lock = Vec::new();
    f.take(4097).read_to_end(&mut lock)?;
    println!("{}", install(ide, lock, source)?);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::package;

    #[test]
    fn a_tester_package_is_a_psi_file_by_a_package_name() {
        for name in ["Tokens.psi", "XDefault.psi", "Dev-Tools2.psi", "a.psi"] {
            assert!(package(name), "{name}");
        }
        for name in [
            "index.json",
            "psitestw.wasm",
            ".psi",
            "2Tokens.psi",
            "Tokens.psi.br",
            "Tok_ens.psi",
            "../Tokens.psi",
            "dir/Tokens.psi",
            "Tokens.PSI",
            "",
        ] {
            assert!(!package(name), "{name}");
        }
    }
}
