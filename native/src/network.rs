//! App Store / Files reads and explicit, separately authorized
//! publication. The pinned PsiDE codecs implement PQL, CID validation and
//! interface checks. They return requests as data and never receive a socket,
//! filesystem path or signing capability.
mod publish;
pub(crate) mod sdk;
mod session;
pub(crate) use publish::deploy;

use crate::{
    files::{self, Tree},
    vm::Vm,
};
use anyhow::{Context, Result, bail, ensure};
use reqwest::{Url, blocking::Client, redirect::Policy};
use reqwest::{
    dns::{Name, Resolve, Resolving},
    header::{AUTHORIZATION, HeaderValue},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{env, fs, io::Read, path::Path, thread, time::Duration};

fn account_name(name: &str) -> bool {
    name.len() <= 24
        && name.split('-').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        })
}

fn origin_url(origin: &str) -> Result<Url> {
    let authority = origin
        .strip_prefix("https://")
        .or_else(|| origin.strip_prefix("http://"))
        .context("Use an explicit HTTPS network origin")?;
    ensure!(
        authority
            .trim_end_matches('/')
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".:-".contains(&b))
            && !authority.ends_with("//"),
        "Use a network origin without paths or credentials"
    );
    let url = Url::parse(origin)?;
    let name = url
        .domain()
        .context("Use the network domain with service subdomains")?;
    ensure!(
        name.split('.').all(|label| !label.is_empty()
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label.len() <= 63),
        "Invalid network name"
    );
    ensure!(
        url.scheme() == "https" || name == "localhost" || name.ends_with(".localhost"),
        "Use HTTPS outside localhost"
    );
    Ok(url)
}

fn bounded(reader: impl Read, max: usize) -> Result<Vec<u8>> {
    let mut data = vec![];
    reader.take(max as u64 + 1).read_to_end(&mut data)?;
    ensure!(data.len() <= max, "Oversized network response");
    Ok(data)
}

// Browsers resolve *.localhost to loopback even on machines whose resolver
// doesn't implement it. Never send those names to a public DNS server.
struct Loopback;
impl Resolve for Loopback {
    fn resolve(&self, _: Name) -> Resolving {
        use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
        let addresses = [
            SocketAddr::from((Ipv4Addr::LOCALHOST, 0)),
            SocketAddr::from((Ipv6Addr::LOCALHOST, 0)),
        ];
        Box::pin(async move { Ok(Box::new(addresses.into_iter()) as reqwest::dns::Addrs) })
    }
}

struct Public {
    origin: Url,
    client: Client,
    login: Option<HeaderValue>,
}

impl Public {
    fn new(origin: &str, ca: Option<&Path>, proxy: Option<&str>) -> Result<Self> {
        let origin = origin_url(origin)?;
        let mut builder = Client::builder()
            .redirect(Policy::none())
            .no_proxy()
            .connect_timeout(Duration::from_secs(12))
            .timeout(Duration::from_secs(45));
        if proxy.is_none()
            && origin
                .domain()
                .is_some_and(|h| h == "localhost" || h.ends_with(".localhost"))
        {
            builder = builder.dns_resolver(std::sync::Arc::new(Loopback));
        }
        let custom = env::var_os("PSIDK_CA");
        if let Some(path) = ca.or_else(|| custom.as_deref().map(Path::new)) {
            let pem = bounded(
                fs::File::open(path).context("Open network CA file")?,
                1 << 20,
            )?;
            builder = builder.add_root_certificate(reqwest::Certificate::from_pem(&pem)?);
        }
        if let Some(proxy) = proxy {
            if let Some(socket) = proxy.strip_prefix("unix:") {
                ensure!(
                    Path::new(socket).is_absolute()
                        && !socket.contains(['?', '#', '%', '\\'])
                        && !socket.chars().any(|c| c.is_control() || c.is_whitespace()),
                    "Use unix:/absolute/socket"
                );
                builder = builder.unix_socket(socket.to_owned());
            } else {
                builder = builder.proxy(reqwest::Proxy::all(origin_url(proxy)?)?);
            }
        }
        Ok(Self {
            origin,
            client: builder.build()?,
            login: None,
        })
    }

