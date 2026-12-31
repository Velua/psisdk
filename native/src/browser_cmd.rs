//! Local project scenarios, isolated editor checks and source-level debugging.
mod chrome;
mod options;
pub(crate) use chrome::Agent;

use crate::{
    files::{self, Tree},
    vm::Vm,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{path::Path, time::Instant};

/// Extra assets for the temporary read-only test site. No project files.
pub(super) fn asset(name: &str) -> Option<&'static [u8]> {
    Some(match name {
        "test-page.html" => b"<!doctype html><meta charset=utf-8><title>PsiDE checks</title><body>",
        "test-chain.mjs" => include_bytes!("browser_cmd/tests/test-chain.mjs"),
        "test-runner.mjs" => include_bytes!("browser_cmd/tests/test-runner.mjs"),
        "test-compiler.mjs" => include_bytes!("browser_cmd/tests/test-compiler.mjs"),
        "test-worker.mjs" => include_bytes!("browser_cmd/tests/test-worker.mjs"),
        "test-rust-worker.mjs" => include_bytes!("browser_cmd/tests/test-rust-worker.mjs"),
        "performance.mjs" => include_bytes!("browser_cmd/tests/performance.mjs"),
        "test-bundle-worker.mjs" => include_bytes!("browser_cmd/tests/test-bundle-worker.mjs"),
        _ => return None,
    })
}

fn is_chain(name: &str) -> bool {
    let Some(file) = name
        .strip_prefix("tests/")
        .or_else(|| name.strip_prefix("test/"))
    else {
        return false;
    };
    file == "chain.json"
        || file.strip_suffix(".chain.json").is_some_and(|s| {
            !s.is_empty()
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
        })
}

fn chain(vm: &mut Vm, script: &str, files: &Tree) -> Result<Value> {
    ensure!(script.len() <= 2 << 20, "The chain script exceeds 2 MiB");
    let (report, _) = vm.call("chainTest", json!({"script":script}), files.clone())?;
    ensure!(
        report["results"].as_array().is_some_and(|r| !r.is_empty()),
        "No checks in chain scenario"
    );
    Ok(report)
}

/// Chain-only projects need just the pinned Rust test-chain Wasm and the SDK
/// isolate, so they also run on a build machine without a browser installed.
fn scenarios(ide: &Path, files: &Tree, args: &Value) -> Result<Value> {
    let start = Instant::now();
    let discover = args["discover"].as_bool().unwrap_or(false);
    let suite = args["suite"].as_str();
    let check = args["check"].as_str();
    let paths: Vec<_> = files
        .iter()
        .filter(|(name, _)| {
            is_chain(name)
                && suite.is_none_or(|s| s == *name)
                && check.is_none_or(|s| s == "Run complete scenario")
        })
        .collect();
    ensure!(
        !paths.is_empty(),
        "No matching tests. Use --list to see all suites."
    );
    ensure!(
        check.is_none() || paths.len() == 1,
        "Multiple suites have that case. Add --suite."
    );
    let mut suites = Vec::new();
    let (mut passed, mut failed, mut ready) = (0, 0, 0);
    let mut vm = None;
    for (name, data) in paths {
        if discover {
            suites.push(json!({"name":name,"chain":true,
                "checks":[{"name":"Run complete scenario","state":"ready"}]}));
            ready += 1;
            continue;
        }
        let before = Instant::now();
        if vm.is_none() {
            vm = Some(Vm::new(ide)?);
        }
        let report = chain(vm.as_mut().unwrap(), std::str::from_utf8(data)?, files)
            .with_context(|| name.clone())?;
        let mut checks = Vec::new();
        for (i, step) in report["results"].as_array().unwrap().iter().enumerate() {
            let ok = step["ok"] == true;
            if ok {
                passed += 1;
            } else {
                failed += 1;
            }
            let label = step["name"].as_str().unwrap_or("Scenario step");
            let error = if ok {
                ""
            } else {
                step["error"]
                    .as_str()
                    .or(step["refused"].as_str())
                    .unwrap_or("Failed step")
            };
            let mut row = json!({"name":format!("{} · {label}",i+1),"state":if ok {"passed"} else {"failed"}, "error":error});
            if !step["performance"].is_null() {
                row["performance"] = step["performance"].clone();
            }
            checks.push(row);
        }
        suites.push(
            json!({"name":name,"chain":true,"checks":checks,"ms":before.elapsed().as_millis()}),
        );
    }
    Ok(
        json!({"hash":files::fingerprint(files),"suites":suites, "discover":discover,
        "partial":suite.is_some() || check.is_some(), "passed":passed,"failed":failed,
        "skipped":0,"ready":ready,"total":passed+failed+ready,"wallMs":start.elapsed().as_millis()}),
    )
}

