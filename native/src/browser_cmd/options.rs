use crate::files::Tree;
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

pub(super) const HELP: &str = r#"Usage:
  psidk test [DIR] [--list | --suite NAME | --case NAME] [--all] [--ui]
  psidk test-ui [DIR]
  psidk efficiency [DIR]
  psidk debug DIR --module site/app.wasm --method NAME [--args '[1,2]'] [--breakpoint FILE:LINE]
  psidk debug DIR --script tests/debug.json

test runs the current project by default. --all includes nested projects.
--list discovers cases and chain scenarios. --suite and --case match exact
names. --ui runs the separate UI or Home preview instead of project tests.
test-ui and efficiency default to the installed Tickets example.
debug --script accepts a project JSON array of launch/step/inspect actions.

Add --json or --report json for structured output. Browser checks, Home
previews and debugging use Chrome or Chromium in a temporary profile.
Set CHROME to an absolute executable path or use --browser chromium.
Choose --suite tests/chain.json to run a chain script without Chrome, even
in a mixed project. No login or live network is used."#;

pub(super) struct Options<'a> {
    pub command: &'a str,
    pub project: PathBuf,
    pub all: bool,
    pub json: bool,
    values: BTreeMap<&'a str, &'a str>,
}

impl Options<'_> {
    pub fn arguments(&self, files: &Tree) -> Result<Value> {
        let values = &self.values;
        if self.command != "debug" {
            return Ok(
                json!({"discover":values.contains_key("--list") || values.contains_key("--discover"),
                "suite":values.get("--suite"),"check":values.get("--case")}),
            );
        }
        if let Some(path) = values.get("--script") {
            let script: Value =
                serde_json::from_slice(files.get(*path).context("Missing project debug script")?)?;
            return Ok(json!({"script":script}));
        }
        let module = values["--module"];
        ensure!(
            module.ends_with(".wasm")
                && module
                    .split('/')
                    .all(|p| !p.is_empty() && !p.starts_with('.') && !p.contains('\\')),
            "Choose a relative compiled .wasm path"
        );
        let args: Value = serde_json::from_str(values.get("--args").copied().unwrap_or("[]"))?;
        ensure!(
            args.is_array(),
            "Use a JSON array of numeric Wasm arguments"
        );
        let mut points = Vec::new();
        if let Some(point) = values.get("--breakpoint") {
            let (path, line) = point
                .rsplit_once(':')
                .context("Use --breakpoint FILE:LINE")?;
            let line: u32 = line.parse()?;
            ensure!(
                line > 0 && files.contains_key(path),
                "Specify a project source path and positive line"
            );
            points.push(json!({"path":path,"line":line}));
        }
        Ok(
            json!({"module":true,"script":[{"action":"launch","path":module,"method":values["--method"],"args":args,"breakpoints":points}]}),
        )
    }
}

pub(super) fn parse<'a>(ide: &Path, command: &'a str, words: &'a [String]) -> Result<Options<'a>> {
    let mut project = None;
    let mut literal = false;
    let mut values = BTreeMap::new();
    let mut iter = words.iter().map(|s| s.as_str());
    while let Some(word) = iter.next() {
        if !literal && word == "--" {
            literal = true;
            continue;
        }
        if literal || !word.starts_with('-') {
            ensure!(
                !word.is_empty() && project.replace(PathBuf::from(word)).is_none(),
                "Choose one project directory"
            );
            continue;
        }
        let (key, inline) = word
            .split_once('=')
            .map_or((word, None), |(k, v)| (k, Some(v)));
        let flag = key == "--json"
            || command == "test" && matches!(key, "--list" | "--discover" | "--all" | "--ui");
        let value = if flag {
            ensure!(inline.is_none(), "{key} takes no value");
            "true"
        } else {
            ensure!(
                matches!(key, "--browser" | "--report")
                    || command == "test" && matches!(key, "--suite" | "--case")
                    || command == "debug"
                        && matches!(
                            key,
                            "--module" | "--method" | "--args" | "--breakpoint" | "--script"
                        ),
                "Unknown option {key} for {command}"
            );
            inline
                .or_else(|| iter.next())
                .filter(|s| !s.is_empty() && !s.starts_with("--"))
                .with_context(|| format!("Missing value for {key}"))?
        };
        ensure!(values.insert(key, value).is_none(), "Repeated option {key}");
    }
    ensure!(
        matches!(values.get("--browser"), None | Some(&"chromium")),
        "The native browser runner supports --browser chromium only"
    );
    ensure!(
        matches!(values.get("--report"), None | Some(&"json" | &"text")),
        "Choose --report text or json"
    );
    let has = |k: &str| values.contains_key(k);
    ensure!(
        !(has("--json") && values.get("--report") == Some(&"text")),
        "Choose one report format"
    );
    let json = has("--json") || values.get("--report") == Some(&"json");
    let all = has("--all");
    let discover = has("--list") || has("--discover");
    let filter = has("--suite") || has("--case");
    ensure!(
        !(has("--ui") && (all || discover || filter)),
        "Run --ui separately from project tests"
    );
    ensure!(
        !((all || discover) && filter),
        "Use filters separately from --all and --list"
    );
    if command == "debug" {
        ensure!(project.is_some(), "Choose a project to debug");
        ensure!(
            if has("--script") {
                !["--module", "--method", "--args", "--breakpoint"]
                    .iter()
                    .any(|k| has(k))
            } else {
                has("--module") && has("--method")
            },
            "Choose --script or --module and --method"
        );
    }
    let project = project.unwrap_or_else(|| {
        if command == "test" {
            PathBuf::from(".")
        } else {
            ide.join("examples/tickets")
        }
    });
    Ok(Options {
        command: if has("--ui") { "test-ui" } else { command },
        project,
        all,
        json,
        values,
    })
}
