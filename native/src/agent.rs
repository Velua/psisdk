//! Native host for PsiDE's pinned, in-memory coding assistant. The model and
//! editor have no host paths, ambient network, shell, or credential access.
mod git;
mod model;

use crate::{Tree, build, files, host, vm::Vm};
use anyhow::{Context, Result, bail, ensure};
use rustix::fs::{CWD, RenameFlags, renameat_with};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

const HELP: &str = r#"psidk agent --tool TOOL [--project DIR] [options]
psidk agent [--project DIR] --output NEW_DIR [model options] -- "Build an app…"

  apps, api, docs, example, skill, tools
  ls, tree, find, list, read, read_file, cat, head, tail, sed, rg, grep, search
  git-status, git-diff, git-log, git-show, git-branches
  exec_command (snapshot tools only), apply_patch (requires --output NEW_DIR)
  dependencies, typecheck, intellisense, build, test, verify, chain, debug

  --account NAME   --query TEXT or --pattern TEXT   --path RELATIVE
  --offset N       --line N        --lines N        --language rust|cpp
  --action list|bindings|check     --ref REV        --from REV --to REV
  --network URL    Public App Store catalog and examples (SDK by default)
  --path FILE      For chain or debug, project JSON array of actions

A tool never contacts a model. A prompt shares selected project and Git context
with the chosen model. Drafts are written only to a new, separate directory.
  --model studio   Local OpenAI-compatible server (default)
  --origin HOST:PORT  IPv4 loopback only (default 127.0.0.1:1234)
  --local-model ID    Default is the first chat model from /v1/models
  --model gpt-… --allow-remote   Explicitly share source with OpenAI using
                                  OPENAI_API_KEY for this run
  --max-calls N    1 to 100 model requests (default 36 local, 12 remote)
  --browser        Allow the prompt to use the isolated browser test tools
"#;
const TOOLS: &str = "apps api docs example skill tools ls tree find list read read_file cat head tail sed rg grep search git-status git-diff git-log git-show git-branches exec_command apply_patch dependencies typecheck intellisense build test verify chain debug";

