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

// Copy even offline packs into private staging so the bytes being decompressed
// are exactly the bytes we verified, independent of subsequent mirror changes.
fn checked_archive(src: impl Read, pack: &Pack, scratch: &Path) -> Result<File> {
    let mut file = tempfile::tempfile_in(scratch)?;
    let len = io::copy(&mut src.take(pack.bytes + 1), &mut file)?;
    ensure!(len == pack.bytes, "incorrect archive length");
    file.rewind()?;
    ensure!(hash(&file)? == pack.sha256, "archive SHA-256 mismatch");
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
        if name == "psidk" {
            // RC1's shell launcher is replaced by this executable.
            continue;
        }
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

fn provision(dest: &Path, offline: Option<&Path>, profile: &str, executable: bool) -> Result<()> {
    let packs: &[&str] = match profile {
        "all" => &["common", "cpp", "rust"],
        "cpp" => &["common", "cpp"],
        "rust" => &["common", "rust"],
        _ => bail!("expected SDK profile all, cpp or rust"),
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
        eprintln!("Checking {} ({} bytes)", pack.name, pack.bytes);
        let file = if let Some(dir) = offline {
            let path = dir.join(&pack.name);
            let file = File::from(
                openat(CWD, &path, READ, Mode::empty())
                    .with_context(|| format!("opening {}", path.display()))?,
            );
            ensure!(
                file.metadata()?.is_file(),
                "expected a regular archive file"
            );
            checked_archive(file, pack, scratch.path())
        } else {
            let url = format!(
                "https://github.com/{}/releases/download/{}/{}",
                release.repository, release.tag, pack.name
            );
            let response = http.as_ref().unwrap().get(url).send()?.error_for_status()?;
            checked_archive(response, pack, scratch.path())
        }
        .with_context(|| format!("verifying {}", pack.name))?;
        extract(XzReader::new(BufReader::new(file), false), pack, &root)
            .with_context(|| format!("extracting {}", pack.name))?;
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
    if path.starts_with("bin/") {
        "linux-x86_64"
    } else if path.starts_with("sdk/cpp/") && !matches!(path, "sdk/cpp/fs.mjs" | "sdk/cpp/wasi.mjs")
    {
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
        let mut pending: Index = serde_json::from_str(include_str!("../ide-hashes.json"))?;
        // Accept the legacy Linux pack only as a complete, verified pair.
        #[derive(Deserialize)]
        struct Inputs<'a> {
            #[serde(borrow)]
            native: BTreeMap<&'a str, &'a str>,
        }
        let inputs: Inputs = serde_json::from_str(include_str!("../../inputs.json"))?;
        pending.insert("bin/clpsi", inputs.native["clpsi"]);
        pending.insert("bin/vault.wasm", inputs.native["vault.wasm"]);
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
    // Older RC1 installations lack a profile marker. Their exact contents
    // must still constitute complete packs with all shared inputs.
    match openat(&dir, "../.psidk-profile", READ, Mode::empty()) {
        Ok(fd) => {
            let file = File::from(fd);
            let mut profile = String::new();
            let meta = file.metadata()?;
            ensure!(
                meta.is_file() && meta.nlink() == 1,
                "invalid SDK profile marker"
            );
            file.take(5).read_to_string(&mut profile)?;
            ensure!(actual == profile, "SDK profile mismatch (found {actual})");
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
    fn archive_length_and_digest_must_both_match() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let pack = Pack {
            name: "sample".into(),
            files: 1,
            expanded: 2,
            bytes: 2,
            sha256: hash(&b"ok"[..])?,
        };
        checked_archive(&b"ok"[..], &pack, tmp.path())?;
        for bytes in ["o", "ok!", "no"] {
            assert!(checked_archive(bytes.as_bytes(), &pack, tmp.path()).is_err());
        }
        Ok(())
    }

    #[test]
    fn pinned_inventory_matches_language_packs() -> Result<()> {
        let files = Inventory::pinned()?.pending;
        let release = release()?;
        for pack in ["cpp", "rust", "linux-x86_64"] {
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
