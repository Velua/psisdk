//! Local, read-only service requests. The page supplies the route and its
//! broker determines the visitor. No arbitrary Action enters this interface.
use super::{hex, msg, Replay, Result};
use psibase::{
    account,
    services::sites::service::{SiteConfigRow, SitesContentRow},
    AccountNumber, Action, DbId, HttpHeader, HttpReply, HttpRequest, MethodNumber,
    SignedTransaction,
};
use psinode_native::{
    block_context::BlockContext, db_mode::DbMode, transaction_context::TransactionContext,
};
use psio::graphql::{self, service::Published};
use serde_json::{json, Value};
use std::rc::Rc;

const MAX_GRAPHQL: usize = 64 << 10;
const SITES: AccountNumber = account!("sites");
const HTTP: AccountNumber = account!("http");
const XHTTP: AccountNumber = account!("x-http");

fn read(
    bc: &Rc<BlockContext>,
    sender: AccountNumber,
    service: AccountNumber,
    method: &str,
    args: Vec<u8>,
) -> Result<Vec<u8>> {
    let mut mode = DbMode::rpc();
    mode.sockets = false;
    let tc = TransactionContext::new(bc, Rc::new(SignedTransaction::default()), mode);
    tc.browser_read(Action {
        sender,
        service,
        method: MethodNumber::from_name(method),
        rawData: args,
    })
    .map_err(msg)
}

// These read-only Common API routes are shared across all app origins.
// The account-exists endpoint receives just the name supplied in its URL.
pub(super) fn common(bc: &Rc<BlockContext>, path: &str) -> Result<HttpReply> {
    let request = HttpRequest {
        host: "common-api.localhost".into(),
        method: "GET".into(),
        target: path.into(),
        contentType: String::new(),
        headers: Vec::new(),
        body: Vec::new(),
    };
    let bytes = read(
        bc,
        HTTP,
        account!("common-api"),
        "serveSys",
        psio::to_pssz(&(request,)),
    )?;
    psio::from_pssz::<Option<HttpReply>>(&bytes)
        .map_err(msg)?
        .ok_or("No Common API response".into())
}

fn name(s: &str) -> Result<AccountNumber> {
    let account = AccountNumber::from_exact(s).map_err(msg)?;
    if account == AccountNumber::default()
        || account.is_subaccount()
        || s.starts_with("x-")
        || !s
            .as_bytes()
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
    {
        return Err("Invalid local query account".into());
    }
    Ok(account)
}

// Read-only data routes. Only the platform's fixed query endpoints accept
// POST. All other guest endpoints must be paths on the registered account,
// never a node command or a second proxy. Keep canonical URL-encoded names
// but reject encoded separators, dot segments and ambiguous double decodes.
fn data_path(target: &str) -> bool {
    let path = target.split_once('?').map_or(target, |x| x.0);
    if !path.starts_with('/')
        || path.contains("//")
        || target
            .bytes()
            .any(|b| !(33..=126).contains(&b) || matches!(b, b'#' | b'\\'))
    {
        return false;
    }
    let mut parts = path[1..].split('/');
    let prefix = parts.next().unwrap_or("");
    if prefix.is_empty()
        || matches!(
            prefix,
            "common"
                | "native"
                | "_node"
                | "proxy"
                | "login"
                | "push_transaction"
                | "sandbox"
                | ".well-known"
                | "events"
                | "sync"
        )
    {
        return false;
    }
    for segment in std::iter::once(prefix).chain(parts) {
        if matches!(segment, "." | "..") {
            return false;
        }
        let mut raw = segment.as_bytes().iter().copied();
        while let Some(byte) = raw.next() {
            if byte != b'%' {
                continue;
            }
            let Some(hi) = raw.next().and_then(|b| (b as char).to_digit(16)) else {
                return false;
            };
            let Some(lo) = raw.next().and_then(|b| (b as char).to_digit(16)) else {
                return false;
            };
            // The standard URL parser need never escape an ASCII letter,
            // digit or underscore in these names. In particular no encoded
            // spelling of a reserved route should reach guest code.
            if !matches!(
                (hi << 4) | lo,
                32 | 34 | 39 | 60 | 62 | 96 | 123 | 125 | 128..=255
            ) {
                return false;
            }
        }
    }
    true
}