    fn use_login(&mut self) -> Result<()> {
        ensure!(
            self.origin.scheme() == "https",
            "--use-login requires HTTPS"
        );
        let raw = env::var("PSIBASE_TOKEN").context("Set PSIBASE_TOKEN from psibase login")?;
        self.bearer(&raw)
    }

    fn bearer(&mut self, raw: &str) -> Result<()> {
        ensure!(self.origin.scheme() == "https", "Login requires HTTPS");
        let raw = raw.trim();
        let token = match raw.split_once(' ') {
            Some((scheme, value)) if scheme.eq_ignore_ascii_case("bearer") => value.trim_start(),
            _ => raw,
        };
        ensure!(
            !token.is_empty() && !token.chars().any(char::is_whitespace),
            "Invalid PSIBASE_TOKEN"
        );
        let mut header =
            HeaderValue::from_str(&format!("Bearer {token}")).context("Invalid PSIBASE_TOKEN")?;
        header.set_sensitive(true);
        self.login = Some(header);
        Ok(())
    }

    fn request(
        &self,
        account: &str,
        path: &str,
        content: Option<&str>,
        bytes: Vec<u8>,
        limit: usize,
    ) -> Result<(u16, Vec<u8>)> {
        ensure!(account_name(account), "Invalid public account");
        let mut base = self.origin.clone();
        base.set_host(Some(&format!(
            "{account}.{}",
            self.origin.domain().unwrap()
        )))?;
        let url = base.join(path)?;
        ensure!(
            url.origin() == base.origin()
                && path.starts_with('/')
                && !path.starts_with("//")
                && !path.contains(['#', '\\'])
                && path.len() <= 2048
                && !path.chars().any(char::is_control),
            "Invalid public request path"
        );
        let max = match (account, url.path(), content) {
            ("transact", "/common/chainid", None)
            | (
                "pside",
                "/sdk/web.lock" | "/sdk/rust.lock" | "/sdk/cpp.lock" | "/sdk/cargo.lock"
                | "/sdk/self.lock",
                None,
            ) => 4096,
            ("ipfs", p, None) if p.starts_with("/ipfs/") => 512 << 20,
            ("packages", "/schema", None) => 4 << 20,
            (_, "/pql-schema", None) => 2 << 20,
            ("appstore" | "ipfs", "/pql", Some("application/octet-stream"))
            | ("appstore" | "ipfs", "/graphql", Some("application/graphql")) => 2 << 20,
            _ => bail!("Unexpected public read endpoint"),
        };
        ensure!(
            limit <= max && bytes.len() <= 1 << 20,
            "Public request exceeded limit"
        );
        let request = if let Some(content) = content {
            self.client
                .post(url)
                .header("Content-Type", content)
                .body(bytes)
        } else {
            ensure!(bytes.is_empty(), "Unexpected public request body");
            self.client.get(url)
        };
        // The authority was constructed here, from the chosen network and
        // a validated service label. No redirects and no arbitrary headers.
        let request = if let Some(login) = &self.login {
            request.header(AUTHORIZATION, login)
        } else {
            request
        };
        let reply = request
            .header("Cache-Control", "no-store")
            .header("Accept-Encoding", "identity")
            .send()?;
        let status = reply.status().as_u16();
        if status != 200 {
            return Ok((status, vec![]));
        }
        // Transport compression is separate from a stored .br asset, whose
        // exact compressed bytes must still be hashed against its file CID.
        let encoding = reply
            .headers()
            .get("Content-Encoding")
            .map(|v| v.to_str())
            .transpose()?
            .unwrap_or("identity");
        let data = if encoding.eq_ignore_ascii_case("br") {
            let compressed = bounded(reply, limit + 65536)?;
            bounded(
                brotli_decompressor::Decompressor::new(compressed.as_slice(), 32 << 10),
                limit,
            )?
        } else {
            ensure!(
                encoding.eq_ignore_ascii_case("identity"),
                "Unsupported transport encoding"
            );
            bounded(reply, limit)?
        };
        Ok((status, data))
    }
}

#[derive(Deserialize)]
struct Request {
    id: String,
    url: String,
    limit: usize,
    #[serde(rename = "type")]
    content: Option<String>,
}

