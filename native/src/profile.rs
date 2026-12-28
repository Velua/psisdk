//! The standalone toolchains expose the same DWARF options as PsiDE's
//! debugger. The SDK's locked Cargo and hosted service recipes are fixed.
use crate::Tree;
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields, default)]
struct Config {
    default: Option<String>,
    debug: Settings,
    release: Settings,
}
#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields, default, rename_all = "camelCase")]
struct Settings {
    #[serde(deserialize_with = "level")]
    opt_level: Option<String>,
}

fn level<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Option<String>, D::Error> {
    match Value::deserialize(d)? {
        Value::String(v) => Ok(Some(v)),
        Value::Number(v) if v.is_u64() => Ok(Some(v.to_string())),
        _ => Err(serde::de::Error::custom("Invalid optLevel")),
    }
}

#[derive(Default)]
pub struct Profile {
    pub debug: bool,
    pub level: Option<String>,
}

impl Profile {
    pub fn choose(
        config: Option<&[u8]>,
        requested: Option<&str>,
        bundle: Option<&Tree>,
    ) -> Result<Self> {
        let settings: Config = match config {
            Some(bytes) => serde_json::from_slice(bytes).context("Invalid build-profiles.json")?,
            None => Config::default(),
        };
        let valid = |s: &str| matches!(s, "debug" | "release");
        if let Some(name) = settings.default.as_deref() {
            ensure!(valid(name), "Unknown default build profile");
        }
        for level in [&settings.release.opt_level, &settings.debug.opt_level]
            .into_iter()
            .flatten()
        {
            ensure!(
                matches!(level.as_str(), "0" | "1" | "2" | "3" | "s" | "z"),
                "Unsupported optLevel"
            );
        }
        // Markers may select a known recipe only. All options come from the
        // source and must reproduce the marker and each output byte.
        let name = if let Some(tree) = bundle {
            let marker = tree
                .get("build-profile.json")
                .map(|v| serde_json::from_slice::<Value>(v))
                .transpose()?;
            let name = match &marker {
                Some(m) => m["name"].as_str().context("Bad profile marker")?,
                None => "release",
            };
            ensure!(
                requested.is_none_or(|r| r == name),
                "Release does not match requested profile"
            );
            name.to_owned()
        } else {
            requested
                .or(settings.default.as_deref())
                .unwrap_or("release")
                .to_owned()
        };
        ensure!(valid(&name), "Choose --profile release or debug");
        let debug = name == "debug";
        let level = if debug {
            settings.debug.opt_level
        } else {
            settings.release.opt_level
        };
        Ok(Self { debug, level })
    }
    pub fn marker(&self) -> Option<Value> {
        (self.debug || self.level.is_some()).then(||json!({"format":1,"name":if self.debug{"debug"}else{"release"},"optLevel":self.level.as_deref().unwrap_or("0")}))
    }
}
// The SDK lock selects which parser can inspect the project layout.
pub(crate) fn preflight(src: &Tree) -> Result<&'static str> {
    #[derive(Deserialize)]
    struct Lock {
        format: u32,
        algorithm: String,
        profile: String,
        sdk: String,
    }
    let lock = if let Some(bytes) = src.get("pside.lock") {
        ensure!(bytes.len() <= 4096, "Oversized pside.lock");
        let lock: Lock = serde_json::from_slice(bytes).context("Invalid pside.lock")?;
        let kind = lock
            .profile
            .strip_prefix("pside-")
            .context("Invalid pside.lock profile")?;
        let pins: Value = serde_json::from_str(include_str!("../../inputs.json"))?;
        let expected = pins["profiles"][kind].as_str().with_context(|| {
            format!(
                "Unsupported SDK profile {} in pside.lock. Install a matching psidk release.",
                lock.profile
            )
        })?;
        ensure!(
            lock.format == 1 && lock.algorithm == "sha256-file-list-v1",
            "Unsupported pside.lock format or algorithm"
        );
        ensure!(
            lock.sdk == expected,
            "SDK differs from pside.lock for {}. Project requires {}, this psidk provides {expected}. Install a matching SDK.",
            lock.profile,
            lock.sdk
        );
        Some(lock)
    } else {
        None
    };
    let Some(raw) = src.get("pside.json") else {
        ensure!(lock.is_none(), "Missing pside.json for locked project");
        return Ok("web");
    };
    let manifest: Value = serde_json::from_slice(raw).context("Invalid pside.json")?;
    let kind = if manifest["format"] == "units-v1" {
        "units"
    } else if manifest.get("selfHost").is_some() {
        "self"
    } else if manifest.get("cargo").is_some() {
        "cargo"
    } else if manifest["rust"].as_str().is_some() {
        "rust"
    } else if manifest["cpp"].as_str().is_some() {
        "cpp"
    } else {
        "web"
    };
    if let Some(lock) = lock {
        ensure!(
            lock.profile == format!("pside-{kind}"),
            "pside.lock selects {}, but pside.json selects pside-{kind}",
            lock.profile
        );
    } else {
        ensure!(
            kind != "units",
            "Missing pside.lock for units-v1. Run psidk lock PROJECT."
        );
    }
    Ok(kind)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reject_wrong_lock_before_bad_layout_or_manifest() -> Result<()> {
        let pins: Value = serde_json::from_str(include_str!("../../inputs.json"))?;
        let mut lock = json!({"format":1,"profile":"pside-units","algorithm":"sha256-file-list-v1","sdk":"unavailable"});
        let mut files = Tree::from([
            ("pside.json".to_owned(), b"invalid".to_vec()),
            ("pside.lock".to_owned(), serde_json::to_vec(&lock)?),
        ]);
        let error = preflight(&files).unwrap_err().to_string();
        assert!(error.contains("pside.lock") && error.contains("pside-units"));
        lock["sdk"] = pins["profiles"]["units"].clone();
        files.insert("pside.lock".to_owned(), serde_json::to_vec(&lock)?);
        files.insert(
            "pside.json".to_owned(),
            br#"{"format":"units-v1"}"#.to_vec(),
        );
        assert_eq!(preflight(&files)?, "units");
        files.insert("pside.json".to_owned(), b"{}".to_vec());
        assert!(preflight(&files).is_err());
        Ok(())
    }
    #[test]
    fn safe_options_and_asserted_profile() -> Result<()> {
        let config = br#"{"default":"debug","debug":{"optLevel":"1"}}"#;
        let p = Profile::choose(Some(config), None, None)?;
        assert!(p.debug);
        assert_eq!(
            Profile::choose(Some(br#"{"release":{"optLevel":2}}"#), None, None)?
                .level
                .as_deref(),
            Some("2")
        );
        assert_eq!(p.level.as_deref(), Some("1"));
        let bundle = Tree::from([(
            "build-profile.json".into(),
            serde_json::to_vec(&p.marker())?,
        )]);
        assert!(Profile::choose(Some(config), Some("release"), Some(&bundle)).is_err());
        assert!(Profile::choose(None, None, None)?.marker().is_none());
        assert!(Profile::choose(Some(br#"{"debug":{"optLevel":"-Cfoo"}}"#), None, None).is_err());
        Ok(())
    }
}
