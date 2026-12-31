//! An immutable Files folder is the only link between a project and its
//! platform libraries. The compiler controls every mount path and compiler flag.
use crate::{files::Tree, vm::Vm};
use anyhow::{Context, Result, ensure};
use rustix::fs::{CWD, Dir, Mode, OFlags, RenameFlags, openat, renameat_with};
use serde_json::Value;
use std::{
    fs::{self, File},
    io::Read,
    os::unix::fs::{DirBuilderExt, MetadataExt},
    path::{Path, PathBuf},
};

const MANIFEST: &str = "abi.json";
const LIBRARIES: usize = 24;

// A platform supplies every library of Psibase, each the library or the
// macro module of a crate named psibase, psibase_*, psio or psio_*, or
// event_wire. Keep in step with ide/platform.mjs, which holds the set to the
// manifest's list.
fn library(name: &str) -> bool {
    let hex = |s: &str| s.len() == 16 && s.bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'));
    let (stem, module) = match (name.strip_suffix(".rlib"), name.strip_suffix(".wasm")) {
        (Some(stem), _) => match stem.strip_prefix("lib") {
            Some(stem) => (stem, false),
            None => return false,
        },
        (_, Some(stem)) => (stem, true),
        _ => return false,
    };
    let krate = match stem.rsplit_once('-') {
        Some((krate, tag)) if hex(tag) => krate,
        None if !module => stem,
        _ => return false,
    };
    let mut words = krate.split('_');
    krate == "event_wire"
        || !krate.ends_with("_workspace_hack")
            && matches!(words.next(), Some("psibase" | "psio"))
            && words
                .all(|w| !w.is_empty() && w.bytes().all(|c| matches!(c, b'a'..=b'z' | b'0'..=b'9')))
}
pub(crate) const FLAGS: OFlags = OFlags::RDONLY
    .union(OFlags::CLOEXEC)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::NONBLOCK);

fn root() -> Result<PathBuf> {
    Ok(crate::project::cache_root()?.join("platforms-v1"))
}

pub(crate) fn folder(base: &Path, handle: &str) -> Result<File> {
    ensure!(
        handle.len() == 59
            && handle.starts_with("bafybei")
            && handle
                .bytes()
                .all(|c| c.is_ascii_lowercase() || matches!(c, b'2'..=b'7')),
        "Invalid folder CID"
    );
    let dir = openat(CWD, base, FLAGS | OFlags::DIRECTORY, Mode::empty())?;
    Ok(openat(dir, handle, FLAGS | OFlags::DIRECTORY, Mode::empty())?.into())
}

fn file(dir: &File, name: &str) -> Result<Vec<u8>> {
    ensure!(
        name == MANIFEST || library(name),
        "Unexpected platform file"
    );
    bounded(dir, name, if name == MANIFEST { 1 << 20 } else { 128 << 20 })
}

// One regular file of an immutable folder, of a name the caller has checked.
pub(crate) fn bounded(dir: &File, name: &str, max: u64) -> Result<Vec<u8>> {
    let mut f: File = openat(dir, name, FLAGS, Mode::empty())?.into();
    let meta = f.metadata()?;
    ensure!(
        meta.is_file() && meta.nlink() == 1 && (1..=max).contains(&meta.len()),
        "Expected a bounded regular file"
    );
    let mut data = vec![0; meta.len() as usize];
    f.read_exact(&mut data)?;
    ensure!(
        f.metadata()?.len() == meta.len(),
        "File changed during read"
    );
    Ok(data)
}

// The loopback server is read-only. No listing, path aliases or project files.
// Each browser independently authenticates the full set before using any bytes.
pub fn asset(key: &str) -> Option<Vec<u8>> {
    let (cid, name) = key.strip_prefix("platform/")?.split_once('/')?;
    file(&folder(&root().ok()?, cid).ok()?, name).ok()
}
fn read(base: &Path, handle: &str) -> Result<Tree> {
    let dir = folder(base, handle).with_context(|| {
        format!("Missing platform {handle}. Run psidk platform install PROJECT --source DIR")
    })?;
    let mut names = vec![MANIFEST.to_string()];
    for entry in Dir::read_from(&dir)? {
        let entry = entry?;
        let name = entry.file_name().to_str()?;
        if matches!(name, "." | ".." | MANIFEST) {
            continue;
        }
        ensure!(
            library(name) && names.len() <= LIBRARIES,
            "Unexpected file in platform package"
        );
        names.push(name.into());
    }
    names
        .into_iter()
        .map(|name| {
            let data = file(&dir, &name)?;
            Ok((name, data))
        })
        .collect()
}

