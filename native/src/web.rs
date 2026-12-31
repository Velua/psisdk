//! Read-only loopback host for the portable editor. No project directory,
//! signing endpoint, deployment target, credentials or outbound proxy.
use anyhow::{Context, Result, ensure};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::{
    collections::BTreeSet,
    io::{self, Read, Write},
    net::{Ipv4Addr, TcpListener, TcpStream},
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};

// Match tools/stage-pages.mjs. Send as a header to keep the index bytes pinned.
pub(crate) const CSP: &str = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' data:; worker-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline' data:; frame-src 'self' blob: data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

fn mime(key: &str) -> &'static str {
    match key.rsplit('.').next().unwrap_or_default() {
        "html" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "mjs" | "js" => "text/javascript; charset=utf-8",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "wasm" => "application/wasm",
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        _ => "application/octet-stream",
    }
}

// PsiDE shares a literal list of hosted modules across its CLI and browser.
// Parse only the pinned JSON strings. Never run source code on the host.
pub(crate) fn site_sources(source: &str) -> Result<BTreeSet<String>> {
    let (_, array) = source
        .split_once("export const siteSources = [")
        .context("missing siteSources")?;
    let (array, _) = array.split_once("];").context("unterminated siteSources")?;
    let mut sources = BTreeSet::new();
    for line in array.lines() {
        let line = line.split("//").next().unwrap_or_default();
        for item in line.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            sources.insert(serde_json::from_str::<String>(item)?);
        }
    }
    ensure!(
        sources.contains("index.html") && sources.contains("desk.mjs"),
        "incomplete editor"
    );
    Ok(sources)
}

struct ProviderPolicy {
    csp: String,
    settings: Vec<u8>,
}

impl ProviderPolicy {
    fn new(network: Option<&str>, github: bool) -> Result<Self> {
        let mut connect = "connect-src 'self'".to_owned();
        let network = network.map(|address| -> Result<String> {
            let url = reqwest::Url::parse(address).context("Expected a network origin")?;
            let name = url.domain().context("Use a domain with service subdomains")?;
            let origin = url.origin().ascii_serialization();
            ensure!(
                (url.scheme() == "https" || (url.scheme() == "http" && name == "localhost"))
                    && url.port() != Some(0)
                    && address.strip_suffix('/').unwrap_or(address).eq_ignore_ascii_case(&origin)
                    && name.len() <= 248
                    && name.split('.').all(|s| !s.is_empty() && s.len() <= 63 &&
                        !s.starts_with('-') && !s.ends_with('-') &&
                        s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')),
                "Expected an HTTPS network origin or http://localhost:PORT, without a path or credentials"
            );
            let host = origin.split_once("://").context("Invalid network origin")?.1;
            connect.push_str(&format!(" {}://ipfs.{host}", url.scheme()));
            Ok(origin)
        }).transpose()?;
        if github {
            connect.push_str(" https://api.github.com https://raw.githubusercontent.com");
        }
        Ok(Self {
            csp: CSP.replacen("connect-src 'self'", &connect, 1),
            settings: serde_json::to_vec(&serde_json::json!({"network":network,"github":github}))?,
        })
    }
}

struct Site {
    ide: PathBuf,
    host: String,
    sources: BTreeSet<String>,
    tests: bool,
    providers: ProviderPolicy,
}

impl Site {
    fn content(&self, key: &str) -> Option<(&'static str, Vec<u8>)> {
        if key.starts_with("platform/") {
            return crate::platform::asset(key).map(|data| (mime(key), data));
        }
        if key.starts_with("tester/") {
            return crate::tester::asset(key).map(|data| (mime(key), data));
        }
        if self.tests
            && let Some(bytes) = crate::browser_cmd::asset(key)
        {
            return Some((mime(key), bytes.to_vec()));
        }
        if key == "provider-policy.json" && !self.tests {
            return Some(("application/json", self.providers.settings.clone()));
        }
        if matches!(key, "target.json" | "ai/session") {
            return Some(("application/json", b"null\n".to_vec()));
        }
        if key == "pinned.mjs" && self.sources.contains(key) {
            return Some((mime(key), include_bytes!("web-pinned.mjs").to_vec()));
        }
        if self.sources.contains(key)
            || key.starts_with("units/")
            || key.starts_with("sdk/")
            || key.starts_with("templates/")
            || key.starts_with("examples/")
        {
            // This also restricts the three subtrees to pinned inventory files
            // and rechecks each digest immediately before sending the bytes.
            return crate::sdk_read(&self.ide, key)
                .ok()
                .map(|data| (mime(key), data));
        }
        None
    }