// Mirror HttpServerRequest.hpp for proxied bytes. Never apply a guest's
// cookies, location, cross-origin policy, or active content on another
// application's origin. Only a browser image request can consume an SVG
// there. The broker obtains that bit from Request.destination.
fn safe_data(reply: &mut HttpReply, proxied: bool, picture: bool) -> Result<Value> {
    if !(200..=599).contains(&reply.status)
        || reply.contentType.bytes().any(|b| !(32..=126).contains(&b))
    {
        return Err("Invalid local reply".into());
    }
    let mime = reply
        .contentType
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let mime = mime.as_str();
    let accepted = matches!(
        mime,
        "application/json"
            | "application/octet-stream"
            | "application/zip"
            | "image/avif"
            | "image/gif"
            | "image/jpeg"
            | "image/png"
            | "image/webp"
            | "image/x-icon"
            | "text/plain"
    ) || (mime == "image/svg+xml" && (!proxied || picture))
        || (!proxied && mime == "application/wasm");
    let mut headers = json!({});
    for name in [
        "ETag",
        "Cache-Control",
        "Content-Security-Policy",
        "X-Content-Type-Options",
    ] {
        if let Some(header) = reply.headers.iter().find(|h| h.matches(name)) {
            let value = header.value.to_str().map_err(msg)?;
            if value.bytes().any(|b| !(32..=126).contains(&b)) {
                return Err("Invalid local response header".into());
            }
            headers[name] = json!(value);
        }
    }
    // The local broker is a data endpoint. Executable pages and scripts
    // must go through the verified static-site path and its own CSP.
    if (300..400).contains(&reply.status) && reply.status != 304
        || reply
            .headers
            .iter()
            .any(|h| h.matches("X-Psibase-Send-Rows") || h.matches("Content-Encoding"))
    {
        *reply = refusal(502);
        headers = json!({});
    } else if !accepted && !reply.body.is_empty() {
        if reply.status >= 400 {
            reply.contentType = "text/plain".into()
        } else {
            *reply = refusal(403);
            headers = json!({});
        }
    } else if matches!(mime, "application/zip" | "application/octet-stream") && proxied {
        headers["Content-Disposition"] = json!("attachment");
    } else if mime == "image/svg+xml" && proxied {
        headers["Vary"] = json!("Sec-Fetch-Dest");
    }
    headers["X-Content-Type-Options"] = json!("nosniff");
    if proxied
        || !headers["Content-Security-Policy"]
            .as_str()
            .is_some_and(|csp| csp.starts_with("sandbox; default-src 'none'"))
    {
        headers["Content-Security-Policy"] = json!("sandbox; default-src 'none'");
    }
    Ok(headers)
}

fn refusal(status: u16) -> HttpReply {
    HttpReply {
        status,
        contentType: "application/json".into(),
        body: br#"{"error":"Only data responses are supported here"}"#.to_vec(),
        headers: vec![],
    }
}

