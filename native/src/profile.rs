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
    opt_level: Option<String>,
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
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn safe_options_and_asserted_profile() -> Result<()> {
        let config = br#"{"default":"debug","debug":{"optLevel":"1"}}"#;
        let p = Profile::choose(Some(config), None, None)?;
        assert!(p.debug);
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
