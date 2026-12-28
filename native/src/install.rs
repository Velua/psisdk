//! The executable pins both the downloadable archives and the extracted SDK.
//! A network, local mirror or installed tree cannot supply its own checksums.

use anyhow::{Context, Result, bail, ensure};
use lzma_rust2::XzReader;
use reqwest::{Url, blocking::Client, redirect::Policy};
use rustix::fs::{CWD, Dir, Mode, OFlags, RenameFlags, openat, renameat_with};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    io::{self, BufReader, Read, Seek},
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::Path,
    time::Duration,
};
use std::{
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::PathBuf,
    sync::OnceLock,
};

#[derive(Deserialize)]
struct Release {
    repository: String,
    tag: String,
    packs: BTreeMap<String, Pack>,
}

#[derive(Deserialize)]
struct Pack {
    name: String,
    bytes: u64,
    expanded: u64,
    files: u64,
    sha256: String,
    handle: String,
    #[serde(default)]
    locations: Vec<String>,
}

pub(crate) fn pack_tag() -> Result<String> {
    Ok(release()?.tag)
}
fn release() -> Result<Release> {
    Ok(serde_json::from_str(include_str!("../../release.json"))?)
}

fn allowed(url: &Url) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && matches!(
            url.host_str(),
            Some(
                "github.com"
                    | "release-assets.githubusercontent.com"
                    | "objects.githubusercontent.com"
            )
        )
}