pub(super) fn serve(
    r: &Replay,
    fork: Option<&super::sandbox::Fork>,
    cache: Option<&psinode_native::db::ConstRevisionPtr>,
    input: &[u8],
) -> Result<Vec<u8>> {
    if input.len() < 4 || input.len() > (4 << 20) {
        return Err("Invalid query envelope".into());
    }
    let n = u32::from_le_bytes(input[..4].try_into().unwrap()) as usize;
    if n > 4096 || n > input.len() - 4 {
        return Err("Invalid query metadata".into());
    }
    let spec: Value = serde_json::from_slice(&input[4..4 + n]).map_err(msg)?;
    let raw = spec["account"]
        .as_str()
        .ok_or("Missing local query account")?;
    let account = name(raw)?;
    let user = match &spec["user"] {
        Value::Null => None,
        Value::String(s) => Some(name(s)?),
        _ => return Err("Invalid visitor".into()),
    };
    let target = spec["target"].as_str().ok_or("Missing query target")?;
    let target = if target.starts_with("/pql-schema?") {
        "/pql-schema"
    } else {
        target
    };
    let method = spec["method"].as_str().ok_or("Missing request method")?;
    let shared = method == "GET"
        && (matches!(
            target,
            "/common/checkers" | "/common/tapos/head" | "/common/chainid"
        ) || target.starts_with("/common/account-exists?name="));
    let via = match &spec["via"] {
        Value::Null => None,
        Value::String(v) => {
            name(v)?;
            Some(v.as_str())
        }
        _ => return Err("Invalid proxy account".into()),
    };
    let get = method == "GET";
    let mut headers = Vec::new();
    if let Some(origin) = via {
        if shared {
            return Err("Unsupported proxy route".into());
        }
        headers.push(HttpHeader::new("X-Psibase-Via", origin));
    }
    if get {
        if let Some(tag) = spec["ifNoneMatch"].as_str() {
            if tag.bytes().any(|b| !(32..=126).contains(&b)) {
                return Err("Invalid If-None-Match header".into());
            }
            headers.push(HttpHeader::new("If-None-Match", tag));
        }
    }
    if !(shared
        || (get && data_path(target))
        || (method == "POST" && matches!(target, "/pql" | "/graphql")))
    {
        return Err("Unsupported local query route".into());
    }
    let body = &input[4 + n..];
    if method == "GET" && !body.is_empty() {
        return Err("Unexpected query body".into());
    }
    let (head, height, id) = if let Some(f) = fork {
        (f.head.clone(), f.signing.headNum, &f.signing.refBlockId)
    } else {
        (
            cache
                .cloned()
                .unwrap_or_else(|| r.system.shared_database.get_head()),
            r.height,
            r.prev.block_id(),
        )
    };
    let bc = BlockContext::new(&r.system, head, r.writer.clone(), true).map_err(msg)?;
    bc.start(None, AccountNumber::default(), 0, 0)
        .map_err(msg)?;
    let mut compiled = false;
    let mut reply = if shared {
        if let Some(fork) = fork.filter(|_| target == "/common/tapos/head") {
            // The most recent finalized reference may precede this fork.
            // Sandbox signatures must name the private block itself.
            HttpReply {
                status: 200,
                contentType: "application/octet-stream".into(),
                headers: vec![],
                body: psio::to_pssz(&fork.signing),
            }
        } else {
            common(&bc, target)?
        }
    } else {
        let result = read(&bc, XHTTP, HTTP, "getServer", psio::to_pssz(&(account,)))?;
        let server = psio::from_pssz::<Option<AccountNumber>>(&result).map_err(msg)?;
        let send =
            |server: AccountNumber, path: &str, bytes: Vec<u8>| -> Result<Option<HttpReply>> {
                if server.to_string().starts_with("x-") {
                    return Err("Invalid query service".into());
                }
                let mut headers = headers.clone();
                // Ask Sites to decode verified content with the chain's
                // decompressor. Encoded replies remain disallowed here.
                if server == SITES && get {
                    headers.push(HttpHeader::new("Accept-Encoding", "identity"));
                }
                let request = HttpRequest {
                    host: format!("{raw}.localhost"),
                    method: if path == "/pql-schema" || get {
                        "GET"
                    } else {
                        "POST"
                    }
                    .into(),
                    target: path.into(),
                    contentType: match path {
                        _ if get => "",
                        "/pql-schema" => "",
                        "/pql" => "application/octet-stream",
                        _ => spec["contentType"]
                            .as_str()
                            .unwrap_or("application/graphql"),
                    }
                    .to_string(),
                    headers,
                    body: bytes,
                };
                let visitor = if via.is_some() { None } else { user };
                let ret = read(
                    &bc,
                    HTTP,
                    server,
                    "serveSys",
                    psio::to_pssz(&(request, None::<i32>, visitor)),
                )?;
                psio::from_pssz::<Option<HttpReply>>(&ret).map_err(msg)
            };
        let fetch = |path: &str, bytes: Vec<u8>| -> Result<Option<HttpReply>> {
            if let Some(registered) = server {
                let answer = send(registered, path, bytes)?;
                if answer.is_some() || registered == SITES {
                    return Ok(answer);
                }
            }
            // HttpServer falls through to Sites only if the registered
            // service did not answer. Its own 404 is final. Keep this
            // fallback for GET data, never for a query schema probe.
            if get
                && path != "/pql-schema"
                && bc
                    .db
                    .kv_get::<psibase::CodeRow, _>(psibase::CodeRow::DB, &psibase::code_key(SITES))
                    .map_err(msg)?
                    .is_some_and(|code| code.codeHash != [0; 32])
            {
                return send(SITES, path, Vec::new());
            }
            Ok(None)
        };
        // Some services also use this URL with their own media types.
        // Those requests must reach serveSys unchanged.
        let media = spec["contentType"]
            .as_str()
            .unwrap_or("application/graphql")
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        if method == "POST"
            && target == "/graphql"
            && matches!(
                media.as_str(),
                "" | "application/graphql" | "application/json"
            )
        {
            // Text clients use the same schema published by this revision and
            // run the resulting PQL in the very same guest as binary clients.
            match fetch("/pql-schema", vec![])? {
                Some(schema)
                    if schema.status == 200 && schema.contentType == "application/octet-stream" =>
                {
                    let answer = compile(&schema.body, body, |bytes| {
                        compiled = true;
                        let res = fetch("/pql", bytes)?.ok_or("No local PQL response")?;
                        if res.status != 200 {
                            return Err(format!("PQL request failed ({})", res.status));
                        }
                        Ok(res.body)
                    });
                    if let Err(message) = &answer {
                        if message.starts_with("Missing verified chunk ") {
                            return Err(message.clone());
                        }
                    }
                    // A service can publish PQL for part of its schema while
                    // serving the rest through its text handler. Only retry
                    // before dispatch. Never retry a refused or failed PQL
                    // execution, or exceed the text compilation limit.
                    let fallback = if !compiled && body.len() <= MAX_GRAPHQL {
                        fetch(target, body.to_vec())?
                    } else {
                        None
                    };
                    fallback.unwrap_or_else(|| {
                        let json = answer.unwrap_or_else(|message| {
                            json!({"errors":[{"message":message}]}).to_string()
                        });
                        HttpReply {
                            status: 200,
                            contentType: "application/json".into(),
                            headers: Vec::new(),
                            body: json.into_bytes(),
                        }
                    })
                }
                _ => fetch(target, body.to_vec())?.unwrap_or_else(not_found),
            }
        } else {
            fetch(target, body.to_vec())?.unwrap_or_else(not_found)
        }
    };
    let headers = safe_data(
        &mut reply,
        via.is_some(),
        spec["picture"].as_bool() == Some(true),
    )?;
    let mut metadata = json!({"status":reply.status,"contentType":reply.contentType,
        "compiled":compiled,"height":height,"id":hex(id), "sandbox":fork.is_some()});
    metadata["headers"] = headers;
    let metadata = serde_json::to_vec(&metadata).map_err(msg)?;
    let mut result = Vec::with_capacity(4 + metadata.len() + reply.body.len());
    result.extend((metadata.len() as u32).to_le_bytes());
    result.extend(metadata);
    result.extend(reply.body);
    Ok(result)
}

