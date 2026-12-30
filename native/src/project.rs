//! Read-only review and immutable dependency snapshots.
mod github;
use crate::{
    Options,
    files::{self, Tree},
    network, output_path,
    vm::Vm,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    io::{self, Write},
    path::Path,
};

// Only read content-named entries requested by this project. The shared
// driver verifies each folder and its mount before returning any new tree.
fn read_packages(ide: &Path, base: &Path, input: &mut Tree) -> Result<()> {
    let prefix = if input.contains_key("project/source/app.toml") {
        "project/source/"
    } else {
        "project/"
    };
    // A single planner decides which project and embedded starter locks
    // can request reads. Never follow a lock inside a fetched package.
    let locks = input
        .iter()
        .filter(|(path, _)| path.ends_with("/dependencies.lock") || path.ends_with("/app.toml"))
        .map(|(path, data)| (path.clone(), data.clone()))
        .collect();
    let (plan, _) = Vm::new(ide)?.call("deps", json!({"action":"cachePlan"}), locks)?;
    let pins: Vec<(String, String)> = serde_json::from_value(plan)?;
    let mut seen = std::collections::BTreeSet::new();
    let mut total = 0usize;
    for (mount, id) in &pins {
        ensure!(
            id.len() == 59
                && id.starts_with("bafybei")
                && id
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || (b'2'..=b'7').contains(&b)),
            "Invalid package CID for {mount}"
        );
        let key = format!("{prefix}{mount}/");
        if input.keys().any(|p| p.starts_with(&key)) || !seen.insert(id) {
            continue;
        }
        let folder = base.join(id);
        ensure!(
            !folder.is_symlink(),
            "Package root must be a directory, not a link"
        );
        for (file, data) in
            files::read_source(&folder).with_context(|| format!("Reading {mount} at {id}"))?
        {
            total += data.len();
            ensure!(
                total <= 64 << 20 && input.len() < 32768,
                "Oversized package closure"
            );
            input.insert(format!("source/{id}/{file}"), data);
        }
    }
    Ok(())
}

pub fn run(ide: &Path, command: &str, words: &[String]) -> Result<()> {
    if command == "audit" {
        return audit(ide, words);
    }
    let (action, tail) = words.split_first().context("Expected a deps command")?;
    if matches!(action.as_str(), "help" | "-h" | "--help") {
        println!(
            "psidk deps list|fetch|check|bindings|add|update|remove|export|vendor PROJECT
    [--account NAME] [--methods A,B] [--publisher NAME] [--source DIR | --network URL [--use-login] | --github]
    [--out NEW_DIR] [--report json]
    deps fetch reads only the locked folders from --source CACHE/<CID> (pass CACHE)
    or Files on --network. Use --github for anonymous access to locked public
    repository exports. All sources require matching Files CIDs."
        );
        return Ok(());
    }
    ensure!(
        matches!(
            action.as_str(),
            "list"
                | "fetch"
                | "check"
                | "bindings"
                | "add"
                | "update"
                | "remove"
                | "vendor"
                | "export"
        ),
        "Unknown deps command"
    );
    let opts = Options::parse("deps", tail.iter().cloned())?;
    let project = opts.arg.as_ref().unwrap();
    let source = opts.get("--source").map(Path::new);
    let network = opts.get("--network");
    let github = opts.get("--github").is_some();
    ensure!(
        !github
            || (action == "fetch"
                && network.is_none()
                && source.is_none()
                && opts.get("--use-login").is_none()),
        "Use --github only with deps fetch, without --network, --source or --use-login"
    );
    ensure!(
        network.is_none() || source.is_none(),
        "Choose one of --network and --source"
    );
    ensure!(
        matches!(opts.get("--report"), None | Some("text" | "json")),
        "Expected --report json or text"
    );
    let mut options =
        json!({"action":action,"source":source.is_some(),"out":opts.get("--out").is_some()});
    if opts.get("--use-login").is_some() {
        ensure!(
            network.is_some(),
            "Use --use-login with an explicit HTTPS network"
        );
        options["useLogin"] = json!(true);
    }
    for name in ["account", "methods", "publisher"] {
        if let Some(v) = opts.get(&format!("--{name}")) {
            options[name] = json!(v);
        }
    }
    let mut input = Tree::new();
    for (prefix, path) in [("project", Some(project.as_path())), ("source", source)] {
        let Some(path) = path else { continue };
        if action == "fetch" && prefix == "source" {
            if let Some(lock) = input
                .get("project/platform.lock")
                .or_else(|| input.get("project/source/platform.lock"))
            {
                crate::platform::install(ide, lock.clone(), Some(path))?;
            }
            read_packages(ide, path, &mut input)?;
            continue;
        }
        let tree = if path.is_file() || path.join("source/app.toml").is_file() || action == "export"
        {
            files::read_bundle(path)?
        } else {
            files::read_source(path)?
        };
        input.extend(tree.into_iter().map(|(p, b)| (format!("{prefix}/{p}"), b)));
    }
    let (value, output) = if github {
        github::fetch(ide, options, input)?
    } else if network.is_some() {
        network::dependencies(ide, &opts, options, input)?
    } else {
        Vm::new(ide)?.call("deps", options, input)?
    };
    if let Some(path) = opts.get("--out") {
        let dest = output_path(Path::new(path))?;
        ensure!(
            !output.is_empty() && !dest.try_exists()?,
            "Choose a new output directory"
        );
        for path in [Some(ide), Some(project.as_path()), source]
            .into_iter()
            .flatten()
        {
            ensure!(
                !dest.starts_with(path.canonicalize()?),
                "Write outside the SDK and inputs"
            );
        }
        files::write_dir(&dest, &output)?;
    }
    let message = value["message"].as_str().context("No dependency report")?;
    if opts.get("--report") == Some("json") {
        let report = value
            .get("report")
            .cloned()
            .unwrap_or_else(|| json!({"message":message}));
        println!("{}", serde_json::to_string_pretty(&report)?);
    } else {
        println!("{message}");
    }
    ensure!(value["report"]["ok"] != false, "Dependency check failed");
    Ok(())
}

fn audit(ide: &Path, words: &[String]) -> Result<()> {
    // Only materialize source if a check was actually requested. The SDK
    // parses the same arguments, including arguments after the -- separator.
    let mut end = false;
    let mut paths = vec![];
    let mut read = true;
    for arg in words {
        if end || !arg.starts_with('-') {
            paths.push(arg.as_str())
        } else if arg == "--" {
            end = true
        } else if !matches!(arg.as_str(), "--json" | "--migrate-deployed") {
            read = false
        }
    }
    let result = (|| -> Result<Value> {
        let source = if read && paths.len() <= 1 {
            files::read_source(Path::new(paths.first().copied().unwrap_or(".")))?
        } else {
            Tree::new()
        };
        Ok(Vm::new(ide)?.call("audit", json!(words), source)?.0)
    })();
    let result = result.unwrap_or_else(|e| {
        let structured = words
            .iter()
            .take_while(|x| *x != "--")
            .any(|x| x == "--json");
        let error = format!("{e:#}");
        let text = if structured {
            json!({"error":error}).to_string()
        } else {
            error
        };
        json!({"code":2,"stderr":!structured,"text":text})
    });
    let text = result["text"].as_str().context("No audit report")?;
    if result["stderr"] == true {
        eprintln!("{text}");
    } else {
        println!("{text}");
    }
    let code = result["code"].as_i64().context("No audit status")?;
    if code != 0 {
        io::stdout().flush()?;
        std::process::exit(code as i32);
    }
    Ok(())
}