    fn respond(&self, mut stream: TcpStream) -> io::Result<()> {
        stream.set_write_timeout(Some(Duration::from_secs(30)))?;
        let mut bytes = [0; 16 * 1024];
        let mut len = 0;
        let deadline = Instant::now() + Duration::from_secs(5);
        while len < bytes.len() && Instant::now() < deadline {
            stream.set_read_timeout(Some(deadline.saturating_duration_since(Instant::now())))?;
            let n = stream.read(&mut bytes[len..])?;
            if n == 0 {
                return Ok(());
            }
            len += n;
            if bytes[..len].ends_with(b"\r\n\r\n") {
                break;
            }
        }
        let parsed = std::str::from_utf8(&bytes[..len])
            .ok()
            .and_then(|s| request(s, &self.host));
        let (status, mime, data, head) = match parsed {
            Some((key, head)) => match self.content(key) {
                Some((media, data)) => ("200 OK", media, data, head),
                None => ("404 Not Found", "text/plain", Vec::new(), head),
            },
            None => ("403 Forbidden", "text/plain", Vec::new(), false),
        };
        let policy = &self.providers.csp;
        write!(
            stream,
            "HTTP/1.1 {status}\r\n\
            Content-Type: {mime}\r\nContent-Length: {}\r\n\
            Content-Security-Policy: {policy}\r\n\
            X-Content-Type-Options: nosniff\r\n\
            X-Frame-Options: DENY\r\n\
            Cross-Origin-Resource-Policy: same-origin\r\n\
            Referrer-Policy: no-referrer\r\n\
            Cache-Control: no-store\r\nConnection: close\r\n\r\n",
            data.len()
        )?;
        if !head {
            stream.write_all(&data)?;
        }
        Ok(())
    }
}

// Exactly one bodyless request per connection. No Host aliases, absolute
// URLs, encoded paths, directory listings, request forwarding or CORS.
fn request<'a>(raw: &'a str, host: &str) -> Option<(&'a str, bool)> {
    let mut lines = raw.strip_suffix("\r\n\r\n")?.split("\r\n");
    let mut parts = lines.next()?.split(' ');
    let head = match parts.next()? {
        "GET" => false,
        "HEAD" => true,
        _ => return None,
    };
    let target = parts.next()?.strip_prefix('/')?;
    if parts.next()? != "HTTP/1.1" || parts.next().is_some() {
        return None;
    }
    let key = target.split('?').next()?;
    let key = if key.is_empty() { "index.html" } else { key };
    if !key
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"._-/".contains(&b))
        || key.split('/').any(|s| matches!(s, "" | "." | ".."))
    {
        return None;
    }
    let mut found_host = false;
    for line in lines {
        let (name, raw_value) = line.split_once(':')?;
        if name.is_empty()
            || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            || raw_value.contains(['\r', '\n', '\0'])
        {
            return None;
        }
        let value = raw_value.trim();
        match name.to_ascii_lowercase().as_str() {
            "host" if found_host || value != host => return None,
            "host" => found_host = true,
            "origin" if value.strip_prefix("http://") != Some(host) => return None,
            "sec-fetch-site" if key != "index.html" && !matches!(value, "none" | "same-origin") => {
                return None;
            }
            "transfer-encoding" | "upgrade" => return None,
            "content-length" if value != "0" => return None,
            _ => {}
        }
    }
    found_host.then_some((key, head))
}

pub const HELP: &str = "psidk web [--port PORT] [--network URL] [--github]
The editor listens only on IPv4 loopback at http://127.0.0.1:4184/ by default.
Use the same address to reopen projects and cached dependencies in your browser.
If the port is busy, close the other server or select a port with --port.
Use --port 0 to choose a temporary port. Browser storage is scoped to the origin.
--network URL permits Files reads. --github permits public GitHub reads.";