fn project_name(ide: &Path, files: &Tree, discovery: bool) -> Result<String> {
    ensure!(
        files.contains_key("app.toml"),
        "Missing app.toml. Migrate this project using tools/convert.py."
    );
    if discovery {
        // Script discovery also works without an installed compiler. The
        // listing can label it without interpreting the build graph.
        for key in [
            "profile.json",
            "appstore/profile.json",
            "release/profile.json",
        ] {
            if let Some(bytes) = files.get(key) {
                let profile: Value = serde_json::from_slice(bytes)?;
                if let Some(name) = profile["name"].as_str() {
                    return Ok(name.to_owned());
                }
            }
        }
        return Ok("Workspace".to_owned());
    }
    let (info, _) = Vm::new(ide)?.call("appInfo", Value::Null, files.clone())?;
    Ok(info["name"]
        .as_str()
        .context("Missing project name")?
        .to_owned())
}

fn all_projects(ide: &Path, files: &Tree, args: &Value) -> Result<Value> {
    let mut rows = Vec::new();
    let mut totals = json!({"passed":0,"failed":0,"ready":0,"skipped":0,"errors":0,"total":0});
    for prefix in std::iter::once("").chain(
        files
            .keys()
            .filter(|&p| p.ends_with("/app.toml"))
            .map(|p| p.strip_suffix("app.toml").unwrap()),
    ) {
        if !files.keys().any(|p| {
            p.strip_prefix(prefix)
                .is_some_and(|path| path == "tests/suite.json" || is_chain(path))
        }) {
            continue;
        }
        let path = if prefix.is_empty() {
            "."
        } else {
            prefix.trim_end_matches('/')
        };
        let nested;
        let project = if prefix.is_empty() {
            files
        } else {
            nested = files
                .iter()
                .filter_map(|(k, v)| {
                    k.strip_prefix(prefix)
                        .map(|key| (key.to_owned(), v.clone()))
                })
                .collect::<Tree>();
            &nested
        };
        let mut row = match run_json(ide, "test", project, args) {
            Ok(row) => {
                for key in ["passed", "failed", "ready", "skipped", "total"] {
                    totals[key] = json!(
                        totals[key].as_u64().unwrap() + row[key].as_u64().unwrap_or_default()
                    );
                }
                row
            }
            Err(error) => {
                totals["errors"] = json!(totals["errors"].as_u64().unwrap() + 1);
                json!({"project":path,"error":error.to_string()})
            }
        };
        row["path"] = json!(path);
        rows.push(row);
    }
    ensure!(!rows.is_empty(), "No testable project found");
    totals["projects"] = Value::Array(rows);
    Ok(totals)
}

fn script(args: &Value) -> Result<&[Value]> {
    let steps = args["script"]
        .as_array()
        .context("Supply a JSON action array")?;
    ensure!((1..=128).contains(&steps.len()), "Supply 1–128 test steps");
    Ok(steps)
}

