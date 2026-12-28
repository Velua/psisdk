//! Chain discovery is a selector over this binary's reviewed inputs.
//! No network response supplies a URL, program, path or trust anchor.
use super::{Public, account_name};
use crate::{Options, cache_root, install};
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    thread,
};

const PROFILES: [&str; 5] = ["web", "rust", "cpp", "cargo", "self"];
const LIMIT: usize = 4096;

#[derive(Deserialize)]
struct Lock {
    format: u32,
    profile: String,
    algorithm: String,
    sdk: String,
}

fn check_lock(name: &str, raw: &[u8]) -> Result<()> {
    let lock: Lock = serde_json::from_slice(raw)?;
    let supported: serde_json::Value = serde_json::from_str(include_str!("../../../inputs.json"))?;
    ensure!(
        lock.format == 1
            && lock.profile == format!("pside-{name}")
            && lock.algorithm == "sha256-file-list-v1",
        "Invalid PsiDE {name} SDK lock"
    );
    ensure!(
        supported["profiles"][name].as_str() == Some(&lock.sdk),
        "Unsupported {name} SDK on this network. Install a matching psidk release"
    );
    Ok(())
}

fn chain_id(raw: &[u8]) -> Result<String> {
    let id: String = serde_json::from_slice(raw)?;
    ensure!(
        id.len() == 64 && id.bytes().all(|c| c.is_ascii_hexdigit()),
        "Invalid chain ID"
    );
    Ok(id.to_ascii_lowercase())
}

fn read(public: &Public, app: &str, path: &str) -> Result<Vec<u8>> {
    let (code, bytes) = public.request(app, path, None, vec![], LIMIT)?;
    super::check_login(app, code)?;
    ensure!(code == 200, "Reading @{app}{path} returned HTTP {code}");
    Ok(bytes)
}

pub(super) fn identify(public: &Public) -> Result<String> {
    chain_id(&read(public, "transact", "/common/chainid")?)
}

// Return only the selected inputs and their provenance to the build.
pub(crate) struct Network {
    pub(crate) id: String,
    pub(crate) release: Option<(crate::files::Tree, String)>,
}

fn check_profiles(public: &Public) -> Result<()> {
    thread::scope(|scope| {
        let checks = PROFILES.map(|name| {
            scope.spawn(move || {
                let bytes = read(public, "pside", &format!("/sdk/{name}.lock"))?;
                check_lock(name, &bytes).with_context(|| format!("Checking @pside/sdk/{name}.lock"))
            })
        });
        for check in checks {
            check
                .join()
                .map_err(|_| anyhow::anyhow!("SDK discovery failed"))??;
        }
        Ok(())
    })
}

pub(crate) fn prepare(cmd: &str, opts: &Options) -> Result<(PathBuf, Option<Network>)> {
    let account = if cmd == "verify" {
        opts.arg
            .as_ref()
            .and_then(|p| p.to_str())
            .and_then(|s| s.strip_prefix('@'))
    } else {
        None
    };
    if let Some(name) = account {
        ensure!(account_name(name), "Invalid account name");
    }
    let explicit = ["--network", "--ca", "--proxy", "--use-login"]
        .iter()
        .any(|k| opts.get(k).is_some());
    if account.is_none() && !explicit {
        // A local build never depends on the health of a previously used network.
        if !matches!(cmd, "new" | "build" | "verify" | "doctor") || installed()? {
            return Ok((resolve(false)?, None));
        }
    }
    super::session::read(opts, |public, id| {
        check_profiles(public)?;
        eprintln!(
            "Matched PsiDE SDK on {} (chain {id})",
            public.origin.origin().ascii_serialization()
        );
        let ide = resolve(true)?;
        let release = account
            .map(|name| super::read_release(&ide, name, public))
            .transpose()?;
        if release.is_some() {
            ensure!(
                identify(public)? == id,
                "Network changed during App Store download"
            );
        }
        Ok((
            ide,
            Some(Network {
                id: id.to_owned(),
                release,
            }),
        ))
    })
}

fn installed() -> Result<bool> {
    Ok(env::var_os("PSIDK_HOME").is_some()
        || env::current_exe()?.with_file_name("ide").try_exists()?
        || cache_root()?
            .join("psisdk")
            .join(sdk_digest())
            .try_exists()?)
}

fn sdk_digest() -> String {
    let digest = Sha256::new()
        .chain_update(include_bytes!("../../../release.json"))
        .chain_update(include_bytes!("../../ide-hashes.json"))
        .finalize();
    format!("{digest:x}")
}