// IndexedDB is scoped to the origin, including the port. Do not silently
// switch ports on a conflict. Automated runs still bind port 0 separately.
pub fn editor_port(value: Option<&str>) -> Result<u16> {
    value
        .unwrap_or("4184")
        .parse()
        .context("Choose a port from 0 to 65535")
}

fn editor_listener(port: u16) -> Result<TcpListener> {
    TcpListener::bind((Ipv4Addr::LOCALHOST, port)).with_context(|| {
        format!(
            "Cannot start PsiDE at 127.0.0.1:{port}. Free this port or choose another with --port."
        )
    })
}

pub fn serve(ide: &Path, port: u16, network: Option<&str>, github: bool) -> Result<()> {
    let providers = ProviderPolicy::new(network, github)?;
    let sources = site_sources(std::str::from_utf8(&crate::sdk_read(
        ide,
        "site-sources.mjs",
    )?)?)?;
    let listener = editor_listener(port)?;
    let site = Site {
        ide: ide.to_owned(),
        host: listener.local_addr()?.to_string(),
        sources,
        tests: false,
        providers,
    };
    println!("PsiDE  http://{}/", site.host);
    println!("Local editing, builds and tests only. Signing and deployment are disabled.");
    io::stdout().flush()?;
    // Bound concurrent reads of large compilers. A slow or abandoned browser
    // connection must not stall the entire editor or create unbounded threads.
    thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| {
                for stream in listener.incoming() {
                    let Ok(stream) = stream else { break };
                    let _ = site.respond(stream);
                }
            });
        }
    });
    anyhow::bail!("PsiDE listener stopped")
}

/// A test session can own a short-lived read-only site without exposing its
/// working tree or browser connection over HTTP.
pub(crate) struct TestSite {
    pub host: String,
    stopping: Arc<AtomicBool>,
    workers: Vec<thread::JoinHandle<()>>,
}

impl TestSite {
    pub fn start(ide: &Path) -> Result<Self> {
        let listener = Arc::new(TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?);
        let site = Arc::new(Site {
            ide: ide.to_owned(),
            host: listener.local_addr()?.to_string(),
            tests: true,
            providers: ProviderPolicy::new(None, false)?,
            sources: site_sources(std::str::from_utf8(&crate::sdk_read(
                ide,
                "site-sources.mjs",
            )?)?)?,
        });
        let mut test = Self {
            host: site.host.clone(),
            stopping: Arc::new(AtomicBool::new(false)),
            workers: Vec::new(),
        };
        for _ in 0..4 {
            let (site, listener, stopping) =
                (site.clone(), listener.clone(), test.stopping.clone());
            test.workers.push(thread::Builder::new().spawn(move || {
                for stream in listener.incoming() {
                    if stopping.load(Ordering::Acquire) {
                        break;
                    }
                    let Ok(stream) = stream else { break };
                    let _ = site.respond(stream);
                }
            })?);
        }
        Ok(test)
    }
}