/// The coding assistant and CLI share the same snapshot and test boundary.
/// No model arguments affect executable selection or access native files.
pub(crate) fn run_json(ide: &Path, command: &str, files: &Tree, args: &Value) -> Result<Value> {
    let mounted;
    let files = if files
        .keys()
        .any(|p| p == "dependencies.lock" || p.ends_with("/dependencies.lock"))
    {
        mounted = crate::project::hydrate(ide, files.clone())?;
        &mounted
    } else {
        files
    };
    match command {
        "chain" => {
            let script = args.get("script").context("Missing scenario")?;
            let text = if let Some(text) = script.as_str() {
                text.to_owned()
            } else {
                script.to_string()
            };
            chain(&mut Vm::new(ide)?, &text, files)
        }
        "test" => {
            let project = project_name(ide, files, args["discover"] == true)?;
            // A named chain script has no UI dependency, even in a project
            // with a browser suite. Never skip UI tests on an unfiltered run.
            let selected_chain = args["suite"]
                .as_str()
                .is_some_and(|s| is_chain(s) && files.contains_key(s));
            let mut report = if files.contains_key("tests/suite.json") && !selected_chain {
                chrome::run(ide, command, files, args)?
            } else {
                scenarios(ide, files, args)?
            };
            ensure!(
                report["total"].as_u64().unwrap_or_default() > 0,
                "No matching tests."
            );
            report["project"] = json!(project);
            Ok(report)
        }
        "test-ui" | "efficiency" => chrome::run(ide, command, files, args),
        "chain-agent" | "debug" => {
            script(args)?;
            chrome::run(ide, command, files, args)
        }
        _ => bail!("Unknown test command {command}"),
    }
}

pub(crate) fn run(ide: &Path, command: &str, words: &[String]) -> Result<()> {
    if words
        .iter()
        .take_while(|s| s.as_str() != "--")
        .any(|s| matches!(s.as_str(), "--help" | "-h"))
    {
        println!("{}", options::HELP);
        return Ok(());
    }
    let options = options::parse(ide, command, words)?;
    let outcome = (|| -> Result<Value> {
        let files = files::read_source(&options.project)?;
        let args = options.arguments(&files)?;
        if options.all {
            all_projects(ide, &files, &args)
        } else {
            run_json(ide, options.command, &files, &args)
        }
    })();
    let result = match outcome {
        Ok(result) => result,
        Err(error) => {
            if options.json {
                println!("{}", json!({"error":format!("{error:#}")}));
            }
            return Err(error);
        }
    };
    let ok = result["ok"] != false
        && result["failed"].as_u64().unwrap_or(0) == 0
        && result["errors"].as_u64().unwrap_or(0) == 0;
    if options.json || options.command == "debug" {
        let data = if options.command == "efficiency" && ok {
            &result["efficiency"]
        } else {
            &result
        };
        println!("{}", serde_json::to_string_pretty(data)?);
    } else {
        display(&result);
    }
    ensure!(ok, "PsiDE checks failed");
    Ok(())
}

