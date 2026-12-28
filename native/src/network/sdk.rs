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

// Units is a separate profile published by the network SDK. Its presence is
// neither required nor probed for ordinary projects or `doctor`.
const STANDARD: [(&str, &str); 4] = [
    ("web", "/sdk/web.lock"),
    ("rust", "/sdk/rust.lock"),
    ("cpp", "/sdk/cpp.lock"),
    ("cargo", "/sdk/cargo.lock"),
];
const SELF_HOSTED: [(&str, &str); 1] = [("self", "/sdk/self.lock")];
const UNITS: [(&str, &str); 1] = [("units", "/network/sdk/units.lock")];
const LIMIT: usize = 4096;

pub(super) fn lock_path(path: &str) -> bool {
    STANDARD
        .iter()
        .chain(&SELF_HOSTED)
        .chain(&UNITS)
        .any(|&(_, p)| path == p)
}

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
    /// The lock set checked for this network. A local tree can change
    /// between preflight and the build's snapshot read.
    pub(crate) profile: Option<&'static str>,
    pub(crate) release: Option<(crate::files::Tree, String)>,
}

fn check_profiles(
    profile: Option<&str>,
    fetch: impl Fn(&str) -> Result<Vec<u8>> + Sync,
) -> Result<()> {
    let check = |(name, path)| {
        let bytes = fetch(path)?;
        check_lock(name, &bytes).with_context(|| format!("Checking @pside{path}"))
    };
    if let Some(profile) = profile {
        let target = STANDARD
            .into_iter()
            .chain(SELF_HOSTED)
            .chain(UNITS)
            .find(|(name, _)| *name == profile)
            .context("No network SDK path for selected profile")?;
        return check(target);
    }
    thread::scope(|scope| {
        let checks = STANDARD.map(|item| scope.spawn(move || check(item)));
        for check in checks {
            check
                .join()
                .map_err(|_| anyhow::anyhow!("SDK discovery failed"))??;
        }
        Ok(())
    })
}

fn release_profile(files: &crate::files::Tree) -> Result<&'static str> {
    // Generated outputs and the listing cannot select the SDK. Inspect only
    // the two source files used by preflight, without copying the payload.
    let source = ["pside.lock", "pside.json"]
        .into_iter()
        .filter_map(|name| {
            let bytes = files.get(&format!("source/{name}"))?;
            Some((name.to_owned(), bytes.clone()))
        })
        .collect();
    crate::profile::preflight(&source)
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
    let local = if account.is_none() && matches!(cmd, "build" | "verify") {
        let headers = crate::files::descriptors(
            opts.arg.as_deref().context("Missing project")?,
            cmd == "verify",
        )?;
        Some(crate::profile::preflight(&headers)?)
    } else {
        None
    };
    let explicit = ["--network", "--ca", "--proxy", "--use-login"]
        .iter()
        .any(|k| opts.get(k).is_some());
    if account.is_none() && !explicit {
        if local == Some("units") {
            // The source lock was matched to this release. No chain is
            // needed to acquire the local compiler inputs.
            return Ok((resolve(true)?, None));
        }
        // A local build never depends on the health of a previously used network.
        if !matches!(cmd, "new" | "build" | "verify" | "doctor") || installed()? {
            return Ok((resolve(false)?, None));
        }
    }
    super::session::read(opts, |public, id| {
        let fetch = |path: &str| read(public, "pside", path);
        let (ide, release, profile) = if let Some(name) = account {
            // The pinned App Store reader needs the local SDK. The actual
            // source snapshot determines which chain locks must match.
            let ide = resolve(true)?;
            let release = super::read_release(&ide, name, public)?;
            let profile = Some(release_profile(&release.0)?);
            check_profiles(profile, fetch)?;
            ensure!(
                identify(public)? == id,
                "Network changed during App Store download"
            );
            (ide, Some(release), profile)
        } else {
            check_profiles(local, fetch)?;
            (resolve(true)?, None, local)
        };
        eprintln!(
            "Matched PsiDE SDK on {} (chain {id})",
            public.origin.origin().ascii_serialization()
        );
        Ok((
            ide,
            Some(Network {
                id: id.to_owned(),
                profile,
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

pub(crate) fn sdk_digest() -> String {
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

    fn lock(name: &str) -> serde_json::Value {
        let pins: serde_json::Value =
            serde_json::from_str(include_str!("../../../inputs.json")).unwrap();
        serde_json::json!({
            "format":1, "profile":format!("pside-{name}"),
            "algorithm":"sha256-file-list-v1","sdk":pins["profiles"][name]
        })
    }

    #[test]
    fn check_only_the_selected_chain_locks() -> Result<()> {
        for (profile, expected) in [
            (None, STANDARD.as_slice()),
            (Some("units"), UNITS.as_slice()),
            (Some("self"), SELF_HOSTED.as_slice()),
            (Some("cargo"), &STANDARD[3..4]),
        ] {
            let pending = std::sync::Mutex::new(expected.to_vec());
            check_profiles(profile, |path| {
                assert!(lock_path(path));
                let mut paths = pending.lock().unwrap();
                let i = paths
                    .iter()
                    .position(|&(_, p)| p == path)
                    .context("Unexpected or repeated profile request")?;
                Ok(serde_json::to_vec(&lock(paths.swap_remove(i).0))?)
            })?;
            assert!(pending.into_inner().unwrap().is_empty());
        }
        assert_eq!(UNITS[0].1, "/network/sdk/units.lock");
        assert!(!lock_path("/sdk/units.lock"));
        assert!(!lock_path("/network/sdk/web.lock"));
        assert!(check_profiles(Some("units"), |_| Ok(serde_json::to_vec(&lock("rust"))?)).is_err());
        Ok(())
    }

    #[test]
    fn select_units_from_source_only() -> Result<()> {
        let lock = serde_json::to_vec(&lock("units"))?;
        let manifest = br#"{"format":"units-v1","units":[]}"#.to_vec();
        let mut tree = crate::files::Tree::from([
            ("pside.lock".into(), lock.clone()),
            ("pside.json".into(), manifest.clone()),
        ]);
        assert_eq!(release_profile(&tree)?, "web");
        tree.insert("source/pside.lock".into(), lock);
        tree.insert("source/pside.json".into(), manifest);
        assert_eq!(release_profile(&tree)?, "units");
        tree.insert("source/pside.lock".into(), b"{}".to_vec());
        assert!(release_profile(&tree).is_err());
        Ok(())
    }

    #[test]
    fn reject_wrong_profile_algorithm_and_pin() -> Result<()> {
        for (name, _) in STANDARD.into_iter().chain(SELF_HOSTED).chain(UNITS) {
            let mut lock = lock(name);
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
