//! Profile selection runs before installing the SDK. Only the lock can
//! select a toolchain. The shared Wasm reader validates the full project
//! and cross-checks it against that selection inside the pinned SDK.
use crate::Tree;
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Default)]
pub struct Profile {
    pub debug: bool,
}

impl Profile {
    pub fn choose(requested: Option<&str>, bundle: Option<&Tree>) -> Result<Self> {
        // A source project cannot change compiler flags. A release may
        // request the fixed debug preset only if its marker also reproduces.
        let marker = bundle
            .and_then(|tree| tree.get("build-profile.json"))
            .map(|v| serde_json::from_slice::<Value>(v))
            .transpose()?;
        let name = if bundle.is_some() {
            let name = match &marker {
                Some(m) => m["name"].as_str().context("Bad profile marker")?,
                None => "release",
            };
            ensure!(
                requested.is_none_or(|r| r == name),
                "Release does not match requested profile"
            );
            name
        } else {
            requested.unwrap_or("release")
        };
        ensure!(
            matches!(name, "release" | "debug"),
            "Choose --profile release or debug"
        );
        Ok(Self {
            debug: name == "debug",
        })
    }
    pub fn marker(&self) -> Option<Value> {
        self.debug
            .then(|| json!({"format":1,"name":"debug","optLevel":"0"}))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Lock {
    format: u32,
    profile: String,
    sdk: String,
    handle: String,
    // Hints in a project or a chain lock are never host download instructions.
    #[serde(default)]
    locations: Vec<String>,
}

pub(crate) fn check_lock(bytes: &[u8]) -> Result<&'static str> {
    ensure!(bytes.len() <= 4096, "Oversized pside.lock");
    let lock: Lock = serde_json::from_slice(bytes).context("Invalid pside.lock")?;
    ensure!(
        lock.locations.iter().all(|hint| !hint.is_empty()),
        "Invalid locations in pside.lock"
    );
    let kind = ["web", "rust", "cpp", "cargo", "units", "self"]
        .into_iter()
        .find(|k| lock.profile.strip_prefix("pside-") == Some(k))
        .with_context(|| {
            format!(
                "Unsupported SDK profile {} in pside.lock. Install a matching psidk release.",
                lock.profile
            )
        })?;
    let pins: Value = serde_json::from_str(include_str!("../../inputs.json"))?;
    ensure!(
        lock.format == 2,
        "Unsupported pside.lock format. Run psidk lock on a converted project."
    );
    ensure!(
        pins["profiles"][kind] == lock.sdk && pins["handles"][kind] == lock.handle,
        "SDK differs from pside.lock for {}. Project requires {}. Install a matching psidk release.",
        lock.profile,
        lock.handle,
    );
    Ok(kind)
}

pub(crate) const MISSING: &str =
    "Missing app.toml. Run the PsiSDK converter (tools/convert.py) on a separate checkout.";

pub(crate) fn preflight(src: &Tree) -> Result<Option<&'static str>> {
    let profile = src
        .get("pside.lock")
        .map(|bytes| check_lock(bytes))
        .transpose()?;
    ensure!(src.contains_key("app.toml"), "{MISSING}");
    for name in [
        "pside.json",
        "build-profiles.json",
        "psibase.json",
        "release/psibase.json",
    ] {
        ensure!(
            !src.contains_key(name),
            "Remove retired project input {name}. Use tools/convert.py."
        );
    }
    Ok(profile)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reject_wrong_lock_before_bad_layout_or_manifest() -> Result<()> {
        let pins: Value = serde_json::from_str(include_str!("../../inputs.json"))?;
        let mut lock = json!({"format":2,"profile":"pside-units","handle":"unavailable","sdk":pins["profiles"]["units"]});
        let mut files = Tree::from([("pside.lock".to_owned(), serde_json::to_vec(&lock)?)]);
        let error = preflight(&files).unwrap_err().to_string();
        assert!(error.contains("pside.lock") && error.contains("pside-units"));
        lock["handle"] = pins["handles"]["units"].clone();
        files.insert("pside.lock".to_owned(), serde_json::to_vec(&lock)?);
        assert!(
            preflight(&files)
                .unwrap_err()
                .to_string()
                .contains("convert.py")
        );
        lock["locations"] = json!([""]);
        assert!(check_lock(&serde_json::to_vec(&lock)?).is_err());
        lock["locations"] = json!(["https://example.org/resource"]);
        assert_eq!(check_lock(&serde_json::to_vec(&lock)?)?, "units");
        files.insert("app.toml".to_owned(), b"account='demo'".to_vec());
        assert_eq!(preflight(&files)?, Some("units"));
        files.insert(
            "pside.json".to_owned(),
            br#"{"format":"units-v1"}"#.to_vec(),
        );
        assert!(preflight(&files).is_err());
        Ok(())
    }

    #[test]
    fn profile_is_command_only_and_marker_is_checked() -> Result<()> {
        let p = Profile::choose(Some("debug"), None)?;
        assert!(p.debug);
        let bundle = Tree::from([(
            "build-profile.json".into(),
            serde_json::to_vec(&p.marker())?,
        )]);
        assert!(Profile::choose(Some("release"), Some(&bundle)).is_err());
        assert!(Profile::choose(None, None)?.marker().is_none());
        assert!(Profile::choose(Some("-Cfoo"), None).is_err());
        assert_eq!(Profile::choose(None, Some(&bundle))?.marker(), p.marker());
        Ok(())
    }
}