// Compile against this query service's current published PSSZ schema, not
// a hard-coded list of accounts or a manually reproduced response shape.
fn compile(
    schema: &[u8],
    body: &[u8],
    run: impl FnOnce(Vec<u8>) -> Result<Vec<u8>>,
) -> Result<String> {
    if body.len() > MAX_GRAPHQL {
        return Err("GraphQL request exceeds 64 KiB".into());
    }
    let schema = Published::from_bytes(schema).map_err(msg)?.schema;
    let mut text = std::str::from_utf8(body).map_err(msg)?;
    let mut operation = None;
    let mut variables = graphql::Variables::default();
    let args = serde_json::from_str::<Value>(text).ok();
    if let Some(obj) = &args {
        text = obj["query"].as_str().ok_or("Missing query")?;
        operation = obj["operationName"].as_str();
        if !obj["variables"].is_null() {
            variables = graphql::variables_from_json(&obj["variables"].to_string())?;
        }
    }
    let handlers = psibase::schema_handlers();
    let q = graphql::Query::new(&schema, text, operation, &variables, Some(&handlers))
        .map_err(|e| e.message)?;
    let reply = run(graphql::service::request(&q).map_err(msg)?)?;
    q.response_json(&schema, Some(&handlers), &reply)
        .map_err(msg)
}

