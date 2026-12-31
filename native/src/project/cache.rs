//! Offline store for immutable Files exports. The CLI never asks the network
//! implicitly. The SDK's pinned materialize() checks the full UnixFS directory
//! CID, both on import and again when a build opens an entry. The disk index
//! is a lookup hint, never a trust decision.
use crate::{
    files::{self, Tree},
    vm::Vm,
};
use anyhow::{Context, Result, ensure};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs,
    io::{Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;

const MAX: usize = 64 << 20;
const INDEX: &str = "folders-v1.json";
type Entries = BTreeMap<String, String>;
type Index = BTreeMap<String, Entries>;
pub(super) type Plan = Vec<(String, String)>;

pub(crate) fn root() -> Result<PathBuf> {
    if let Some(dir) = env::var_os("PSIDK_DEPENDENCY_CACHE") {
        let dir = PathBuf::from(dir);
        ensure!(
            dir.is_absolute(),
            "Use an absolute PSIDK_DEPENDENCY_CACHE path"
        );
        return Ok(dir);
    }
    // Independent of the disposable compiler cache. Fresh builds and verify
    // still need the same immutable source inputs.
    if !cfg!(target_os = "macos")
        && let Some(dir) = env::var_os("XDG_CACHE_HOME").map(PathBuf::from)
        && dir.is_absolute()
    {
        return Ok(dir.join("psidk/providers-v1"));
    }
    let home = PathBuf::from(env::var_os("HOME").context("Set HOME or PSIDK_DEPENDENCY_CACHE")?);
    ensure!(home.is_absolute(), "Expected an absolute HOME");
    Ok(home.join(if cfg!(target_os = "macos") {
        "Library/Caches/psidk/providers-v1"
    } else {
        ".cache/psidk/providers-v1"
    }))
}

fn check_dir(dir: &Path, create: bool) -> Result<()> {
    if create {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)?;
    }
    if dir.try_exists()? || dir.is_symlink() {
        ensure!(
            dir.symlink_metadata()?.is_dir(),
            "Dependency cache directory must not be a link"
        );
    }
    Ok(())
}

fn read(path: &Path, limit: usize) -> Result<Vec<u8>> {
    let f = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .with_context(|| format!("Reading dependency cache {}", path.display()))?;
    let m = f.metadata()?;
    ensure!(
        m.is_file() && m.nlink() == 1 && m.len() <= limit as u64,
        "Invalid dependency cache file"
    );
    let mut bytes = Vec::with_capacity(m.len() as usize);
    f.take(limit as u64 + 1).read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 == m.len(),
        "Dependency cache changed during read"
    );
    Ok(bytes)
}

