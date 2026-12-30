use super::*;

#[test]
fn public_read_limits_and_origins() -> Result<()> {
    for origin in [
        "http://example.com",
        "https://host/path",
        "https://user@host",
        "https://host?x",
        "https://host#x",
        "https://host/../",
        "https://123.4.5.6",
    ] {
        assert!(origin_url(origin).is_err(), "{origin}");
    }
    assert_eq!(origin_url("http://dev.localhost:8080/")?.port(), Some(8080));
    assert!(bounded(b"12345".as_slice(), 4).is_err());
    assert_eq!(bounded(b"1234".as_slice(), 4)?, b"1234");
    let target = Public::new("https://example.com", None, None)?;
    assert!(target.login.is_none());
    assert!(
        Public::new("http://localhost", None, None)?
            .use_login()
            .is_err()
    );
    for (account, path) in [
        ("github", "//other.com/path"),
        ("a.b", "/pql-schema"),
        ("appstore", "/graphql"),
        ("ipfs", "/unapproved"),
    ] {
        assert!(target.request(account, path, None, vec![], 16).is_err());
    }
    Ok(())
}

// UnixFS fixture shared with PsiDE's test/store-read.test.mjs. The App Store
// answers binary PQL and Files uses the legacy GraphQL schema fallback.
const APP: &str = "bafybeifawy2xqmppzjhaiay2aefq63c3hwm6aro7px6onnzk337njcidym";
const SITE: &str = "bafybeigq3kylpmgxapsvaz7s3kor3lwy2wgea2jei6ziqqhl7w4kjpcakq";
const SRC: &str = "bafybeigauuhinhn5kkz2e3ufnrvsxqy5zv2h2uggexfns7bi3edilrckf4";
const META: &str = "bafkreiboviemu2lyziqjbmv5onrcj3afmcyccjqrtvll4byenc7tqkrqbe";
const JS: &str = "bafkreidjeepmvxzelcjhd3g7qxoh7z65uz4nrsknfc566pzvcrg4jg6zie";
const RAW: &str = "bafkreih4hvrv666nrhkclddjsnkse7cxvoze6k3yds5jmqidbk5r2jnzpm";
const RS: &str = "bafkreifbkeovuftdf6wrwdeplrzmbzdp4dbybdfpike33lt5yy2v2gufxi";

fn sample(n: u32) -> Vec<u8> {
    (0..n)
        .map(|i| (i.wrapping_mul(2654435761) >> 24) as u8)
        .collect()
}

fn reply(head: &str, body: &[u8], schema: &[u8]) -> Result<(u16, Vec<u8>)> {
    ensure!(
        !head.contains("authorization:") && !head.contains("cookie:"),
        "Unexpected credentials"
    );
    if head.contains("host: appstore.localhost:") {
        if head.starts_with("get /pql-schema ") {
            return Ok((200, schema.to_vec()));
        }
        ensure!(
            head.starts_with("post /pql ")
                && head.contains("content-type: application/octet-stream")
        );
        let hex = |b: &[u8]| {
            b.iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>()
        };
        ensure!(
            hex(body)
                == "63c2b8f7fe0e689470010000080009000230040000810000001002000000060007007469636b657473",
            "Incorrect PQL query"
        );
        let mut out = vec![
            0, 94, 0, 0, 0, 4, 0, 0, 0, 4, 0, 0, 0, 4, 0, 0, 0, 4, 0, 0, 0, 8, 0, 0, 0, 8, 0, 0, 0,
            15, 0, 0, 0,
        ];
        out.extend_from_slice(b"tickets");
        out.extend_from_slice(APP.as_bytes());
        return Ok((200, out));
    }
    ensure!(head.contains("host: ipfs.localhost:"));
    if head.starts_with("get /pql-schema ") {
        return Ok((404, vec![]));
    }
    if head.starts_with("post /graphql ") {
        let query = std::str::from_utf8(body)?;
        let entry = |name: &str, handle: &str, kind: &str, size: usize, encoding: &str| json!({"name":name,"handle":handle,"kind":kind,"size":size,"encoding":encoding});
        let (id, entries) = if query.contains("path:\"/site/site\"") {
            (
                SITE,
                vec![
                    entry("app.js", JS, "file", 6, "br"),
                    entry("app.js.a", RAW, "file", 8, ""),
                ],
            )
        } else if query.contains("path:\"/site/source\"") {
            (SRC, vec![entry("a.rs", RS, "file", 9, "")])
        } else {
            ensure!(query.contains("path:\"/site\""));
            (
                APP,
                vec![
                    entry("psibase.json", META, "file", 21, ""),
                    entry("site", SITE, "folder", 123, ""),
                    entry("source", SRC, "folder", 61, ""),
                ],
            )
        };
        return Ok((
            200,
            serde_json::to_vec(
                &json!({"data":{"folder":{"id":id,"count":entries.len(),"entries":entries,"hasNextPage":false,"endCursor":""}}}),
            )?,
        ));
    }
    let data = match head
        .split(' ')
        .nth(1)
        .and_then(|path| path.strip_prefix("/ipfs/"))
    {
        Some(META) => br#"{"account":"tickets"}"#.to_vec(),
        Some(JS) => sample(6),
        Some(RAW) => sample(8),
        Some(RS) => sample(9),
        _ => bail!("Unexpected Files path"),
    };
    Ok((200, data))
}

