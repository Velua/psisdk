//! Drive a disposable Chrome process using private, inherited file descriptors.
//! No debugging socket, web driver, browser download or existing user profile.
use crate::Tree;
use anyhow::{Context, Result, bail, ensure};
use base64::prelude::{BASE64_STANDARD, Engine};
use serde_json::{Value, json};
use std::{
    io::{self, BufRead, BufReader, Read, Write},
    os::unix::{
        io::{AsRawFd, FromRawFd, OwnedFd},
        net::UnixStream,
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};
use tempfile::TempDir;

fn executable() -> Result<PathBuf> {
    if let Some(path) = std::env::var_os("CHROME") {
        let path = PathBuf::from(path);
        ensure!(
            path.is_absolute() && path.is_file(),
            "CHROME must name an absolute Chrome or Chromium executable"
        );
        return Ok(path);
    }
    [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        "/usr/bin/google-chrome",
        "/usr/bin/google-chrome-stable",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
        "/opt/google/chrome/chrome",
    ]
    .iter()
    .map(PathBuf::from)
    .find(|path| path.is_file())
    .context("This test requires Chrome or Chromium. Set CHROME to its absolute executable path.")
}

struct Browser {
    child: Child,
    pipe: BufReader<UnixStream>,
    _profile: TempDir,
    seq: u32,
    session: Option<String>,
    loaded: bool,
}
impl Drop for Browser {
    fn drop(&mut self) {
        let _ = self
            .pipe
            .get_mut()
            .write_all(b"{\"id\":9999,\"method\":\"Browser.close\"}\0");
        for _ in 0..40 {
            if let Ok(Some(_)) = self.child.try_wait() {
                return;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        // The child's new process group contains only this disposable test.
        // SAFETY: it has not been reaped, so the PID cannot have been reused.
        unsafe {
            libc::kill(-(self.child.id() as i32), libc::SIGKILL);
        }
        let _ = self.child.wait();
    }
}
impl Browser {
    fn start(host: &str) -> Result<Self> {
        let profile = tempfile::Builder::new().prefix("psidk-chrome-").tempdir()?;
        let home = profile.path();
        let (client, server) = UnixStream::pair()?;
        client.set_write_timeout(Some(Duration::from_secs(30)))?;
        // Keep the source descriptor distinct from both Chrome descriptors,
        // even if the caller closed some standard descriptors before launch.
        let raw = unsafe { libc::fcntl(server.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 5) };
        if raw < 0 {
            return Err(io::Error::last_os_error().into());
        }
        // SAFETY: fcntl returned a fresh descriptor we now own.
        let endpoint = unsafe { OwnedFd::from_raw_fd(raw) };
        let mut cmd = Command::new(executable()?);
        cmd.env_clear()
            .env("HOME", home)
            .env("TMPDIR", home)
            .env("XDG_CONFIG_HOME", home.join("config"))
            .env("XDG_CACHE_HOME", home.join("cache"))
            .env("PATH", "/usr/bin:/bin")
            .current_dir(home)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0)
            .args([
                "--remote-debugging-pipe",
                "--headless=new",
                "--no-first-run",
                "--no-default-browser-check",
                "--use-mock-keychain",
                "--password-store=basic",
                "--disable-sync",
                "--disable-extensions",
                "--disable-default-apps",
                "--disable-background-networking",
                "--disable-component-update",
                "--disable-dev-shm-usage",
                "--window-size=1450,990",
                "--proxy-server=http://proxy.invalid:9",
                "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
                "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
                "--no-startup-window",
            ])
            .arg(format!("--proxy-bypass-list=<-loopback>;{host}"))
            .arg(format!(
                "--user-data-dir={}",
                home.join("profile").display()
            ));
        // SAFETY: dup2 is async-signal-safe. The endpoint stays live through
        // spawn, with only its explicit copies inherited after exec.
        unsafe {
            cmd.pre_exec(move || {
                for fd in [3, 4] {
                    if libc::dup2(raw, fd) == -1 {
                        return Err(io::Error::last_os_error());
                    }
                }
                Ok(())
            });
        }
        let child = cmd.spawn().context("starting Chrome for PsiDE checks")?;
        drop(endpoint);
        drop(server);
        Ok(Self {
            child,
            pipe: BufReader::new(client),
            _profile: profile,
            seq: 0,
            session: None,
            loaded: false,
        })
    }
    fn receive(&mut self, deadline: Instant) -> Result<Value> {
        const LIMIT: u64 = 16 << 20;
        let left = deadline.saturating_duration_since(Instant::now());
        ensure!(!left.is_zero(), "PsiDE browser test timed out");
        self.pipe.get_ref().set_read_timeout(Some(left))?;
        let mut bytes = Vec::new();
        self.pipe
            .by_ref()
            .take(LIMIT)
            .read_until(0, &mut bytes)
            .context("reading private Chrome test pipe")?;
        ensure!(
            !bytes.is_empty(),
            "Chrome exited before the test finished. Check CHROME and the browser sandbox."
        );
        ensure!(
            bytes.pop() == Some(0),
            "Chrome returned an incomplete or oversized test report"
        );
        let msg: Value = serde_json::from_slice(&bytes)?;
        if msg["sessionId"].as_str() == self.session.as_deref() {
            match msg["method"].as_str() {
                Some("Page.loadEventFired") => self.loaded = true,
                Some("Page.javascriptDialogOpening") => bail!("Unexpected modal in browser test"),
                Some("Inspector.targetCrashed") => bail!("PsiDE browser tab crashed"),
                _ => {}
            }
        }
        Ok(msg)
    }
    fn call(&mut self, method: &str, params: Value) -> Result<Value> {
        self.seq += 1;
        let mut cmd = json!({"id":self.seq, "method":method});
        cmd["params"] = params;
        if let Some(id) = &self.session {
            cmd["sessionId"] = json!(id);
        }
        let mut bytes = serde_json::to_vec(&cmd)?;
        bytes.push(0);
        self.pipe.get_mut().write_all(&bytes)?;
        let timeout = if method == "Runtime.callFunctionOn" {
            3300
        } else {
            30
        };
        let deadline = Instant::now() + Duration::from_secs(timeout);
        loop {
            let mut msg = self.receive(deadline)?;
            if msg["id"] == self.seq {
                ensure!(msg["error"].is_null(), "Chrome {method}: {}", msg["error"]);
                let data = msg["result"].take();
                if let Some(e) = data.get("exceptionDetails") {
                    bail!(
                        "{}",
                        e["exception"]["description"]
                            .as_str()
                            .or_else(|| e["text"].as_str())
                            .unwrap_or("PsiDE browser check failed")
                    );
                }
                return Ok(data);
            }
        }
    }
    fn open(&mut self, url: &str) -> Result<()> {
        self.call("Browser.setDownloadBehavior", json!({"behavior":"deny"}))?;
        let tab = self.call("Target.createTarget", json!({"url":"about:blank"}))?;
        let session = self.call(
            "Target.attachToTarget",
            json!({"targetId":tab["targetId"], "flatten":true}),
        )?;
        self.session = Some(
            session["sessionId"]
                .as_str()
                .context("Missing Chrome session")?
                .into(),
        );
        self.call("Page.enable", json!({}))?;
        self.call("Page.addScriptToEvaluateOnNewDocument",json!({"source":
            "if(typeof ServiceWorkerContainer !== 'undefined') ServiceWorkerContainer.prototype.register = async () => undefined;"
        }))?;
        self.loaded = false;
        let nav = self.call("Page.navigate", json!({"url":url}))?;
        ensure!(
            nav["errorText"].is_null(),
            "Opening the local editor failed: {}",
            nav["errorText"]
        );
        let deadline = Instant::now() + Duration::from_secs(60);
        while !self.loaded {
            self.receive(deadline)?;
        }
        Ok(())
    }
}

fn validate(files: &Tree) -> Result<()> {
    crate::files::validate(files, false)?;
    ensure!(
        files.values().map(Vec::len).sum::<usize>() <= 32 << 20,
        "Project exceeds PsiDE's 32 MiB browser test limit"
    );
    Ok(())
}

struct Editor {
    browser: Browser,
    _site: crate::web::TestSite,
}

impl Editor {
    fn start(ide: &Path, command: &str) -> Result<Self> {
        let site = crate::web::TestSite::start(ide)?;
        let mut browser = Browser::start(&site.host)?;
        let page = match command {
            "test-ui" | "efficiency" => "",
            _ => "test-page.html",
        };
        browser.open(&format!("http://{}/{page}", site.host))?;
        Ok(Self {
            browser,
            _site: site,
        })
    }

    fn execute(&mut self, command: &str, args: &Value, files: Option<&Tree>) -> Result<Value> {
        let window = self
            .browser
            .call("Runtime.evaluate", json!({"expression":"globalThis"}))?;
        let mut params = json!({
            "objectId":window["result"]["objectId"],
            "functionDeclaration":include_str!("driver.js"),
            "awaitPromise":true, "returnByValue":true,
            "arguments":[{"value":command},{"value":args},{"value":[]}]
        });
        // Pass untrusted source and action inputs as data, never interpolated
        // JavaScript, executable paths, service URLs or mounted directories.
        if let Some(files) = files {
            params["arguments"][2]["value"] = Value::Array(
                files
                    .iter()
                    .map(|(path, bytes)| json!([path, BASE64_STANDARD.encode(bytes)]))
                    .collect(),
            );
        }
        let mut reply = self.browser.call("Runtime.callFunctionOn", params)?;
        reply["result"]
            .get_mut("value")
            .map(Value::take)
            .context("No test result from PsiDE")
    }
}

pub(super) fn run(ide: &Path, command: &str, files: &Tree, args: &Value) -> Result<Value> {
    validate(files)?;
    Editor::start(ide, command)?.execute(command, args, Some(files))
}

/// A model can continue a paused debugger or a running test chain without
/// replaying the build on every tool call. Each gets its own disposable
/// profile. Replacing the source, restarting a script, or an error discards
/// the live instance so no state carries over to a different revision.
#[derive(Default)]
pub(crate) struct Agent {
    chain: Option<Run>,
    debug: Option<Run>,
}
struct Run {
    editor: Editor,
    source: String,
    module: bool,
    history: Vec<Value>,
    snapshots: Vec<Value>,
}

impl Agent {
    pub fn run(&mut self, ide: &Path, command: &str, files: &Tree, args: &Value) -> Result<Value> {
        let slot = match command {
            "chain-agent" => &mut self.chain,
            "debug" => &mut self.debug,
            _ => bail!("Unknown interactive action"),
        };
        validate(files)?;
        let steps = super::script(args)?;
        let source = crate::files::fingerprint(files);
        let module = command == "debug" && args["module"] == true;
        let mut run = match slot.take() {
            Some(previous)
                if previous.source == source
                    && previous.module == module
                    && steps.len() > previous.history.len()
                    && steps.starts_with(&previous.history) =>
            {
                previous
            }
            _ => Run {
                editor: Editor::start(ide, command)?,
                source,
                module,
                history: Vec::new(),
                snapshots: Vec::new(),
            },
        };
        let suffix = &steps[run.history.len()..];
        let input = json!({"persist":true,"module":module,"script":suffix});
        let snapshots =
            run.editor
                .execute(command, &input, run.history.is_empty().then_some(files))?;
        let snapshots = snapshots.as_array().context("Missing agent snapshots")?;
        ensure!(snapshots.len() == suffix.len(), "Incomplete agent script");
        run.history.extend_from_slice(suffix);
        run.snapshots.extend_from_slice(snapshots);
        let result = Value::Array(run.snapshots.clone());
        *slot = Some(run);
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires an installed PSIDK_HOME and Chrome or Chromium"]
    fn continue_debugger_on_same_browser_only_for_same_snapshot() -> Result<()> {
        let ide =
            PathBuf::from(std::env::var_os("PSIDK_HOME").context("Set PSIDK_HOME")?).join("ide");
        let (_, mut files) = crate::vm::Vm::new(&ide)?.call(
            "create",
            json!({"account":"sample","template":"cpp"}),
            Tree::new(),
        )?;
        let launch =
            json!({"action":"launch","path":"services/sample.cpp","method":"tables","args":[13,6]});
        let mut session = Agent::default();
        let start = json!({"script":[launch],"module":true});
        let first = session.run(&ide, "debug", &files, &start)?;
        assert_eq!(first[0]["state"], "paused");
        assert_eq!(first[0]["frames"][0]["locals"][0]["value"], "13");
        let pid = session.debug.as_ref().unwrap().editor.browser.child.id();
        let resume = json!({"script":[launch,{"action":"continue"}],"module":true});
        let result = session.run(&ide, "debug", &files, &resume)?;
        assert_eq!(result[1]["result"], 3);
        assert_eq!(
            pid,
            session.debug.as_ref().unwrap().editor.browser.child.id()
        );
        files.insert("edits.txt".into(), b"revised".to_vec());
        session.run(&ide, "debug", &files, &start)?;
        assert_ne!(
            pid,
            session.debug.as_ref().unwrap().editor.browser.child.id()
        );
        Ok(())
    }
}