fn client() -> Result<Client> {
    Ok(Client::builder()
        .https_only(true)
        .user_agent(concat!("psidk/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(30))
        .timeout(Duration::from_secs(1800))
        .redirect(Policy::custom(|request| {
            if request.previous().len() < 5 && allowed(request.url()) {
                request.follow()
            } else {
                request.error("unexpected SDK release redirect")
            }
        }))
        .build()?)
}

fn hash(reader: impl Read) -> Result<String> {
    let mut digest = Sha256::new();
    io::copy(
        &mut BufReader::with_capacity(256 * 1024, reader),
        &mut digest,
    )?;
    Ok(format!("{:x}", digest.finalize()))
}

// The same pinned Files guest is available before any SDK assets are installed.
// Stream directly into its chunk buffer, never materialize the pack in memory.
fn files_handle(mut input: impl Read) -> Result<String> {
    use crate::host::runtime;
    use wasmtime::{Engine, Instance, Module, Store};
    let engine = Engine::default();
    let module =
        Module::new(&engine, include_bytes!("../../ide/files-handle.wasm")).map_err(runtime)?;
    let mut store = Store::new(&engine, ());
    let instance = Instance::new(&mut store, &module, &[]).map_err(runtime)?;
    let memory = instance
        .get_memory(&mut store, "memory")
        .context("Files memory")?;
    let start = instance
        .get_typed_func::<(), u32>(&mut store, "buffer")
        .map_err(runtime)?
        .call(&mut store, ())
        .map_err(runtime)? as usize;
    let cap = instance
        .get_typed_func::<(), u32>(&mut store, "chunk_size")
        .map_err(runtime)?
        .call(&mut store, ())
        .map_err(runtime)? as usize;
    let push = instance
        .get_typed_func::<(), ()>(&mut store, "push_chunk")
        .map_err(runtime)?;
    let mut n = 0;
    loop {
        let buf = &mut memory.data_mut(&mut store)[start + n..start + cap];
        match input.read(buf) {
            Ok(0) => break,
            Ok(read) => n += read,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e.into()),
        }
        if n == cap {
            push.call(&mut store, ()).map_err(runtime)?;
            n = 0;
        }
    }
    let ptr = instance
        .get_typed_func::<u32, u32>(&mut store, "finish")
        .map_err(runtime)?
        .call(&mut store, n as u32)
        .map_err(runtime)? as usize;
    let len = instance
        .get_typed_func::<(), u32>(&mut store, "result_len")
        .map_err(runtime)?
        .call(&mut store, ())
        .map_err(runtime)? as usize;
    Ok(std::str::from_utf8(&memory.data(&store)[ptr..ptr + len])?.to_owned())
}

// Copy even offline packs into private staging so the bytes being decompressed
// are exactly the bytes we verified, independent of subsequent mirror changes.
fn checked_archive(src: impl Read, pack: &Pack, scratch: &Path) -> Result<File> {
    let mut file = tempfile::tempfile_in(scratch)?;
    let len = io::copy(&mut src.take(pack.bytes + 1), &mut file)?;
    ensure!(len == pack.bytes, "incorrect archive length");
    file.rewind()?;
    ensure!(hash(&file)? == pack.sha256, "archive SHA-256 mismatch");
    file.rewind()?;
    ensure!(
        files_handle(&file)? == pack.handle,
        "archive Files handle mismatch"
    );
    file.rewind()?;
    Ok(file)
}

fn valid_path(path: &str) -> bool {
    path.len() <= 1024
        && !path.contains(['\\', ':'])
        && !path.chars().any(char::is_control)
        && !path.split('/').any(|part| matches!(part, "" | "." | ".."))
}

fn extract(reader: impl Read, pack: &Pack, root: &Path) -> Result<()> {
    let mut archive = tar::Archive::new(reader);
    let (mut count, mut total) = (0, 0);
    for item in archive.entries()? {
        let mut item = item?;
        let raw = item.path_bytes();
        let name = std::str::from_utf8(&raw)?;
        ensure!(
            item.header().entry_type().is_file() && valid_path(name),
            "unsafe SDK entry {name:?}"
        );
        let size = item.size();
        ensure!(
            count < pack.files && size <= pack.expanded - total,
            "SDK expansion exceeds manifest"
        );
        count += 1;
        total += size;
        ensure!(name != "psidk", "Unexpected executable in data pack");
        let path = root.join(name);
        fs::create_dir_all(path.parent().unwrap())?;
        let mut out = File::create_new(path)?;
        ensure!(
            io::copy(&mut item, &mut out)? == size,
            "incomplete SDK file"
        );
        let mode = if item.header().mode()? & 0o111 != 0 {
            0o755
        } else {
            0o644
        };
        out.set_permissions(fs::Permissions::from_mode(mode))?;
    }
    ensure!(
        count == pack.files && total == pack.expanded,
        "incomplete SDK archive"
    );
    Ok(())
}

const READ: OFlags = OFlags::RDONLY
    .union(OFlags::CLOEXEC)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::NONBLOCK);

pub fn install(dest: &Path, offline: Option<&Path>, profile: &str) -> Result<()> {
    provision(dest, offline, profile, true)
}

pub(crate) fn cache(dest: &Path) -> Result<()> {
    provision(dest, None, "all", false)
}

fn fetch(
    pack: &Pack,
    release: &Release,
    offline: Option<&Path>,
    http: Option<&Client>,
    scratch: &Path,
    root: &Path,
) -> Result<()> {
    eprintln!("Checking {} ({} bytes)", pack.name, pack.bytes);
    let file = if let Some(dir) = offline {
        ensure!(valid_path(&pack.handle), "Invalid Files handle");
        let cached = dir.join(&pack.handle);
        let path = if cached.try_exists()? {
            cached
        } else {
            dir.join(&pack.name)
        };
        let file = File::from(
            openat(CWD, &path, READ, Mode::empty())
                .with_context(|| format!("opening {}", path.display()))?,
        );
        ensure!(
            file.metadata()?.is_file(),
            "expected a regular archive file"
        );
        checked_archive(file, pack, scratch)
    } else {
        let url = format!(
            "https://github.com/{}/releases/download/{}/{}",
            release.repository, release.tag, pack.name
        );
        // Locations are hints from the embedded SDK inventory only. Never
        // turn a project's pside.lock into an outbound request.
        let client = http.context("No download client")?;
        let mut result = Err(anyhow::anyhow!("No permitted SDK download location"));
        for location in pack.locations.iter().chain(std::iter::once(&url)) {
            let Ok(source) = Url::parse(location) else {
                continue;
            };
            if !allowed(&source) {
                continue;
            }
            result = (|| {
                let response = client.get(source).send()?.error_for_status()?;
                checked_archive(response, pack, scratch)
            })();
            if result.is_ok() {
                break;
            }
        }
        result
    }
    .with_context(|| format!("verifying {}", pack.name))?;
    extract(XzReader::new(BufReader::new(file), false), pack, root)
        .with_context(|| format!("extracting {}", pack.name))?;
    Ok(())
}