#[test]
#[ignore = "requires PSIDK_HOME with the installed browser SDK"]
fn pinned_pql_and_content_addressed_reader() -> Result<()> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use std::{
        io::{BufRead, BufReader, Write},
        net::TcpListener,
        sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        },
    };
    let ide = Path::new(&env::var("PSIDK_HOME")?).join("ide");
    // Test vectors stay in the source checkout, outside the installed kit.
    let vectors = include_str!("../../../ide/test/store-read.test.mjs");
    let b64 = vectors
        .split('"')
        .find(|s| s.starts_with("H4sIA"))
        .context("Pinned PQL example")?;
    let data = STANDARD.decode(b64)?;
    let schema = bounded(flate2::read::GzDecoder::new(data.as_slice()), 2 << 20)?;
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let addr = listener.local_addr()?;
    let origin = format!("http://localhost:{}", addr.port());
    let done = Arc::new(AtomicBool::new(false));
    let stop = done.clone();
    let server = thread::spawn(move || -> Result<usize> {
        let mut listings = 0;
        for stream in listener.incoming() {
            let mut stream = stream?;
            if stop.load(Ordering::Relaxed) {
                break;
            }
            stream.set_read_timeout(Some(Duration::from_secs(5)))?;
            let mut input = BufReader::new(&stream);
            let mut header = String::new();
            while !header.ends_with("\r\n\r\n") {
                ensure!(input.read_line(&mut header)? > 0, "Truncated header");
            }
            let header = header.to_ascii_lowercase();
            listings += usize::from(header.starts_with("post /pql "));
            let len = header
                .lines()
                .find_map(|s| s.strip_prefix("content-length: "))
                .unwrap_or("0")
                .parse()?;
            let mut body = vec![0; len];
            input.read_exact(&mut body)?;
            let (status, data) = reply(&header, &body, &schema)?;
            write!(
                stream,
                "HTTP/1.1 {status} Response\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                data.len()
            )?;
            stream.write_all(&data)?;
        }
        Ok(listings)
    });
    let result = fetch(&ide, "tickets", &origin);
    done.store(true, Ordering::Relaxed);
    let _ = std::net::TcpStream::connect(addr);
    let listings = server.join().unwrap()?;
    let (files, cid) = result?;
    assert_eq!(listings, 2);
    assert_eq!(cid, APP);
    assert_eq!(files["site/app.js.br"], sample(6));
    assert_eq!(files["source/a.rs"], sample(9));
    assert_eq!(files.len(), 4);
    Ok(())
}