impl Request {
    fn send(self, public: &Public, body: Vec<u8>) -> Result<(String, u16, Vec<u8>)> {
        let (account, path) = self
            .url
            .strip_prefix("https://")
            .and_then(|text| text.split_once(".network.invalid"))
            .context("Unexpected network origin")?;
        let (status, data) =
            public.request(account, path, self.content.as_deref(), body, self.limit)?;
        check_login(account, status)?;
        Ok((self.id, status, data))
    }
}

// Preserve independent file fetches and the browser's look-ahead on pinned
// dependencies. A network reply can only resume an existing codec request.
fn reader(ide: &Path, public: &Public, mut args: Value, mut files: Tree) -> Result<(Value, Tree)> {
    let mut vm = Vm::new(ide)?;
    let (mut count, mut bytes) = (0usize, 0usize);
    loop {
        let (mut result, mut out) = vm.call("network", args, files)?;
        if !result["requests"].is_array() {
            return Ok((result, out));
        }
        let requests: Vec<Request> = serde_json::from_value(result["requests"].take())?;
        count += requests.len();
        ensure!(
            (1..=6).contains(&requests.len()) && count <= 20000,
            "Too many public requests"
        );
        let batch = thread::scope(|scope| {
            let workers = requests
                .into_iter()
                .map(|request| {
                    let body = out.remove(&request.id).unwrap_or_default();
                    scope.spawn(move || request.send(public, body))
                })
                .collect::<Vec<_>>();
            workers
                .into_iter()
                .map(|w| {
                    w.join()
                        .map_err(|_| anyhow::anyhow!("Public read failed"))?
                })
                .collect::<Result<Vec<_>>>()
        })?;
        let mut replies = vec![];
        files = Tree::new();
        for (id, status, data) in batch {
            bytes += data.len();
            ensure!(
                bytes <= 768 << 20,
                "Public transfer exceeded total byte limit"
            );
            replies.push(json!({"id":id,"status":status}));
            files.insert(id, data);
        }
        args = json!({"op":"resume","replies":replies});
    }
}

#[derive(Debug)]
struct SignInRequired(String);
impl std::fmt::Display for SignInRequired {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "@{} requires sign-in (HTTP 401)", self.0)
    }
}
impl std::error::Error for SignInRequired {}

fn check_login(app: &str, status: u16) -> Result<()> {
    if status == 401 {
        return Err(SignInRequired(app.to_owned()).into());
    }
    ensure!(
        status != 403,
        "@{app} denied access (HTTP 403). Check account permissions"
    );
    Ok(())
}

fn read_release(ide: &Path, account: &str, public: &Public) -> Result<(Tree, String)> {
    let (result, tree) = reader(
        ide,
        public,
        json!({"op":"store","account":account}),
        Tree::new(),
    )?;
    let cid = result["cid"]
        .as_str()
        .context("Missing App Store version")?;
    ensure!(!tree.is_empty(), "Empty release");
    files::validate(&tree, true)?;
    Ok((tree, cid.to_owned()))
}

pub(crate) fn catalog(ide: &Path, origin: &str) -> Result<Value> {
    let public = Public::new(origin, None, None)?;
    Ok(reader(ide, &public, json!({"op":"catalog"}), Tree::new())?.0)
}

// Only the terminal's explicit dependency command can use an active
// account. Keep model-supplied network reads on the separate path below.
pub(crate) fn dependencies(
    ide: &Path,
    opts: &crate::Options,
    options: Value,
    files: Tree,
) -> Result<(Value, Tree)> {
    session::read(opts, |public, _| {
        reader(
            ide,
            public,
            json!({"op":"project","options":options}),
            files.clone(),
        )
    })
}

pub(crate) fn project(
    ide: &Path,
    origin: &str,
    options: Value,
    files: Tree,
) -> Result<(Value, Tree)> {
    let mut public = Public::new(origin, None, None)?;
    if options["useLogin"] == true {
        public.use_login()?;
    }
    reader(
        ide,
        &public,
        json!({"op":"project","options":options}),
        files,
    )
}

pub(crate) fn fetch(ide: &Path, account: &str, origin: &str) -> Result<(Tree, String)> {
    read_release(ide, account, &Public::new(origin, None, None)?)
}

#[cfg(test)]
mod tests;