#[derive(Deserialize)]
pub(crate) struct Units {
    pub(crate) files: BTreeMap<String, String>,
    aliases: BTreeMap<String, String>,
    archive: Pack,
}
pub(crate) fn units() -> &'static Units {
    static MANIFEST: OnceLock<Units> = OnceLock::new();
    MANIFEST.get_or_init(|| {
        serde_json::from_str(include_str!("../units.json")).expect("embedded units inventory")
    })
}

fn units_home(ide: &Path) -> Result<PathBuf> {
    let manual = ide.parent().context("Invalid SDK")?.join("profiles");
    if manual.join(&units().archive.sha256).try_exists()? {
        return Ok(manual);
    }
    Ok(crate::cache_root()?.join("psisdk-profiles"))
}

pub(crate) fn units_input(ide: &Path, key: &str) -> Result<PathBuf> {
    let u = units();
    if let Some(alias) = u.aliases.get(key) {
        return Ok(ide.join(alias));
    }
    Ok(units_home(ide)?
        .join(&u.archive.sha256)
        .join("ide/units")
        .join(key))
}

pub(crate) fn ensure_units(ide: &Path) -> Result<()> {
    let root = units_home(ide)?;
    if !root.join(&units().archive.sha256).try_exists()? {
        provision_units(&root, None)?;
    }
    Ok(())
}

// Publish the optional profile independently. No paths or download URLs
// come from the app. Every read is checked against the compiled inventory.
fn provision_units(parent: &Path, offline: Option<&Path>) -> Result<()> {
    let pack = &units().archive;
    ensure!(parent.is_absolute(), "Expected an absolute SDK cache root");
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(parent)?;
    let meta = parent.symlink_metadata()?;
    ensure!(
        meta.is_dir()
            && meta.uid() == rustix::process::geteuid().as_raw()
            && meta.mode() & 0o022 == 0,
        "Unsafe SDK cache directory"
    );
    let lock = fs::OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(parent.join("install.lock"))?;
    ensure!(lock.metadata()?.is_file(), "Invalid SDK install lock");
    lock.lock()?;
    let dest = parent.join(&pack.sha256);
    if dest.try_exists()? {
        return Ok(());
    }
    let temp = tempfile::tempdir_in(parent)?;
    let root = temp.path().join("profile");
    let http = if offline.is_none() {
        Some(client()?)
    } else {
        None
    };
    fetch(
        pack,
        &release()?,
        offline,
        http.as_ref(),
        temp.path(),
        &root,
    )?;
    for (key, digest) in &units().files {
        if let Some(alias) = units().aliases.get(key) {
            ensure!(
                crate::hashes().get(alias) == Some(digest),
                "Inconsistent profile alias {key}"
            );
        } else {
            ensure!(
                &hash(File::open(root.join("ide/units").join(key))?)? == digest,
                "Invalid profile file {key}"
            );
        }
    }
    renameat_with(CWD, &root, CWD, dest, RenameFlags::NOREPLACE)?;
    Ok(())
}

