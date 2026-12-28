//! Local inspection is the default. Only an explicit --apply can reach the
//! native signer, and only after a clean rebuild of the selected snapshot.
use super::{Public, account_name, origin_url, reader};
use crate::{
    Options,
    files::{self, Tree},
    sandbox,
    vm::Vm,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    env,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

const HELP: &str = r#"psidk deploy DIR_OR_ZIP [-a ORIGIN] --account ACCOUNT [--list] [--folder /NAME]
             [--apply --psibase FILE --sign KEY_FILE [--use-login] [--ca FILE] [--proxy URL|unix:/socket]]

Check the release locally by default. Only --apply requests signatures,
stages a private snapshot in Files, and submits the App Store transaction.
--list includes the listing in that transaction. Use a trusted native
psibase executable and signing file outside the release directory."#;

fn parse(args: &[String]) -> Result<Options> {
    let mut flags = std::collections::BTreeMap::new();
    let mut arg = None;
    let mut args = args.iter();
    while let Some(word) = args.next() {
        if !word.starts_with('-') {
            ensure!(
                arg.replace(PathBuf::from(word)).is_none(),
                "Expected one release directory"
            );
            continue;
        }
        let name = match word.as_str() {
            "-a" | "--node" | "--api" => "--network",
            other => other,
        };
        let value = match name {
            "--list" | "--apply" | "--use-login" => String::new(),
            "--network" | "--account" | "--folder" | "--psibase" | "--sign" | "--ca"
            | "--proxy" => args
                .next()
                .filter(|s| !s.starts_with('-') && !s.is_empty())
                .with_context(|| format!("Expected value for {name}"))?
                .clone(),
            _ => bail!("Unknown deployment option\n{HELP}"),
        };
        ensure!(
            flags.insert(name.to_owned(), value).is_none(),
            "Repeated {name}"
        );
    }
    ensure!(arg.is_some(), "{HELP}");
    if !flags.contains_key("--network") {
        ensure!(
            !flags.contains_key("--use-login"),
            "--use-login requires an explicit -a URL"
        );
        let origin = super::session::active_origin()?
            .context("Choose a network with -a URL or sign in with clpsi")?;
        flags.insert("--network".to_owned(), origin);
    }
    let opts = Options { flags, arg };
    ensure!(
        account_name(opts.need("--account")?),
        "Choose the app's primary account"
    );
    origin_url(opts.need("--network")?)?;
    if opts.get("--apply").is_some() {
        opts.need("--psibase")?;
        opts.need("--sign")?;
    } else {
        ensure!(
            ["--psibase", "--sign", "--ca", "--proxy", "--use-login"]
                .iter()
                .all(|key| opts.get(key).is_none()),
            "Local checks use no signer or network. Omit publication-only options."
        );
    }
    Ok(opts)
}

fn stage_folder(name: &str) -> Result<String> {
    let name = name.strip_prefix('/').unwrap_or(name);
    ensure!(
        name.len() <= 255
            && name
                .as_bytes()
                .first()
                .is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_')
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
            && !matches!(name, "site" | "apps"),
        "Choose one separate top-level staging folder outside /site and /apps"
    );
    Ok(format!("/{name}"))
}

// ipfs.deploy stores Wasm in uncompressed Brotli meta-blocks. Match
// psibase::app_deploy::deployed_code_hash, not the raw Wasm file digest.
fn code_hash(bytes: &[u8]) -> String {
    let mut hash = Sha256::new();
    for (i, block) in bytes.chunks(65536).enumerate() {
        let bits = ((block.len() as u32 - 1) | (1 << 16)) << if i == 0 { 4 } else { 3 };
        hash.update(&bits.to_le_bytes()[..3]);
        hash.update(block);
    }
    hash.update([if bytes.is_empty() { 6u8 } else { 3 }]);
    format!("{:x}", hash.finalize())
}

struct Release<'a> {
    account: &'a str,
    folder: String,
    modules: Vec<Value>,
    named: bool,
    card: Value,
    count: usize,
    bytes: usize,
    fingerprint: String,
}
impl<'a> Release<'a> {
    fn inspect(ide: &Path, files: &Tree, opts: &'a Options) -> Result<Self> {
        let account = opts.need("--account")?;
        let fingerprint = files::fingerprint(files);
        let folder = stage_folder(
            opts.get("--folder")
                .unwrap_or(&format!("{account}-{}", &fingerprint[..16])),
        )?;
        ensure!(
            files.keys().any(|key| key.starts_with("site/")),
            "The release needs a nonempty site/"
        );
        let profile: Value =
            serde_json::from_slice(files.get("profile.json").context("Missing profile.json")?)?;
        ensure!(profile.is_object(), "Invalid profile.json");
        let metadata = files
            .iter()
            .filter(|(key, _)| {
                matches!(
                    key.as_str(),
                    "profile.json"
                        | "psibase.json"
                        | "server"
                        | "source/pside.json"
                        | "source/pside.lock"
                ) || key.starts_with("server/")
                    || key.starts_with("schema/") && key.ends_with(".json")
                    || key.starts_with("interfaces/")
                        && (key.ends_with("/interface.json")
                            || key.ends_with("/service.schema.json"))
            })
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        let (mut plan, _) = Vm::new(ide)?.call(
            "network",
            json!({"op":"inspect","account":account,"list":opts.get("--list").is_some()}),
            metadata,
        )?;
        let mut modules: Vec<Value> = serde_json::from_value(plan["modules"].take())?;
        for module in &mut modules {
            let path = module["name"].as_str().context("Missing service name")?;
            module["codeHash"] = json!(code_hash(files.get(path).context("Missing service file")?));
        }
        Ok(Self {
            account,
            folder,
            modules,
            named: plan["named"] == true,
            card: plan["card"].take(),
            count: files.len(),
            bytes: files.values().map(Vec::len).sum(),
            fingerprint,
        })
    }