fn parse(args: &[String]) -> Result<Value> {
    let mut v = json!({});
    let mut prompt = Vec::new();
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        if arg == "--" {
            prompt.extend(args);
            break;
        }
        let Some(option) = arg.strip_prefix("--") else {
            ensure!(!arg.starts_with('-'), "Unknown option {arg}");
            prompt.push(arg);
            continue;
        };
        let (name, attached) = option
            .split_once('=')
            .map_or((option, None), |(k, x)| (k, Some(x)));
        let name = if name == "pattern" { "query" } else { name };
        ensure!(v.get(name).is_none(), "Repeated --{name}");
        if matches!(name, "allow-remote" | "browser") {
            ensure!(attached.is_none(), "Unexpected value for --{name}");
            v[name] = json!(true);
            continue;
        }
        ensure!(
            matches!(
                name,
                "tool"
                    | "project"
                    | "output"
                    | "network"
                    | "origin"
                    | "model"
                    | "local-model"
                    | "max-calls"
                    | "path"
                    | "account"
                    | "query"
                    | "action"
                    | "language"
                    | "offset"
                    | "line"
                    | "lines"
                    | "ref"
                    | "from"
                    | "to"
            ),
            "Unknown option --{name}"
        );
        let value = attached
            .or_else(|| {
                args.next()
                    .map(String::as_str)
                    .filter(|s| !s.starts_with("--"))
            })
            .filter(|s| !s.is_empty())
            .with_context(|| format!("Expected a value for --{name}"))?;
        v[name] = match name {
            "offset" | "line" | "lines" | "max-calls" => {
                let max = match name {
                    "line" => u32::MAX as u64,
                    "lines" => 240,
                    "max-calls" => 100,
                    _ => 9_007_199_254_740_991,
                };
                let min = if name == "offset" { 0 } else { 1 };
                let n = value
                    .parse::<u64>()
                    .with_context(|| format!("Invalid --{name}"))?;
                ensure!(
                    (min..=max).contains(&n),
                    "Expected --{name} between {min} and {max}"
                );
                json!(n)
            }
            "account" => {
                let account = value.trim().trim_start_matches('@').to_ascii_lowercase();
                ensure!(!account.is_empty(), "Expected an account name");
                json!(if account == "profile" {
                    "profiles".to_owned()
                } else {
                    account
                })
            }
            _ => json!(value),
        };
    }
    let tool = v["tool"].as_str().unwrap_or("").to_owned();
    if let Some(path) = v["path"].as_str() {
        ensure!(
            !path.contains('\\')
                && Path::new(path).components().all(|part| matches!(
                    part,
                    std::path::Component::Normal(_) | std::path::Component::CurDir
                )),
            "Use a relative --path inside the project"
        );
    }
    ensure!(
        v["action"].is_null()
            || (tool == "dependencies"
                && matches!(v["action"].as_str(), Some("list" | "bindings" | "check"))),
        "Use --action list, bindings or check with --tool dependencies"
    );
    ensure!(
        v["language"].is_null()
            || (tool == "dependencies" && matches!(v["language"].as_str(), Some("rust" | "cpp"))),
        "Use --language rust or cpp with --tool dependencies"
    );
    for key in ["ref", "from", "to"] {
        if let Some(id) = v[key].as_str() {
            ensure!(
                id.len() <= 512 && !id.starts_with('-') && !id.chars().any(char::is_control),
                "Expected a local branch or commit"
            );
        }
    }
    if tool.is_empty() {
        ensure!(
            !prompt.is_empty(),
            "Enter a prompt or use --tool. See psidk agent --help."
        );
    } else {
        let name = tool.replacen("git ", "git-", 1);
        ensure!(
            TOOLS.split_whitespace().any(|t| t == name),
            "Choose --tool from {TOOLS}"
        );
        ensure!(prompt.is_empty(), "Choose a tool or a prompt");
        ensure!(
            ![
                "allow-remote",
                "browser",
                "origin",
                "local-model",
                "model",
                "max-calls"
            ]
            .iter()
            .any(|k| v.get(k).is_some()),
            "Model options require a prompt"
        );
        if !matches!(
            tool.as_str(),
            "apps" | "api" | "docs" | "example" | "skill" | "tools"
        ) {
            ensure!(
                v["project"].is_string(),
                "Supply --project DIR for --tool {tool}"
            );
        }
        if matches!(tool.as_str(), "api" | "docs" | "example") {
            ensure!(v["account"].is_string(), "Supply --account NAME");
        }
        if matches!(
            tool.as_str(),
            "read" | "read_file" | "head" | "tail" | "sed" | "cat" | "chain" | "debug"
        ) {
            ensure!(v["path"].is_string(), "Supply --path RELATIVE");
        }
        if matches!(
            tool.as_str(),
            "exec_command" | "apply_patch" | "intellisense"
        ) {
            ensure!(v["query"].is_string(), "Supply --query");
        }
        ensure!(
            (tool == "apply_patch") == v["output"].is_string(),
            "Use --output NEW_DIR with apply_patch"
        );
        ensure!(
            v["ref"].is_null() || matches!(name.as_str(), "git-log" | "git-show"),
            "Use --ref with git-log or git-show"
        );
        ensure!(
            (v["from"].is_null() && v["to"].is_null()) || name == "git-diff",
            "Use --from and --to with git-diff"
        );
        ensure!(
            v["line"].is_null() || matches!(tool.as_str(), "head" | "sed" | "cat" | "read_file"),
            "Use --line with cat, head, sed or read_file"
        );
        ensure!(
            v["lines"].is_null()
                || matches!(tool.as_str(), "head" | "sed" | "cat" | "tail" | "read_file"),
            "Use --lines with cat, head, tail, sed or read_file"
        );
        if matches!(tool.as_str(), "ls" | "find" | "tree" | "list")
            && matches!(v["path"].as_str(), Some("./" | "."))
        {
            v["path"] = json!("");
        }
        v["tool"] = json!(name.replacen("git-", "git ", 1));
    }
    v["prompt"] = json!(
        prompt
            .into_iter()
            .map(String::as_str)
            .collect::<Vec<_>>()
            .join(" ")
    );
    Ok(v)
}