fn provision(dest: &Path, offline: Option<&Path>, profile: &str, executable: bool) -> Result<()> {
    let packs: &[&str] = match profile {
        "all" => &["common", "cpp", "rust"],
        "cpp" => &["common", "cpp"],
        "rust" | "units" => &["common", "rust"],
        _ => bail!("expected SDK profile all, cpp, rust or units"),
    };
    match fs::symlink_metadata(dest) {
        Ok(_) => bail!("destination already exists: {}", dest.display()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
        Err(err) => return Err(err.into()),
    }
    let parent = dest
        .parent()
        .context("expected SDK destination directory")?;
    fs::create_dir_all(parent)?;
    let scratch = tempfile::tempdir_in(parent)?;
    let root = scratch.path().join("sdk");
    fs::create_dir(&root)?;

    let release = release()?;
    let http = if offline.is_none() {
        Some(client()?)
    } else {
        None
    };
    for key in packs {
        let pack = release
            .packs
            .get(*key)
            .context("missing SDK pack in release")?;
        fetch(
            pack,
            &release,
            offline,
            http.as_ref(),
            scratch.path(),
            &root,
        )?;
    }
    if matches!(profile, "units" | "all") {
        provision_units(&root.canonicalize()?.join("profiles"), offline)?;
    }

    fs::write(root.join(".psidk-profile"), profile)?;
    verify_sdk(&root.join("ide"))?;
    if executable {
        fs::copy(std::env::current_exe()?, root.join("psidk"))?;
    }
    renameat_with(CWD, &root, CWD, dest, RenameFlags::NOREPLACE)
        .with_context(|| format!("publishing SDK to {}", dest.display()))?;
    Ok(())
}

// Keep the profile split identical to tools/pack.py. Some drivers belong to
// common even when the corresponding language compiler was not requested.
fn group(path: &str) -> &'static str {
    if path.starts_with("sdk/cpp/") && !matches!(path, "sdk/cpp/fs.mjs" | "sdk/cpp/wasi.mjs") {
        "cpp"
    } else if path.starts_with("sdk/rust/")
        || (path.starts_with("sdk/cargo/") && path != "sdk/cargo/psidk.json")
    {
        "rust"
    } else {
        "common"
    }
}

type Index = BTreeMap<&'static str, &'static str>;

struct Inventory {
    pending: Index,
    dirs: BTreeSet<&'static str>,
    present: BTreeSet<&'static str>,
    remaining: u64,
}

impl Inventory {
    fn pinned() -> Result<Self> {
        let pending: Index = serde_json::from_str(include_str!("../ide-hashes.json"))?;
        let dirs = pending
            .keys()
            .flat_map(|&key| key.match_indices('/').map(move |(i, _)| &key[..i]))
            .collect();
        Ok(Self {
            pending,
            dirs,
            present: BTreeSet::new(),
            remaining: release()?.packs.values().map(|p| p.expanded).sum(),
        })
    }

    // Enumerate actual names (including case) and open one component at a
    // time, relative to the inspected directory. Never follow links.
    fn inspect(&mut self, dir: &File, prefix: &str) -> Result<()> {
        let before = self.pending.len();
        for entry in Dir::read_from(dir)? {
            let entry = entry?;
            let name = entry.file_name().to_str()?;
            if matches!(name, "." | "..") {
                continue;
            }
            let path = format!("{prefix}{name}");
            if self.dirs.contains(path.as_str()) {
                let child = File::from(openat(dir, name, READ | OFlags::DIRECTORY, Mode::empty())?);
                self.inspect(&child, &format!("{path}/"))?;
                continue;
            }
            let expected = self
                .pending
                .remove(path.as_str())
                .with_context(|| format!("unexpected SDK file {path}"))?;
            let file = File::from(
                openat(dir, name, READ, Mode::empty())
                    .with_context(|| format!("opening SDK file {path}"))?,
            );
            let meta = file.metadata()?;
            ensure!(
                meta.is_file() && meta.nlink() == 1 && meta.len() <= self.remaining,
                "invalid SDK file {path}"
            );
            self.remaining -= meta.len();
            ensure!(
                hash(file.take(meta.len() + 1))? == expected,
                "SDK SHA-256 mismatch for {path}"
            );
            self.present.insert(group(&path));
        }
        ensure!(self.pending.len() != before, "empty SDK directory {prefix}");
        Ok(())
    }
}