    fn report(&self) -> Value {
        let mut steps = vec!["upload"];
        if !self.modules.is_empty() {
            steps.push("appstore.install");
        }
        steps.push("appstore.release");
        if !self.card.is_null() {
            steps.push("appstore.list");
        }
        let services = self
            .modules
            .iter()
            .map(|m| {
                let mut item =
                    json!({"account":m["target"],"module":m["name"],"codeHash":m["codeHash"]});
                if self.named {
                    item["schemaHash"] = m["schemaHash"].clone();
                    item["role"] = m["role"].clone();
                }
                item
            })
            .collect::<Vec<_>>();
        let mut report = json!({"dryRun":true,"account":self.account,"folder":self.folder,"steps":steps,
            "services":services,"files":self.count,"bytes":self.bytes,"release":self.fingerprint,
            "scope":"Local metadata, service and site checks only. No network, upload or signature."});
        if !self.card.is_null() {
            report["listing"] = self.card.clone();
        }
        if self.named {
            report["applySupported"] = json!(false);
            report["scope"] = json!(
                "Named services, embedded schemas and interface hashes checked locally. Publishing requires separate account authorizations and a compatible App Store. No network, upload or signature."
            );
        }
        report
    }

    fn staged_cid<'b>(&self, output: &'b str, root: &Path) -> Result<&'b str> {
        let prefix = format!(
            "{}: {} files, {} bytes, folder id ",
            root.display(),
            self.count,
            self.bytes
        );
        let mut lines = output.trim_end().lines();
        let cid = lines
            .next()
            .and_then(|s| s.strip_prefix(&prefix))
            .context("Missing local Files upload plan")?;
        ensure!(
            cid.len() == 59
                && cid.starts_with("bafybei")
                && (b'a'..=b'h').contains(&cid.as_bytes()[7])
                && cid
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || (b'2'..=b'7').contains(&b))
                && b"aeimquy4".contains(&cid.as_bytes()[58]),
            "Invalid Files upload CID"
        );
        let dest = format!("{}{}", self.account, self.folder);
        let last = lines.next_back().context("No Files upload confirmation")?;
        ensure!(
            last == format!("Uploaded. {dest} is now folder {cid}")
                || last == format!("{dest} is this folder already: nothing to do"),
            "Files did not confirm the staged folder. No release requested."
        );
        Ok(cid)
    }

    fn actions(&self, cid: &str) -> Result<Vec<Value>> {
        ensure!(
            !self.named,
            "A named service graph cannot use a single-owner installation"
        );
        let account = self.account;
        let folder = &self.folder;
        let mut actions = vec![];
        let mut add = |sender: &str, service: &str, method: &str, data: Value| {
            actions.push(json!({"sender":sender,"service":service,"method":method,"data":data}));
        };
        if !self.modules.is_empty() {
            if self.modules.len() == 2 {
                let name = format!("{account}+1");
                add(account, "accounts", "preapproveAcc", json!({"name":name}));
                add(
                    account,
                    "auth-delg",
                    "newAccount",
                    json!({"name":name,"owner":account,"mode":"matchExisting"}),
                );
                add(account, "http", "registerServer", json!({"server":name}));
            }
            for module in &self.modules {
                add(
                    account,
                    "setcode",
                    "authCode",
                    json!({"service":module["target"],"codeHash":module["codeHash"],"vmType":0,"vmVersion":0}),
                );
            }
            let code = self
                .modules
                .iter()
                .map(|m| json!({"sub":m["sub"],"name":m["name"]}))
                .collect::<Vec<_>>();
            add(
                account,
                "ipfs",
                "deploy",
                json!({"folder":folder,"code":code,"site":false}),
            );
            let mut schemas = vec![];
            for module in &self.modules {
                let source = module["source"].as_str().context("Missing schema")?;
                schemas.push(source);
                let schema: Value = serde_json::from_str(source)?;
                add(
                    module["target"]
                        .as_str()
                        .context("Missing schema account")?,
                    "packages",
                    "setSchema",
                    json!({"schema":schema}),
                );
            }
            add(
                account,
                "appstore",
                "install",
                json!({"folder":folder,"expected":cid,"schemas":schemas}),
            );
        }
        add(
            account,
            "appstore",
            "release",
            json!({"folder":folder,"expected":cid}),
        );
        if !self.card.is_null() {
            add(
                account,
                "appstore",
                "list",
                json!({"folder":"/site","name":self.card["title"],"line":self.card["summary"],"category":self.card["category"]}),
            );
        }
        Ok(actions)
    }
}

