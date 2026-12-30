//! An immutable Files folder is the only link between a project and its
//! platform libraries. The compiler controls every mount path and compiler flag.
use crate::{files::Tree, vm::Vm};
use anyhow::{Context, Result, ensure};
use rustix::fs::{CWD, Dir, Mode, OFlags, RenameFlags, openat, renameat_with};
use serde_json::Value;
use std::{
    env,
    fs::{self, File},
    io::Read,
    os::unix::fs::{DirBuilderExt, MetadataExt},
    path::{Path, PathBuf},
};

const FILES: [&str; 3] = [
    "abi.json",
    "libpsibase.rlib",
    "libpsibase_service-93cb2e1d71b05438.rlib",
];
const FLAGS: OFlags = OFlags::RDONLY
    .union(OFlags::CLOEXEC)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::NONBLOCK);

fn root() -> Result<PathBuf> {
    let base = if let Some(p) = env::var_os("PSIDK_DEPENDENCY_CACHE") {
        PathBuf::from(p)
    } else if !cfg!(target_os = "macos")
        && let Some(dir) = env::var_os("XDG_CACHE_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
    {
        dir.join("psidk/providers-v1")
    } else {
        PathBuf::from(env::var_os("HOME").context("Set HOME or PSIDK_DEPENDENCY_CACHE")?).join(
            if cfg!(target_os = "macos") {
                "Library/Caches/psidk/providers-v1"
            } else {
                ".cache/psidk/providers-v1"
            },
        )
    };
    ensure!(
        base.is_absolute(),
        "Use an absolute PSIDK_DEPENDENCY_CACHE path"
    );
    Ok(base.join("platforms-v1"))
}

fn folder(base: &Path, handle: &str) -> Result<File> {
    ensure!(
        handle.len() == 59
            && handle.starts_with("bafybei")
            && handle
                .bytes()
                .all(|c| c.is_ascii_lowercase() || matches!(c, b'2'..=b'7')),
        "Invalid platform folder CID"
    );
    let dir = openat(CWD, base, FLAGS | OFlags::DIRECTORY, Mode::empty())?;
    Ok(openat(dir, handle, FLAGS | OFlags::DIRECTORY, Mode::empty())?.into())
}

fn file(dir: &File, name: &str) -> Result<Vec<u8>> {
    ensure!(FILES.contains(&name), "Unexpected platform file");
    let mut f: File = openat(dir, name, FLAGS, Mode::empty())?.into();
    let meta = f.metadata()?;
    let max = if name == "abi.json" {
        1 << 20
    } else {
        128 << 20
    };
    ensure!(
        meta.is_file() && meta.nlink() == 1 && (1..=max).contains(&meta.len()),
        "Expected a bounded regular platform file"
    );
    let mut data = vec![0; meta.len() as usize];
    f.read_exact(&mut data)?;
    ensure!(
        f.metadata()?.len() == meta.len(),
        "Platform file changed during read"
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
    for entry in Dir::read_from(&dir)? {
        let entry = entry?;
        let name = entry.file_name().to_str()?;
        ensure!(
            matches!(name, "." | "..") || FILES.contains(&name),
            "Unexpected file in platform package"
        );
    }
    FILES
        .iter()
        .map(|&name| Ok((name.into(), file(&dir, name)?)))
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
        FILES[1..]
            .iter()
            .map(|&name| (name, self.files[name].as_slice()))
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