fn not_found() -> HttpReply {
    HttpReply {
        status: 404,
        contentType: "text/plain".into(),
        headers: Vec::new(),
        body: b"Not found".to_vec(),
    }
}

// Use the native snapshot loader's exact Bytes ↔ Files-row check. Only a
// locally materialized write-only leaf is added, never an objective row.
pub(super) fn mount_chunk(
    r: &Replay,
    head: Option<&psinode_native::db::ConstRevisionPtr>,
    bytes: &[u8],
) -> Result<(psinode_native::db::ConstRevisionPtr, Vec<u8>)> {
    use psibase::files_format::{stored_chunk, Cid, CHUNK};
    use psinode_native::fork_db::{check_named_write_only_row, replicated_bytes_db};
    if bytes.len() > CHUNK {
        return Err("Oversize Files leaf".into());
    }
    let hash = psibase::sha256(bytes);
    let key = stored_chunk::data_key(account!("ipfs").value, &hash);
    let base = head
        .cloned()
        .unwrap_or_else(|| r.system.shared_database.get_head());
    let db = psinode_native::db::Database::new(r.system.shared_database.clone(), base);
    let _session = db.start_write(r.writer.clone()).map_err(msg)?;
    check_named_write_only_row(&db, &key, bytes).map_err(msg)?;
    db.kv_put_raw(replicated_bytes_db(), &key, bytes)
        .map_err(msg)?;
    let cached = db.get_modified_revision().map_err(msg)?;
    let reply = serde_json::to_vec(&json!({"cid":Cid::raw(hash).to_string(),"bytes":bytes.len()}))
        .map_err(msg)?;
    Ok((cached, reply))
}
// A registered app server may return data, never executable source here.
// The legacy path is anchored in Sites' own authenticated content table.
pub(super) fn legacy_document(
    db: &psinode_native::db::Database,
    account: AccountNumber,
) -> Result<bool> {
    let row: Option<SitesContentRow> = db
        .kv_get(DbId::Service, &(SITES, 0u16, 0u8, account, "/index.html"))
        .map_err(msg)?;
    Ok(row.is_some_and(|r| {
        r.account == account
            && r.path.0 == b"/index.html"
            && r.contentType
                .split(';')
                .next()
                .is_some_and(|s| s.trim().eq_ignore_ascii_case("text/html"))
    }))
}