pub fn verify_sdk(ide: &Path) -> Result<()> {
    let ide = ide.components().as_path();
    let dir = File::from(
        openat(CWD, ide, READ | OFlags::DIRECTORY, Mode::empty())
            .with_context(|| format!("opening SDK {}", ide.display()))?,
    );
    let mut inventory = Inventory::pinned()?;
    inventory.inspect(&dir, "")?;
    let actual = match (
        inventory.present.contains("cpp"),
        inventory.present.contains("rust"),
    ) {
        (true, true) => "all",
        (true, false) => "cpp",
        (false, true) => "rust",
        _ => bail!("SDK has no compiler profile"),
    };
    // Also validate an assembled SDK tree before the installer writes
    // its profile marker. Its contents must be a complete set of packs.
    match openat(&dir, "../.psidk-profile", READ, Mode::empty()) {
        Ok(fd) => {
            let file = File::from(fd);
            let mut profile = String::new();
            let meta = file.metadata()?;
            ensure!(
                meta.is_file() && meta.nlink() == 1,
                "invalid SDK profile marker"
            );
            file.take(6).read_to_string(&mut profile)?;
            let expected = if profile == "units" {
                "rust"
            } else {
                profile.as_str()
            };
            ensure!(actual == expected, "SDK profile mismatch (found {actual})");
            if matches!(profile.as_str(), "units" | "all") {
                let base = ide
                    .parent()
                    .context("Missing kit")?
                    .join("profiles")
                    .join(&units().archive.sha256)
                    .join("ide/units");
                for (name, expected) in &units().files {
                    if !units().aliases.contains_key(name) {
                        let file = File::from(
                            openat(CWD, base.join(name), READ, Mode::empty())
                                .with_context(|| format!("Missing installed units file {name}"))?,
                        );
                        ensure!(
                            file.metadata()?.is_file() && hash(file)? == *expected,
                            "Invalid installed units file {name}"
                        );
                    }
                }
            }
        }
        Err(rustix::io::Errno::NOENT) => {}
        Err(err) => return Err(err.into()),
    }
    for path in inventory.pending.keys() {
        let pack = group(path);
        ensure!(
            pack != "common" && !inventory.present.contains(pack),
            "missing SDK file {path}"
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_and_units_are_consistent() -> Result<()> {
        assert_eq!(pack_tag()?, concat!("v", env!("CARGO_PKG_VERSION")));
        let pins: serde_json::Value = serde_json::from_str(include_str!("../../inputs.json"))?;
        let extra: serde_json::Value = serde_json::from_str(include_str!("../units.json"))?;
        assert_eq!(pins["profiles"]["units"], extra["sdk"]);
        let u = units();
        for pack in release()?.packs.values().chain(std::iter::once(&u.archive)) {
            assert_eq!(pack.handle.len(), 59);
            assert!(pack.handle.starts_with("baf"));
            assert!(
                pack.locations
                    .iter()
                    .all(|u| Url::parse(u).is_ok_and(|url| allowed(&url)))
            );
        }
        assert_eq!(u.archive.files as usize + u.aliases.len(), u.files.len());
        for (key, alias) in &u.aliases {
            assert_eq!(u.files.get(key), crate::hashes().get(alias));
            assert_ne!(group(alias), "cpp");
        }
        Ok(())
    }

    #[test]
    fn release_hosts_and_paths_are_restricted() {
        assert!(allowed(
            &Url::parse("https://release-assets.githubusercontent.com/asset").unwrap()
        ));
        for url in [
            "http://github.com/",
            "https://github.com.other.test/",
            "https://github.com:8443/",
            "https://user@github.com/",
        ] {
            assert!(!allowed(&Url::parse(url).unwrap()));
        }
        assert!(valid_path("ide/sdk/rust/rustc.wasm"));
        for path in [
            "", "/bin", "./a", "..", "a/../b", "a//b", "x\\y", "c:foo", "a\nb",
        ] {
            assert!(!valid_path(path));
        }
    }

    #[test]
    fn files_guest_matches_ipfs_vectors() -> Result<()> {
        for (size, handle) in [
            (
                0u32,
                "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
            ),
            (
                1048576,
                "bafkreigkmbztslxhdw6ruljvnq6kuiz7r6bivyl7r6f2qvyo4nerxyjivm",
            ),
            (
                1048577,
                "bafybeicazqphgjf4g4qf4skxzdrp4q4ggibd5eun436hnrf7iftnvy4pde",
            ),
        ] {
            let data: Vec<_> = (0..size)
                .map(|i| (i.wrapping_mul(2654435761) >> 24) as u8)
                .collect();
            assert_eq!(files_handle(data.as_slice())?, handle);
        }
        Ok(())
    }

    #[test]
    fn archive_length_digest_and_handle_must_all_match() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let mut pack = Pack {
            name: "sample".into(),
            files: 1,
            expanded: 2,
            bytes: 2,
            sha256: hash(&b"ok"[..])?,
            handle: files_handle(&b"ok"[..])?,
            locations: vec![],
        };
        checked_archive(&b"ok"[..], &pack, tmp.path())?;
        pack.handle = files_handle(&b"no"[..])?;
        assert!(
            checked_archive(&b"ok"[..], &pack, tmp.path())
                .unwrap_err()
                .to_string()
                .contains("handle mismatch")
        );
        for bytes in ["o", "ok!", "no"] {
            assert!(checked_archive(bytes.as_bytes(), &pack, tmp.path()).is_err());
        }
        Ok(())
    }

    #[test]
    fn pinned_inventory_matches_language_packs() -> Result<()> {
        let files = Inventory::pinned()?.pending;
        let release = release()?;
        for pack in ["cpp", "rust"] {
            assert_eq!(
                files.keys().filter(|path| group(path) == pack).count() as u64,
                release.packs[pack].files
            );
        }
        assert_eq!(group("sdk/cargo/psidk.json"), "common");
        assert_eq!(group("sdk/cpp/fs.mjs"), "common");
        Ok(())
    }

    #[test]
    fn refuse_links_before_hashing() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let dir = tmp.path().join("ide");
        fs::create_dir(&dir)?;
        let original = tmp.path().join("original");
        fs::write(&original, "test")?;
        let link = dir.join("index.html");
        std::os::unix::fs::symlink(&original, &link)?;
        assert!(
            format!("{:#}", verify_sdk(&dir).unwrap_err()).contains("opening SDK file index.html")
        );
        fs::remove_file(&link)?;
        fs::hard_link(&original, &link)?;
        assert!(
            verify_sdk(&dir)
                .unwrap_err()
                .to_string()
                .contains("invalid SDK file index.html")
        );
        Ok(())
    }

    #[test]
    fn corrupt_offline_install_does_not_publish_or_overwrite() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let dest = tmp.path().join("new");
        let pack = &release()?.packs["common"];
        fs::write(tmp.path().join(&pack.name), "short")?;
        assert!(install(&dest, Some(tmp.path()), "cpp").is_err());
        assert_eq!(fs::read_dir(tmp.path())?.count(), 1);
        fs::create_dir(&dest)?;
        assert!(
            install(&dest, Some(tmp.path()), "cpp")
                .unwrap_err()
                .to_string()
                .contains("already exists")
        );
        Ok(())
    }
}