fn display(report: &Value) {
    fn clean(value: &Value) -> String {
        value
            .as_str()
            .unwrap_or("")
            .chars()
            .filter(|c| {
                !c.is_control() && !matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
            })
            .take(2400)
            .collect()
    }
    if let Some(rows) = report["projects"].as_array() {
        for row in rows {
            display(row);
        }
        println!("{} projects · {} errors", rows.len(), report["errors"]);
    } else if let Some(suites) = report["suites"].as_array() {
        println!("{}", clean(&report["project"]));
        for suite in suites {
            let Some(checks) = suite["checks"].as_array() else {
                continue;
            };
            println!("  {} · {}", clean(&suite["name"]), checks.len());
            for check in checks.iter().filter(|c| c["state"] != "passed") {
                println!(
                    "    {}  {} {}",
                    clean(&check["state"]),
                    clean(&check["name"]),
                    clean(&check["error"])
                );
            }
        }
    } else if !report["error"].is_null() {
        println!(
            "{} · {}",
            clean(&report["project"]),
            clean(&report["error"])
        );
        return;
    } else {
        println!("chromium · {}", clean(&report["summary"]));
        if let Some(lines) = report["lines"].as_array() {
            println!(
                "Data efficiency · {}",
                clean(&report["efficiency"]["source"])
            );
            for line in lines {
                println!("  {:32} {}", clean(&line[0]), clean(&line[1]));
            }
            for note in report["efficiency"]["notes"]
                .as_array()
                .into_iter()
                .flatten()
            {
                println!("  {}", clean(note));
            }
        }
        return;
    }
    if report["ready"].as_u64().unwrap_or(0) > 0 {
        println!("{} discovered", report["ready"]);
    } else {
        println!(
            "{} passed · {} failed · {} skipped",
            report["passed"], report["failed"], report["skipped"]
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_named_scenarios_are_test_suites() {
        for key in [
            "tests/chain.json",
            "test/key-1.chain.json",
            "tests/load_test.chain.json",
        ] {
            assert!(is_chain(key), "{key}");
        }
        for key in [
            "test/nested/chain.json",
            "other/chain.json",
            "tests/.chain.json",
            "tests/debug.json",
            "tests/chain.json.txt",
            "test/a.b.chain.json",
        ] {
            assert!(!is_chain(key), "{key}");
        }
    }

    #[test]
    fn explicit_chain_suite_in_mixed_project_uses_local_runtime() -> Result<()> {
        let files = Tree::from([
            ("app.toml".into(), br#"account="mixed""#.to_vec()),
            ("tests/suite.json".into(), Vec::new()),
            ("tests/chain.json".into(), Vec::new()),
            ("tests/a.chain.json".into(), Vec::new()),
        ]);
        let report = run_json(
            Path::new("unused"),
            "test",
            &files,
            &json!({"discover": true, "suite": "tests/chain.json"}),
        )?;
        assert_eq!(report["suites"].as_array().unwrap().len(), 1);
        assert_eq!(report["suites"][0]["name"], "tests/chain.json");
        Ok(())
    }

    #[test]
    fn discovery_preserves_exact_names_without_booting_a_browser_or_chain() -> Result<()> {
        let ide = Path::new("unused");
        let files = Tree::from([
            ("app.toml".into(), br#"account="root""#.to_vec()),
            ("tests/chain.json".into(), Vec::new()),
            ("tests/a.chain.json".into(), Vec::new()),
            ("child/app.toml".into(), br#"account="child""#.to_vec()),
            ("child/profile.json".into(), br#"{"name":"Child"}"#.to_vec()),
            ("child/tests/branch.chain.json".into(), Vec::new()),
        ]);
        let report = all_projects(ide, &files, &json!({"discover":true}))?;
        assert_eq!(
            report["projects"][0]["suites"][0]["name"],
            "tests/a.chain.json"
        );
        assert_eq!(report["projects"][1]["project"], "Child");
        assert_eq!(report["ready"], 3);
        assert_eq!(report["errors"], 0);
        assert!(scenarios(ide, &files, &json!({"check":"Run complete scenario"})).is_err());
        assert!(scenarios(ide, &files, &json!({"suite":"missing"})).is_err());
        Ok(())
    }

    #[test]
    fn validate_test_and_debug_inputs_before_starting_browser() -> Result<()> {
        fn parse(command: &str, words: &[&str]) -> Result<Value> {
            let words = words.iter().map(|s| s.to_string()).collect::<Vec<_>>();
            let opts = options::parse(Path::new("sdk"), command, &words)?;
            let files = Tree::from([("src/demo.cpp".into(), Vec::new())]);
            opts.arguments(&files)
        }
        for words in [
            &["--all", "--case", "one"][..],
            &["--browser", "./app"],
            &["--ui", "--list"],
            &["--json", "--report", "text"],
            &["--suite", "one", "--suite", "two"],
            &["--sdk", "/untrusted"],
            &["--suite"],
            &["first", "second"],
        ] {
            assert!(parse("test", words).is_err(), "{words:?}");
        }
        assert_eq!(
            parse("test", &["--suite=Example", "--case", "First"])?["check"],
            "First"
        );
        let options = [
            "project",
            "--module",
            "site/demo.wasm",
            "--method",
            "demo",
            "--args",
            "[13,6]",
            "--breakpoint",
        ];
        let debug = |point| {
            let mut words = options.to_vec();
            words.push(point);
            parse("debug", &words)
        };
        assert_eq!(
            debug("src/demo.cpp:4")?["script"][0]["breakpoints"][0]["line"],
            4
        );
        for point in [
            "src/demo.cpp:0",
            "../demo.cpp:1",
            "/etc/passwd:1",
            "src/demo.cpp:-1",
        ] {
            assert!(debug(point).is_err());
        }
        assert!(parse("debug", &["project", "--script", "../debug.json"]).is_err());
        assert!(script(&json!({"script":[]})).is_err());
        assert!(script(&json!({"script":vec![Value::Null;129]})).is_err());
        Ok(())
    }
}