// The browser host supplies a DNS suffix (plus an optional development
// port), never a URL or a CSP fragment.
fn site_root(root: &str) -> bool {
    let host = match root.split_once(':') {
        None => root,
        Some((host, port))
            if port.bytes().all(|b| b.is_ascii_digit())
                && port.parse::<u16>().is_ok_and(|n| n > 0) =>
        {
            host
        }
        Some(_) => return false,
    };
    host.len() <= 253
        && host.split('.').all(|part| {
            (1..=63).contains(&part.len())
                && !part.starts_with('-')
                && !part.ends_with('-')
                && part
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
}

// Read only the verified base revision, like op 44. Do not dispatch this
// through getServer, use the visitor's credentials, or follow a Sites proxy.
// A site's configuration and its content belong to the same revision.
pub(super) fn legacy_site(r: &Replay, input: &[u8]) -> Result<Vec<u8>> {
    if input.len() > 4096 {
        return Err("Site request too large".into());
    }
    let spec: Value = serde_json::from_slice(input).map_err(msg)?;
    let raw = spec["account"].as_str().ok_or("Missing site account")?;
    let account = name(raw)?;
    let path = spec["path"].as_str().ok_or("Missing site path")?;
    let root = spec["root"].as_str().ok_or("Missing site root")?;
    if spec.as_object().map(|obj| obj.len()) != Some(3)
        || !site_root(root)
        || path.contains('?')
        || !(path == "/" || data_path(path))
    {
        return Err("Invalid static Sites request".into());
    }
    let response = |status: u16, mime: &str, policy: &str, body: Vec<u8>| -> Result<Vec<u8>> {
        let mut headers = json!({"X-Content-Type-Options":"nosniff","Cache-Control":"no-store"});
        if !policy.is_empty() {
            headers["Content-Security-Policy"] = json!(policy);
        }
        let meta = serde_json::to_vec(&json!({
            "source":"sites","status":status,"contentType":mime,"policy":policy,
            "headers":headers,"height":r.height,"id":hex(r.prev.block_id())
        }))
        .map_err(msg)?;
        let mut out = Vec::with_capacity(4 + meta.len() + body.len());
        out.extend((meta.len() as u32).to_le_bytes());
        out.extend(meta);
        out.extend(body);
        Ok(out)
    };
    let missing = || response(404, "text/plain", "", Vec::new());
    let head = r.system.shared_database.get_head();
    let bc = BlockContext::new(&r.system, head, r.writer.clone(), true).map_err(msg)?;
    bc.start(None, AccountNumber::default(), 0, 0)
        .map_err(msg)?;
    if !legacy_document(&bc.db, account)? {
        return missing();
    }

    // getProps resolves index and SPA paths. Only a row owned by this
    // account can supply active bytes on its origin. This also excludes
    // the Sites service's own dynamic endpoints and default error page.
    let raw_props = read(
        &bc,
        HTTP,
        SITES,
        "getProps",
        psio::to_pssz(&(account, path.to_owned())),
    )?;
    let Some(props) = psio::from_pssz::<Option<SitesContentRow>>(&raw_props)
        .map_err(msg)?
        .filter(|row| row.account == account)
    else {
        return missing();
    };
    let request = HttpRequest {
        host: format!("{raw}.localhost"),
        method: "GET".into(),
        target: path.into(),
        contentType: String::new(),
        headers: vec![HttpHeader::new("Accept-Encoding", "br, identity")],
        body: Vec::new(),
    };
    let ret = read(
        &bc,
        HTTP,
        SITES,
        "serveSys",
        psio::to_pssz(&(request, None::<i32>)),
    )?;
    let Some(reply) = psio::from_pssz::<Option<HttpReply>>(&ret).map_err(msg)? else {
        return missing();
    };
    let header = |name: &str| {
        reply
            .headers
            .iter()
            .find(|h| h.matches(name))
            .and_then(|h| h.value.to_str().ok())
    };
    if reply.status != 200
        || reply.contentType != props.contentType
        || !reply.contentType.bytes().all(|b| (32..=126).contains(&b))
        || header("Content-Encoding") != props.contentEncoding.as_deref()
        || psibase::sha256(&reply.body) != props.contentHash
    {
        return Err("Sites content does not match its deployment".into());
    }

    // XHttp on this read-only node reports localhost. Preserve the original
    // policy (including literal localhost sources) and expand only {{root}}.
    let native = header("Content-Security-Policy").ok_or("Missing Sites policy")?;
    let config: Option<SiteConfigRow> = bc
        .db
        .kv_get(DbId::Service, &(SITES, 1u16, 0u8, account))
        .map_err(msg)?;
    let policy = match props.csp.or_else(|| config.and_then(|c| c.globalCsp)) {
        Some(template) if template.replace("{{root}}", "localhost") == native => {
            template.replace("{{root}}", root)
        }
        Some(_) => return Err("Sites policy disagrees with deployment".into()),
        // The platform default restricts frame-ancestors to self. Never
        // make a default-denied page embeddable to get it to render.
        None => native.replace(".localhost", &format!(".{root}")),
    };
    if policy.trim().is_empty() || !policy.bytes().all(|b| (32..=126).contains(&b)) {
        return Err("Invalid Sites policy".into());
    }
    let body = match props.contentEncoding.as_deref() {
        None => reply.body,
        Some("br") => {
            let data = read(
                &bc,
                HTTP,
                SITES,
                "getData",
                psio::to_pssz(&(account, path.to_owned(), true)),
            )?;
            psio::from_pssz::<Vec<u8>>(&data).map_err(msg)?
        }
        _ => return Err("Unsupported Sites encoding".into()),
    };
    response(200, &reply.contentType, &policy, body)
}