pub struct Platform {
    pub handle: String,
    files: Tree,
}
impl Platform {
    // Authenticate and retain exactly the bytes the compiler will see.
    // Never resolve a checked path again when mounting the private volume.
    fn checked(vm: &mut Vm, pin: &Value, base: &Path) -> Result<Self> {
        let handle = pin["handle"].as_str().context("Missing platform CID")?;
        let tree = read(base, handle)?;
        let (_, files) = vm.call("verifyPlatform", pin.clone(), tree)?;
        Ok(Self {
            handle: handle.into(),
            files,
        })
    }
    pub fn libs(&self) -> impl Iterator<Item = (&str, &[u8])> {
        self.files
            .iter()
            .filter(|(name, _)| name.as_str() != MANIFEST)
            .map(|(name, bytes)| (name.as_str(), bytes.as_slice()))
    }
}

fn parse(vm: &mut Vm, lock: Vec<u8>) -> Result<Value> {
    Ok(vm
        .call(
            "platformLock",
            Value::Null,
            Tree::from([("platform.lock".into(), lock)]),
        )?
        .0)
}

pub fn load(vm: &mut Vm, profile: &str, lock: Option<Vec<u8>>) -> Result<Option<Platform>> {
    if !matches!(profile, "cargo" | "units") {
        return Ok(None);
    }
    let pin = parse(
        vm,
        lock.context("This build needs a platform.lock from the target network")?,
    )?;
    Ok(Some(Platform::checked(vm, &pin, &root()?)?))
}

pub fn install(ide: &Path, lock: Vec<u8>, source: Option<&Path>) -> Result<String> {
    let mut vm = Vm::new(ide)?;
    let pin = parse(&mut vm, lock)?;
    let base = root()?;
    let id = pin["handle"].as_str().context("Missing platform handle")?;
    if let Some(pool) = source {
        let dest = base.join(id);
        if !dest.try_exists()? {
            let selected = Platform::checked(&mut vm, &pin, pool)?;
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(&base)?;
            ensure!(
                base.symlink_metadata()?.is_dir(),
                "Expected platform cache directory"
            );
            let stage = tempfile::Builder::new().tempdir_in(&base)?;
            for (name, bytes) in &selected.files {
                fs::write(stage.path().join(name), bytes)?
            }
            match renameat_with(CWD, stage.path(), CWD, &dest, RenameFlags::NOREPLACE) {
                Ok(()) => return Ok(selected.handle),
                Err(rustix::io::Errno::EXIST) => (), // concurrent import: verify the winning copy
                Err(e) => return Err(e.into()),
            }
        }
    }
    Ok(Platform::checked(&mut vm, &pin, &base)?.handle)
}
pub fn run(ide: &Path, words: &[String]) -> Result<()> {
    let (dir, source) = match words {
        [cmd, d] if cmd == "check" => (d, None),
        [cmd, d, flag, p] if cmd == "install" && flag == "--source" => (d, Some(Path::new(p))),
        _ => anyhow::bail!(
            "Use psidk platform install PROJECT --source DIR or psidk platform check PROJECT"
        ),
    };
    let root = openat(
        CWD,
        Path::new(dir),
        FLAGS | OFlags::DIRECTORY,
        Mode::empty(),
    )?;
    let f: File = openat(root, "platform.lock", FLAGS, Mode::empty())?.into();
    ensure!(f.metadata()?.is_file(), "Expected a platform.lock file");
    let mut lock = Vec::new();
    f.take(4097).read_to_end(&mut lock)?;
    println!("{}", install(ide, lock, source)?);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::library;

    #[test]
    fn a_platform_file_is_a_library_of_psibase() {
        for name in [
            "libpsibase.rlib",
            "libpsibase_service-93cb2e1d71b05438.rlib",
            "libpsio-0123456789abcdef.rlib",
            "libpsibase_checker_list.rlib",
            "psio_macros-0123456789abcdef.wasm",
            "psibase_macros_derive-0123456789abcdef.wasm",
            "libevent_wire-6f6fb86794d518c2.rlib",
        ] {
            assert!(library(name), "{name}");
        }
        for name in [
            "abi.json",
            "libserde-0123456789abcdef.rlib",
            "libpsiox-0123456789abcdef.rlib",
            "libpsibase.rlib.br",
            "psibase.wasm",
            "psio_macros.wasm",
            "libpsibase-0123456789ABCDEF.rlib",
            "libpsibase_rust_workspace_hack-23657d3e895e884f.rlib",
            "libpsibase_-0123456789abcdef.rlib",
            "libpsibase_Service.rlib",
            "libevent_wire_more.rlib",
            "../libpsibase.rlib",
            "tool.mjs",
            "",
        ] {
            assert!(!library(name), "{name}");
        }
    }
}