fn destination(path: &Path, source: Option<&Path>, ide: &Path) -> Result<PathBuf> {
    let parent = path.parent().context("Expected --output NEW_DIR")?;
    let parent = if parent.as_os_str().is_empty() {
        Path::new(".")
    } else {
        parent
    }
    .canonicalize()
    .context("Choose an existing parent directory for --output")?;
    if let Some(source) = source {
        ensure!(
            !parent.starts_with(source.canonicalize()?),
            "Choose an output outside the source project"
        );
    }
    ensure!(
        !parent.starts_with(ide.canonicalize()?),
        "Choose an output outside the SDK"
    );
    let dest = parent.join(path.file_name().context("Expected --output NEW_DIR")?);
    ensure!(!dest.try_exists()?, "--output must name a new directory");
    Ok(dest)
}
fn save(path: &Path, mut tree: Tree) -> Result<()> {
    let dir = tempfile::Builder::new()
        .prefix(".psidk-")
        .tempdir_in(path.parent().unwrap())?;
    // The editor's Git transfer prefix is outside the project path alphabet.
    let mut history = Tree::new();
    for (key, bytes) in tree.split_off("\u{7f}git/") {
        if let Some(name) = key.strip_prefix("\u{7f}git/") {
            history.insert(name.to_string(), bytes);
        } else {
            tree.insert(key, bytes);
        }
    }
    ensure!(tree.contains_key("app.toml"), "No project manifest");
    files::write_dir(dir.path(), &tree)?;
    if !history.is_empty() {
        git::save(dir.path(), history)?;
    }
    renameat_with(CWD, dir.path(), CWD, path, RenameFlags::NOREPLACE)
        .context("Could not publish draft. Use a new destination.")?;
    Ok(())
}

fn build_once(ide: &Path, tree: Tree, clean: bool) -> Result<(Value, Tree)> {
    files::validate(&tree, false)?;
    let selected = crate::profile::preflight(&tree)?;
    let units = selected == Some("units");
    let mode = crate::profile::Profile::choose(None, None)?;
    let tree = crate::project::hydrate(ide, tree)?;
    let mut vm = Vm::for_project(ide, units)?;
    let platform_lock = tree.get("platform.lock").cloned();
    let (meta, _) = vm.call("validate", Value::Null, tree)?;
    let profile = meta["profile"].as_str().context("Missing SDK profile")?;
    ensure!(
        selected.is_none_or(|name| profile == name),
        "pside.lock does not match app.toml"
    );
    let pins: Value = serde_json::from_str(include_str!("../../inputs.json"))?;
    ensure!(
        meta["sdk"].is_string() && pins["profiles"][profile] == meta["sdk"],
        "Unsupported SDK profile {profile}"
    );
    let root = crate::cache_root()?;
    let jobs = crate::Options {
        flags: Default::default(),
        arg: None,
    }
    .jobs()?;
    let platform = crate::platform::load(&mut vm, profile, platform_lock)?;
    let builder = build::Builder {
        platform: platform.as_ref(),
        ide,
        jobs,
        host: host::Host::new(ide, Some(&root))?,
        cache: if clean || meta["locked"] != true {
            None
        } else {
            Some(build::store(&root)?)
        },
    };
    let files = builder.build_with_profile(&mut vm, &meta, &mode)?;
    Ok((meta, files))
}

fn check(ide: &Path, tree: Tree, verify: bool) -> Result<(Value, Tree)> {
    if verify {
        let (_, reference) = build_once(ide, tree.clone(), true)?;
        let (meta, result) = build_once(ide, tree, true)?;
        let mut report = crate::verify::report(&reference, &result, &meta)?;
        report["message"] = json!(format!(
            "Two clean builds · {}",
            report["summary"].as_str().unwrap_or_default()
        ));
        if let Some(rows) = report["files"].as_array_mut() {
            rows.retain(|r| r["status"] != "match");
            rows.truncate(12);
        }
        Ok((report, Tree::new()))
    } else {
        let (_, files) = build_once(ide, tree, false)?;
        Ok((
            json!({"ok":true,"message":format!("Built {} files.",files.len()),"bundle":files::fingerprint(&files)}),
            files,
        ))
    }
}