impl Drop for TestSite {
    fn drop(&mut self) {
        self.stopping.store(true, Ordering::Release);
        // Wake the waiting accepts. Each worker observes stopping and exits
        // without responding, even if the browser is still closing a stream.
        for _ in &self.workers {
            let _ = TcpStream::connect(&self.host);
        }
        for worker in self.workers.drain(..) {
            let _ = worker.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOST: &str = "127.0.0.1:4184";

    #[test]
    fn stable_editor_origin_and_explicit_ephemeral_port() -> Result<()> {
        assert_eq!(editor_port(None)?, 4184);
        assert_eq!(editor_port(Some("4132"))?, 4132);
        assert!(editor_port(Some("65536")).is_err());
        let listener = editor_listener(editor_port(Some("0"))?)?;
        let bound = listener.local_addr()?;
        assert!(bound.ip().is_loopback());
        assert_ne!(bound.port(), 0);
        assert!(editor_listener(bound.port()).is_err());
        Ok(())
    }

    #[test]
    fn provider_connections_are_opt_in() -> Result<()> {
        assert_eq!(ProviderPolicy::new(None, false)?.csp, CSP);
        let local = ProviderPolicy::new(Some("http://localhost:49651"), false)?;
        assert!(
            local
                .csp
                .contains("connect-src 'self' http://ipfs.localhost:49651;")
        );
        let remote = ProviderPolicy::new(Some("https://files.example/"), true)?;
        assert!(remote.csp.contains("connect-src 'self' https://ipfs.files.example https://api.github.com https://raw.githubusercontent.com;"));
        let public = ProviderPolicy::new(None, true)?;
        assert!(!public.csp.contains("ipfs."));
        for value in [
            "http://example.org",
            "https://a@host",
            "https://name/path",
            "https://name?arg",
            "https://name#fragment",
            "https://*.example.org",
            "http://localhost:1234;",
            "https://127.0.0.1",
        ] {
            assert!(ProviderPolicy::new(Some(value), false).is_err(), "{value}");
        }
        Ok(())
    }
    #[test]
    fn browser_requests_and_mime_types() {
        assert_eq!(
            request(
                "GET /?explore HTTP/1.1\r\nHost: 127.0.0.1:4184\r\n\r\n",
                HOST
            ),
            Some(("index.html", false))
        );
        assert_eq!(
            request(
                "HEAD /sdk/clang.wasm HTTP/1.1\r\nHost: 127.0.0.1:4184\r\nOrigin: http://127.0.0.1:4184\r\n\r\n",
                HOST
            ),
            Some(("sdk/clang.wasm", true))
        );
        assert_eq!(mime("sdk/clang.wasm"), "application/wasm");
        assert!(mime("desk.mjs").starts_with("text/javascript"));
    }

    #[test]
    fn deny_cross_origin_writes_and_aliases() {
        for target in [
            "//host/asset",
            "/sdk/../bin/psicl",
            "/sdk/%2e%2e",
            "/a\\b",
            "/.",
        ] {
            assert!(
                request(
                    &format!("GET {target} HTTP/1.1\r\nHost: {HOST}\r\n\r\n"),
                    HOST
                )
                .is_none()
            );
        }
        for line in [
            "Host: evil.test",
            "Origin: https://evil.test",
            "Sec-Fetch-Site: cross-site",
            "Content-Length: 1",
            "Transfer-Encoding: chunked",
        ] {
            assert!(
                request(
                    &format!("GET /desk.mjs HTTP/1.1\r\nHost: {HOST}\r\n{line}\r\n\r\n"),
                    HOST
                )
                .is_none()
            );
        }
        assert!(
            request(
                &format!("POST /deploy HTTP/1.1\r\nHost: {HOST}\r\n\r\n"),
                HOST
            )
            .is_none()
        );
    }

    #[test]
    fn installed_editor_serves_the_shared_manifest_and_files_readers() -> Result<()> {
        let keys = site_sources(include_str!("../../ide/site-sources.mjs"))?;
        for path in [
            "app-plan.mjs",
            "app-kit.mjs",
            "reader.mjs",
            "reader.wasm",
            "files-handle.mjs",
            "files-handle.wasm",
            "sdk-identity.mjs",
            "test-compiler.mjs",
            "test-bundle-worker.mjs",
            "test-chain.mjs",
            "test-runner.mjs",
            "test-worker.mjs",
            "performance.mjs",
        ] {
            assert!(keys.contains(path), "Missing {path} from editor");
        }
        assert_eq!(mime("reader.wasm"), "application/wasm");
        Ok(())
    }
    #[test]
    fn no_authority_or_native_files() -> Result<()> {
        let site = Site {
            ide: PathBuf::from("."),
            host: HOST.into(),
            tests: false,
            providers: ProviderPolicy::new(None, false)?,
            sources: site_sources(
                "export const siteSources = [\n // modules\n \"index.html\", \"desk.mjs\",\n];",
            )?,
        };
        for key in [
            "bin/psicl",
            "bin/vault.wasm",
            "deploy",
            "source-setup.json",
            "ai/propose",
            "test-page.html",
            "test-chain.mjs",
            "test-runner.mjs",
            "test-bundle-worker.mjs",
        ] {
            assert!(site.content(key).is_none());
        }
        assert_eq!(site.content("target.json").unwrap().1, b"null\n");
        Ok(())
    }
}