fn private_dir(path: &Path) -> Result<()> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path)?;
    let m = fs::symlink_metadata(path)?;
    ensure!(
        m.is_dir() && m.uid() == rustix::process::geteuid().as_raw() && m.mode() & 0o022 == 0,
        "Expected an owned, non-writable-by-others cache directory: {}",
        path.display()
    );
    Ok(())
}

fn managed(parent: &Path, download: bool) -> Result<PathBuf> {
    ensure!(parent.is_absolute(), "Expected an absolute cache directory");
    let kits = parent.join("psisdk");
    let dest = kits.join(sdk_digest());
    let ide = dest.join("ide");
    ensure!(
        download || dest.try_exists()?,
        "Select a chain with psidk doctor, or run psidk install --dest DIR"
    );
    private_dir(parent)?;
    private_dir(&kits)?;
    if !dest.try_exists()? {
        // Serialize first installs. A failed install leaves only a free lock,
        // never a directory that could be mistaken for a completed SDK.
        let lock = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(kits.join("install.lock"))?;
        ensure!(lock.metadata()?.is_file(), "Invalid SDK cache lock");
        lock.lock()?;
        if !dest.try_exists()? {
            eprintln!("Downloading pinned SDK packs from GitHub");
            install::cache(&dest)?;
            return Ok(ide);
        }
    }
    private_dir(&dest)?;
    install::verify_sdk(&ide)
        .with_context(|| format!("Cached SDK failed validation at {}", dest.display()))?;
    Ok(ide)
}

pub(crate) fn resolve(download: bool) -> Result<PathBuf> {
    let adjacent = env::current_exe()?.with_file_name("ide");
    if let Some(root) = env::var_os("PSIDK_HOME") {
        let ide = PathBuf::from(root).join("ide");
        install::verify_sdk(&ide).context("Checking PSIDK_HOME")?;
        return Ok(ide);
    }
    if adjacent.try_exists()? {
        install::verify_sdk(&adjacent)?;
        return Ok(adjacent);
    }
    managed(&cache_root()?, download)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reject_wrong_profile_algorithm_and_pin() -> Result<()> {
        let pins: serde_json::Value = serde_json::from_str(include_str!("../../../inputs.json"))?;
        for name in PROFILES {
            let mut lock = serde_json::json!({"format":1, "profile":format!("pside-{name}"),"algorithm":"sha256-file-list-v1","sdk":pins["profiles"][name]});
            check_lock(name, &serde_json::to_vec(&lock)?)?;
            assert!(check_lock("unknown", &serde_json::to_vec(&lock)?).is_err());
            for field in ["sdk", "format", "profile", "algorithm"] {
                let prev = lock[field].take();
                lock[field] = serde_json::json!("other");
                assert!(check_lock(name, &serde_json::to_vec(&lock)?).is_err());
                lock[field] = prev;
            }
        }
        Ok(())
    }
    #[test]
    fn options_preserve_the_origin_and_refuse_ambiguous_credentials() -> Result<()> {
        fn parse(flags: &[&str]) -> Result<Options> {
            Options::parse("verify", flags.iter().map(|s| s.to_string()))
        }
        assert!(
            parse(&[
                "@tickets",
                "-a",
                "https://first.example",
                "--network",
                "https://other.example"
            ])
            .is_err()
        );
        for flag in ["-a", "--network", "--api"] {
            let opts = parse(&["@tickets", flag, "https://network.example"])?;
            assert_eq!(opts.get("--network"), Some("https://network.example"));
        }
        assert!(prepare("verify", &parse(&["@tickets", "--use-login"])?).is_err());
        assert!(prepare("verify", &parse(&["@../invalid"])?).is_err());
        Ok(())
    }

    #[test]
    fn validate_chain_id() {
        let id = "AB".repeat(32);
        assert_eq!(
            chain_id(format!("\"{id}\"").as_bytes()).unwrap(),
            id.to_ascii_lowercase()
        );
        assert!(chain_id(br#""ab""#).is_err());
        assert!(chain_id(format!("\"{}\"", "zz".repeat(32)).as_bytes()).is_err());
    }
    #[test]
    fn offline_miss_or_link_never_installs() -> Result<()> {
        let root = tempfile::tempdir()?;
        assert!(managed(root.path(), false).is_err());
        assert!(!root.path().join("psisdk").exists());
        std::os::unix::fs::symlink(root.path(), root.path().join("psisdk"))?;
        assert!(managed(root.path(), true).is_err());
        Ok(())
    }
}