struct Session<'a> {
    ide: &'a Path,
    origin: Option<&'a str>,
    model: Option<model::Model>,
    browser: bool,
    tests: crate::browser_cmd::Agent,
    git: Option<git::Reader>,
}
impl Session<'_> {
    fn handle(&mut self, kind: &str, data: &Value, files: Tree) -> Result<(Value, Tree)> {
        let reply = match kind {
            "ask" => self
                .model
                .as_mut()
                .context("No model configured")?
                .ask(data)?,
            "git" => {
                return self
                    .git
                    .as_mut()
                    .context("No local Git repository")?
                    .objects(data);
            }
            "build" => return check(self.ide, files, data["verify"] == true),
            "test" if self.browser => {
                crate::browser_cmd::run_json(self.ide, "test", &files, &json!({}))?
            }
            "dependencies" => {
                let tree = crate::project::hydrate(self.ide, files)?
                    .into_iter()
                    .map(|(key, val)| (format!("project/{key}"), val))
                    .collect();
                let (result, _) = crate::network::project(
                    self.ide,
                    self.origin.context("Choose --network")?,
                    json!({"action":"check"}),
                    tree,
                )?;
                result
            }
            "catalog" => {
                crate::network::catalog(self.ide, self.origin.context("Choose --network")?)?
            }
            "example" => {
                let account = data["account"].as_str().context("Missing account")?;
                ensure!(
                    account.len() <= 24
                        && account
                            .bytes()
                            .all(|x| x.is_ascii_lowercase() || x.is_ascii_digit() || x == b'-'),
                    "Invalid app account"
                );
                let (bundle, cid) = crate::network::fetch(
                    self.ide,
                    account,
                    self.origin.context("Choose --network")?,
                )?;
                let source = bundle
                    .into_iter()
                    .filter_map(|(path, bytes)| {
                        Some((path.strip_prefix("source/")?.to_owned(), bytes))
                    })
                    .collect();
                return Ok((json!(cid), source));
            }
            "chain" | "debug" if self.browser => {
                // The interactive editor wraps the debugger itself to filter
                // model-visible frames. Direct scripts use that same wrapper
                // inside Chrome. There must only be one such adapter.
                let command = if kind == "chain" {
                    "chain-agent"
                } else {
                    "debug"
                };
                let script =
                    json!({"script":data["script"],"module":kind=="debug" && self.model.is_some()});
                let files = crate::project::hydrate(self.ide, files)?;
                self.tests.run(self.ide, command, &files, &script)?
            }
            _ => bail!("Unavailable native agent capability: {kind}"),
        };
        Ok((reply, Tree::new()))
    }
}