fn index(dir: &Path) -> Result<Index> {
    let path = dir.join(INDEX);
    if !path.try_exists()? && !path.is_symlink() {
        return Ok(Index::new());
    }
    serde_json::from_slice(&read(&path, MAX)?).context("Invalid dependency cache index")
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn object(dir: &Path, key: &str, limit: usize) -> Result<Vec<u8>> {
    ensure!(
        key.len() == 64 && key.bytes().all(|c| c.is_ascii_hexdigit()),
        "Invalid dependency cache digest"
    );
    let bytes = read(&dir.join(key), limit)?;
    ensure!(
        digest(&bytes) == key,
        "Corrupt cached dependency object {key}"
    );
    Ok(bytes)
}

fn publish(dir: &Path, name: &str, bytes: &[u8]) -> Result<()> {
    let mut tmp = NamedTempFile::new_in(dir)?;
    tmp.write_all(bytes)?;
    tmp.persist(dir.join(name))?;
    Ok(())
}

// Publish only AFTER successful whole-project verification. Blobs go first,
// then an atomic index replacement under a process lock. Readers see one
// complete snapshot; an interrupted import can leave only unreferenced data.
fn save(dir: &Path, plan: &Plan, mounted: &Tree) -> Result<()> {
    check_dir(dir, true)?;
    let objects = dir.join("objects");
    check_dir(&objects, true)?;
    let lock = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(dir.join("write.lock"))?;
    ensure!(
        lock.metadata()?.is_file() && lock.metadata()?.nlink() == 1,
        "Invalid dependency cache lock"
    );
    lock.lock()?;
    let mut idx = index(dir)?;
    let mut seen = BTreeSet::new();
    let mut blobs = BTreeSet::new();
    let mut changed = false;
    for (mount, cid) in plan {
        if !seen.insert(cid) {
            continue;
        }
        let prefix = format!("{mount}/");
        let mut entries = Entries::new();
        for (key, bytes) in mounted
            .range(prefix.clone()..)
            .take_while(|(k, _)| k.starts_with(&prefix))
        {
            let sha = digest(bytes);
            if blobs.insert(sha.clone()) && object(&objects, &sha, bytes.len()).is_err() {
                publish(&objects, &sha, bytes)?;
            }
            entries.insert(key[prefix.len()..].to_owned(), sha);
        }
        ensure!(!entries.is_empty(), "No verified input for {mount}");
        if idx.get(cid) != Some(&entries) {
            changed = true;
            idx.insert(cid.clone(), entries);
        }
    }
    if changed {
        let bytes = serde_json::to_vec(&idx)?;
        ensure!(bytes.len() <= MAX, "Dependency cache index too large");
        publish(dir, INDEX, &bytes)?;
    }
    Ok(())
}

pub(super) fn install(plan: &Plan, mounted: &Tree, ide: &Path, project: &Path) -> Result<()> {
    if !plan.is_empty() {
        let dir = root()?;
        let dest = crate::output_path(&dir)?;
        ensure!(
            !dest.starts_with(project.canonicalize()?) && !dest.starts_with(ide.canonicalize()?),
            "Choose a dependency cache outside the SDK and project"
        );
        save(&dir, plan, mounted)?;
    }
    Ok(())
}

// The supplied names are output of the SDK's packageEntries(), not entries
// found by recursively scanning packages. A downloaded lock grants no reads.
fn attach(dir: &Path, input: &mut Tree, plan: &Plan) -> Result<()> {
    check_dir(dir, false)?;
    let idx = index(dir)?;
    let objects = dir.join("objects");
    check_dir(&objects, false)?;
    let mut seen = BTreeSet::new();
    let mut remaining = MAX;
    for (_, cid) in plan {
        if !seen.insert(cid) {
            continue;
        }
        let Some(entries) = idx.get(cid) else {
            continue;
        };
        for (name, key) in entries {
            ensure!(input.len() < 32768, "Too many dependency files");
            let bytes=object(&objects,key,remaining)
                .with_context(||format!("Cannot restore {cid}. Run psidk deps fetch with --source to repopulate the cache"))?;
            remaining -= bytes.len();
            input.insert(format!("cached/{cid}/{name}"), bytes);
        }
    }
    Ok(())
}

pub(super) fn plan(vm: &mut Vm, input: &Tree, use_cache: bool, data: &mut Tree) -> Result<Plan> {
    let mut locks = Tree::new();
    for (name, bytes) in input {
        if name.ends_with("/dependencies.lock") || name.ends_with("/app.toml") {
            locks.insert(name.clone(), bytes.clone());
        }
    }
    if !locks.keys().any(|k| k.ends_with("/dependencies.lock")) {
        return Ok(Plan::new());
    }
    let (value, _) = vm.call("deps", json!({"action":"cachePlan"}), locks)?;
    let pins: Plan = serde_json::from_value(value)?;
    if use_cache && !pins.is_empty() {
        attach(&root()?, data, &pins)?;
    }
    Ok(pins)
}

pub(crate) fn hydrate(ide: &Path, project: Tree) -> Result<Tree> {
    resolve(ide, project, false)
}

pub(crate) fn resolve(ide: &Path, project: Tree, snapshot: bool) -> Result<Tree> {
    if !project
        .keys()
        .any(|p| p == "dependencies.lock" || p.ends_with("/dependencies.lock"))
    {
        return Ok(project);
    }
    let mut input: Tree = project
        .into_iter()
        .map(|(p, b)| (format!("project/{p}"), b))
        .collect();
    let mut cached = Tree::new();
    let mut vm = Vm::new(ide)?;
    let pins = plan(&mut vm, &input, true, &mut cached)?;
    if pins.is_empty() {
        return Ok(input
            .into_iter()
            .map(|(p, b)| (p[8..].to_owned(), b))
            .collect());
    }
    input.append(&mut cached);
    let (_, out) = vm.call(
        "deps",
        json!({"action":"fetch","out":true,"snapshot":snapshot}),
        input,
    )?;
    files::validate(&out, false)?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> (Plan, Tree) {
        let plan = vec![
            ("inputs/simulator".into(), "cid-a".into()),
            ("ui/examples/demo/inputs/simulator".into(), "cid-a".into()),
            ("providers/deps/api".into(), "cid-b".into()),
        ];
        let tree = Tree::from([
            ("inputs/simulator/node.wasm".into(), b"shared".to_vec()),
            (
                "ui/examples/demo/inputs/simulator/node.wasm".into(),
                b"shared".to_vec(),
            ),
            ("providers/deps/api/file".into(), b"shared".to_vec()),
            ("providers/deps/api/contract".into(), b"other".to_vec()),
            ("private".into(), b"ignore".to_vec()),
        ]);
        (plan, tree)
    }

    #[test]
    fn shared_blobs_across_folders_and_only_pinned_inputs() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path();
        let (plan, tree) = sample();
        save(root, &plan, &tree)?;
        let old = root.join(INDEX).metadata()?.ino();
        save(root, &plan, &tree)?;
        assert_eq!(old, root.join(INDEX).metadata()?.ino());
        assert_eq!(fs::read_dir(root.join("objects"))?.count(), 2);
        assert_eq!(index(root)?.len(), 2);
        let mut result = Tree::new();
        attach(root, &mut result, &plan[..2].to_vec())?;
        assert_eq!(
            result,
            Tree::from([("cached/cid-a/node.wasm".into(), b"shared".to_vec())])
        );
        Ok(())
    }

    #[test]
    fn absent_modified_and_linked_objects_require_verified_repair() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path();
        let (plan, tree) = sample();
        save(root, &plan, &tree)?;
        let obj = root.join("objects").join(digest(b"shared"));
        fs::write(&obj, b"edited")?;
        assert!(attach(root, &mut Tree::new(), &plan).is_err());
        fs::remove_file(&obj)?;
        assert!(attach(root, &mut Tree::new(), &plan).is_err());
        fs::write(root.join("input"), b"shared")?;
        std::os::unix::fs::symlink(root.join("input"), &obj)?;
        assert!(attach(root, &mut Tree::new(), &plan).is_err());
        save(root, &plan, &tree)?;
        assert!(!obj.is_symlink());
        attach(root, &mut Tree::new(), &plan)?;
        fs::write(root.join(INDEX), br#"{"cid-a":{"node.wasm":"../input"}}"#)?;
        assert!(attach(root, &mut Tree::new(), &plan).is_err());
        Ok(())
    }

    #[test]
    fn concurrent_imports_keep_both_folders() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path();
        let (plan, tree) = sample();
        std::thread::scope(|scope| {
            let a = scope.spawn(|| save(root, &plan[..1].to_vec(), &tree));
            let b = scope.spawn(|| save(root, &plan[2..].to_vec(), &tree));
            a.join().unwrap().unwrap();
            b.join().unwrap().unwrap();
        });
        assert_eq!(index(root)?.len(), 2);
        Ok(())
    }
}