fn outside(path: &str, root: &Path) -> Result<PathBuf> {
    let path = Path::new(path)
        .canonicalize()
        .context("Locate a deployment input outside the release")?;
    ensure!(
        path.is_file() && !path.starts_with(root),
        "Choose an ordinary file outside the release"
    );
    Ok(path)
}

fn check_dependencies(ide: &Path, public: &Public, files: &Tree, prior: &Value) -> Result<Value> {
    if !files.contains_key("source/dependencies.lock")
        && !files.contains_key("interfaces/imports.json")
    {
        return Ok(Value::Null);
    }
    let relevant = files
        .iter()
        .filter(|(k, _)| {
            k.starts_with("source/") || k.ends_with(".wasm") || *k == "interfaces/imports.json"
        })
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    let (mut value, _) = reader(
        ide,
        public,
        json!({"op":"dependencies","prior":prior}),
        relevant,
    )?;
    Ok(value["prior"].take())
}

// Use the native transaction encoder and signer only for explicit publication.
// Child logs may contain private paths. Never forward them to the console.
fn publish(
    ide: &Path,
    opts: &Options,
    root: &Path,
    files: &Tree,
    plan: &Release,
) -> Result<String> {
    ensure!(
        !plan.named,
        "This App Store signer only supports an owner and an optional +1 query. Named services require separate account authorizations. No upload requested."
    );
    let program = outside(opts.need("--psibase")?, root)?;
    let key = outside(opts.need("--sign")?, root)?;
    let target = super::session::Target::new(opts)?;
    let ca = target
        .ca()
        .map(|p| outside(p.to_str().context("Invalid CA path")?, root))
        .transpose()?;
    let proxy = target.proxy().map(str::to_owned);
    let origin = opts.need("--network")?;
    let scratch = tempfile::tempdir()?;
    let snapshot = scratch.path().join("release");
    files::write_dir(&snapshot, files)?;
    let verify = Options {
        arg: Some(snapshot.clone()),
        flags: [("--quiet-verify".to_owned(), String::new())].into(),
    };
    crate::run(
        ide,
        &snapshot,
        &verify,
        true,
        None,
        &sandbox::Policy::default(),
    )?;
    let (prior, public, chain) =
        target.read(|public, _| check_dependencies(ide, public, files, &Value::Null))?;
    eprintln!("Publishing @{} on {origin} (chain {chain})", plan.account);
    // The supplied signing program never inherits the clpsi session.
    // Forward a separate automation token only when specifically requested.
    let signed = |words: &[&str]| {
        let mut cmd = Command::new(&program);
        cmd.env_clear()
            .current_dir(scratch.path())
            .stderr(Stdio::null())
            .stdin(Stdio::null())
            .args(words)
            .arg("--api")
            .arg(origin)
            .arg("--sign")
            .arg(&key);
        if opts.get("--use-login").is_some()
            && let Some(token) = env::var_os("PSIBASE_TOKEN")
        {
            cmd.env("PSIBASE_TOKEN", token);
        }
        if let Some(path) = &ca {
            cmd.arg("--ca").arg(path);
        }
        if let Some(path) = &proxy {
            cmd.arg("--proxy").arg(path);
        }
        cmd
    };
    let upload = signed(&["files", "upload"])
        .args(["--sender", plan.account, "--to", &plan.folder])
        .arg(&snapshot)
        .output()
        .context("Run psibase files upload")?;
    ensure!(
        upload.status.success(),
        "Files upload failed. No release requested."
    );
    let cid = plan.staged_cid(
        std::str::from_utf8(&upload.stdout).context("Invalid Files receipt")?,
        &snapshot,
    )?;
    ensure!(
        files::read_bundle(&snapshot)? == *files,
        "The staged snapshot changed. No release requested."
    );
    if !prior.is_null() {
        check_dependencies(ide, &public, files, &prior)
            .context("Dependencies changed or unavailable. Folder remains staged.")?;
    }
    ensure!(
        super::sdk::identify(&public)? == chain,
        "Network changed during upload. No release requested."
    );
    let payload = serde_json::to_vec(&plan.actions(cid)?)?;
    let mut child = signed(&["push"])
        .arg("-")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()
        .context("Submit App Store transaction")?;
    let sent = child
        .stdin
        .take()
        .context("Open transaction input")?
        .write_all(&payload);
    let status = child.wait()?;
    sent.context("Send App Store transaction")?;
    ensure!(
        status.success(),
        "App Store transaction failed. Folder remains staged in Files."
    );
    Ok(cid.to_owned())
}