pub(crate) fn run(ide: &Path, args: &[String]) -> Result<()> {
    if args == ["--help"] || args == ["-h"] {
        print!("{HELP}");
        return Ok(());
    }
    let opts = parse(args)?;
    let tool = opts["tool"].as_str().unwrap_or("");
    let source = opts["project"].as_str().map(Path::new);
    let dest = opts["output"]
        .as_str()
        .map(|p| destination(Path::new(p), source, ide))
        .transpose()?;
    let mut tree = source
        .map(files::read_source)
        .transpose()?
        .unwrap_or_default();
    ensure!(
        source.is_none() || tree.contains_key("app.toml"),
        "Point --project at a PsiDE project"
    );
    let git = if let Some(root) =
        source.filter(|_| tool.is_empty() || tool.starts_with("git ") || tool == "exec_command")
    {
        git::Reader::open(root)?
    } else {
        None
    };
    let model = if tool.is_empty() {
        Some(model::Model::new(&opts)?)
    } else {
        None
    };
    let mut session = Session {
        ide,
        origin: opts["network"].as_str(),
        model,
        tests: crate::browser_cmd::Agent::default(),
        browser: opts["browser"] == true || matches!(tool, "chain" | "debug" | "test"),
        git,
    };
    let mut v = opts.clone();
    for key in [
        "project",
        "output",
        "network",
        "model",
        "origin",
        "local-model",
        "allow-remote",
        "browser",
        "max-calls",
        "prompt",
    ] {
        v.as_object_mut().unwrap().remove(key);
    }
    let mut args = json!({"v":v,"prompt":opts["prompt"],"output":opts["output"],"network":session.origin.is_some(),
        "git":session.git.as_ref().map(|g|&g.info),"browser":session.browser,
        "limit":session.model.as_ref().map(|m|m.limit)});
    let mut vm = Vm::new(ide)?;
    let start = Instant::now();
    for _ in 0..1024 {
        ensure!(
            start.elapsed() < Duration::from_secs(3600),
            "Agent deadline exceeded"
        );
        let (op, output) = vm.call("agent", args, tree)?;
        match op["kind"].as_str().context("Missing agent response")? {
            "done" => {
                let result = &op["result"];
                if !output.is_empty() {
                    save(
                        dest.as_deref()
                            .context("Specify a new --output directory to save the draft")?,
                        output,
                    )?;
                }
                if tool == "skill" {
                    println!("{}", result.as_str().context("Missing skill")?);
                } else {
                    println!("{}", serde_json::to_string_pretty(result)?);
                }
                ensure!(
                    result["ok"] != false && result["report"]["ok"] != false,
                    "Agent check failed"
                );
                return Ok(());
            }
            "error" => bail!(
                "{}",
                op["message"]
                    .as_str()
                    .unwrap_or("Agent tool failed")
                    .escape_debug()
            ),
            kind => match session.handle(kind, &op["data"], output) {
                Ok((value, files)) => {
                    args = json!({"reply":{"value":value}});
                    tree = files;
                }
                Err(err) => {
                    args = json!({"reply":{"error":format!("{err:#}").chars().take(2400).collect::<String>()}});
                    tree = Tree::new();
                }
            },
        }
    }
    bail!("Exceeded agent workflow limit")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn options(text: &str) -> Result<Value> {
        parse(
            &text
                .split_whitespace()
                .map(String::from)
                .collect::<Vec<_>>(),
        )
    }

    #[test]
    fn tool_mode_cannot_start_a_model_or_modify_a_project() -> Result<()> {
        for flags in [
            "--tool apps --model gpt-test --allow-remote",
            "--tool apps and-a-prompt",
            "--tool apps --output draft",
            "--tool dependencies --project dir --action add",
            "--tool apply_patch --project src --query x",
            "--project dir --tool cat --path ../a",
            "--tool git-log --project dir --ref -a",
            "--project dir --tool cat --path a --lines 241",
            "--tool apps --query a --pattern b",
            "--max-calls 101 prompt",
        ] {
            assert!(options(flags).is_err(), "{flags}");
        }
        let v = options("--project dir --tool git-diff --from main --to other")?;
        assert_eq!(v["tool"], "git diff");
        assert_eq!(
            options("--project dir --tool rg --pattern text")?["query"],
            "text"
        );
        assert_eq!(
            options("--max-calls 2 -- task --model gpt-test")?["prompt"],
            "task --model gpt-test"
        );
        Ok(())
    }

    #[test]
    fn drafts_are_published_once_outside_the_source() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let source = dir.path().join("project");
        let sdk = dir.path().join("sdk");
        let output = dir.path().join("draft");
        std::fs::create_dir(&source)?;
        std::fs::create_dir(&sdk)?;
        let alias = dir.path().join("alias");
        std::os::unix::fs::symlink(&source, &alias)?;
        for root in [&alias, &source, &sdk] {
            assert!(destination(&root.join("draft"), Some(&source), &sdk).is_err());
        }
        let target = destination(&output, Some(&source), &sdk)?;
        let tree = Tree::from([("app.toml".to_string(), b"{}".to_vec())]);
        save(&target, tree.clone())?;
        assert!(save(&target, tree).is_err());
        assert!(destination(&target, Some(&source), &sdk).is_err());
        assert_eq!(std::fs::read(target.join("app.toml"))?, b"{}");
        Ok(())
    }
}
