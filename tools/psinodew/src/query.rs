//! Local, read-only service requests. The page supplies the route and its
//! broker determines the visitor. No arbitrary Action enters this interface.
use super::{hex, msg, Replay, Result};
use psibase::{
    account, AccountNumber, Action, HttpReply, HttpRequest, MethodNumber, SignedTransaction,
};
use psinode_native::{
    block_context::BlockContext, db_mode::DbMode, transaction_context::TransactionContext,
};
use psio::graphql::{self, service::Published};
use serde_json::{json, Value};
use std::rc::Rc;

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
    if !shared
        && !matches!(
            (method, target),
            ("POST", "/pql" | "/graphql") | ("GET", "/pql-schema")
        )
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
    let reply = if shared {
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
        let server = psio::from_pssz::<Option<AccountNumber>>(&result)
            .map_err(msg)?
            .ok_or("No registered query service")?;
        let fetch = |path: &str, bytes: Vec<u8>| -> Result<Option<HttpReply>> {
            let request = HttpRequest {
                host: format!("{raw}.localhost"),
                method: if path == "/pql-schema" { "GET" } else { "POST" }.into(),
                target: path.into(),
                contentType: match path {
                    "/pql-schema" => "",
                    "/pql" => "application/octet-stream",
                    _ => spec["contentType"]
                        .as_str()
                        .unwrap_or("application/graphql"),
                }
                .to_string(),
                headers: Vec::new(),
                body: bytes,
            };
            let ret = read(
                &bc,
                HTTP,
                server,
                "serveSys",
                psio::to_pssz(&(request, None::<i32>, user)),
            )?;
            psio::from_pssz::<Option<HttpReply>>(&ret).map_err(msg)
        };
        if target == "/graphql" {
            // Text clients use the same schema published by this revision and
            // run the resulting PQL in the very same guest as binary clients.
            match fetch("/pql-schema", vec![])? {
                Some(schema)
                    if schema.status == 200 && schema.contentType == "application/octet-stream" =>
                {
                    compiled = true;
                    let answer = compile(&schema.body, body, |bytes| {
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
                    let json = answer.unwrap_or_else(|message| {
                        json!({"errors":[{"message":message}]}).to_string()
                    });
                    HttpReply {
                        status: 200,
                        contentType: "application/json".into(),
                        headers: Vec::new(),
                        body: json.into_bytes(),
                    }
                }
                _ => fetch(target, body.to_vec())?.unwrap_or_else(not_found),
            }
        } else {
            fetch(target, body.to_vec())?.unwrap_or_else(not_found)
        }
    };
    let metadata = serde_json::to_vec(
        &json!({"status":reply.status,"contentType":reply.contentType,
        "compiled":compiled,"height":height,"id":hex(id), "sandbox":fork.is_some()}),
    )
    .map_err(msg)?;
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
    if body.len() > 64 << 10 {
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