pub(crate) fn deploy(ide: &Path, args: &[String]) -> Result<()> {
    if matches!(args,[flag] if flag=="--help" || flag=="-h") {
        println!("{HELP}");
        return Ok(());
    }
    let opts = parse(args)?;
    let path = opts
        .arg
        .as_ref()
        .context("Choose a release folder or ZIP")?;
    ensure!(
        !path.symlink_metadata()?.is_symlink(),
        "Choose a release directory or ZIP without links"
    );
    let root = path.canonicalize()?;
    let files = files::read_bundle(&root)?;
    let plan = Release::inspect(ide, &files, &opts)?;
    let mut report = plan.report();
    eprintln!(
        "Deployment target @{} on {}",
        plan.account,
        opts.need("--network")?
    );
    if opts.get("--apply").is_some() {
        report["cid"] = json!(publish(ide, &opts, &root, &files, &plan)?);
        report["dryRun"] = json!(false);
        report["scope"] = json!("Clean source rebuild, staging in Files and App Store release.");
    }
    println!("{}", serde_json::to_string_pretty(&report)?);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn code_hash_consensus_vectors() {
        for (len, expected) in [
            (
                0,
                "67586e98fad27da0b9968bc039a1ef34c939b9b8e523a8bef89d478608c5ecf6",
            ),
            (
                65536,
                "17b3a1878c91b9e26af5a9c91f21821b60f0dff8646042a4507ab96083fed732",
            ),
            (
                65537,
                "92bbde643259ff255ec7173edc309b8e5ded368217243d4021a98c63592341a7",
            ),
            (
                131073,
                "45a43e5c0b9fb49f948c0748a2b91baec06db0efbac9ed6ae44d64259bf7e8ab",
            ),
        ] {
            assert_eq!(code_hash(&vec![7; len]), expected);
        }
    }

    #[test]
    fn deployment_requires_explicit_publication() -> Result<()> {
        let mut args = [
            "release",
            "--account",
            "tickets",
            "--network",
            "https://network.example",
            "--list",
        ]
        .map(str::to_owned)
        .to_vec();
        assert!(parse(&args)?.get("--apply").is_none());
        args.push("--apply".into());
        assert!(parse(&args).is_err());
        for name in [
            "/site",
            "apps",
            "/",
            "../site",
            "/stage/folder",
            "--args",
            "//bad",
        ] {
            assert!(stage_folder(name).is_err());
        }
        Ok(())
    }

    #[test]
    fn receipt_binds_both_installation_and_release() -> Result<()> {
        let plan = Release {
            account: "example",
            named: false,
            folder: "/stage".into(),
            count: 3,
            bytes: 42,
            modules: vec![
                json!({"sub":0,"name":"server/service.wasm","codeHash":"abc","target":"example","source":"{}"}),
                json!({"sub":1,"name":"server/query.wasm","codeHash":"def","target":"example+1","source":"{}"}),
            ],
            fingerprint: String::new(),
            card: json!({"title":"Example","summary":"A demo","category":"tools"}),
        };
        let root = Path::new("/snapshot");
        let cid = "bafybeihmj5hb5uuyiwdtxhamrotazxcwcbkfyxvb62xzmo5jar4ox6vb4u";
        let receipt = format!(
            "/snapshot: 3 files, 42 bytes, folder id {cid}\nUploaded. example/stage is now folder {cid}\n"
        );
        assert_eq!(plan.staged_cid(&receipt, root)?, cid);
        assert!(
            plan.staged_cid(&receipt.replace("42 bytes", "41 bytes"), root)
                .is_err()
        );
        assert!(
            plan.staged_cid(&receipt.replace("example/stage", "other/stage"), root)
                .is_err()
        );
        assert!(
            plan.staged_cid(
                &receipt.replacen(
                    cid,
                    "bafybeifawy2xqmppzjhaiay2aefq63c3hwm6aro7px6onnzk337njcidym",
                    1
                ),
                root
            )
            .is_err()
        );
        let actions = plan.actions(cid)?;
        assert_eq!(actions[7]["sender"], "example+1");
        assert_eq!(actions[8]["method"], "install");
        assert_eq!(actions[8]["data"]["expected"], cid);
        assert_eq!(actions[9]["method"], "release");
        assert_eq!(actions[9]["data"]["expected"], cid);
        assert_eq!(actions[10]["method"], "list");
        Ok(())
    }
}
