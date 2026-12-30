//! Byte comparison and CLI report matching PsiDE's verify.mjs. Classification
//! comes from the trusted SDK's validation of the source, never from a release.
use crate::files::{Tree, fingerprint, fingerprint_entries};
use anyhow::{Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap};
use wasmparser::BinaryReader;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Meta {
    account: String,
    sdk: String,
    locked: bool,
    prebuilt: BTreeSet<String>,
    opaque: BTreeSet<String>,
    #[serde(default)]
    providers: serde_json::Map<String, Value>,
    copied: BTreeSet<String>,
    #[serde(default)]
    ships_sdk: bool,
}

impl Meta {
    fn output_kind(&self, path: &str) -> &'static str {
        if self.prebuilt.contains(path) {
            return "prebuilt";
        }
        // Self-hosted PsiDE includes tools pinned by the SDK. Locks and the
        // test-chain modules are rebuilt, even when stored compressed.
        if self.ships_sdk
            && let Some(name) = path.strip_prefix("site/sdk/")
            && !matches!(
                name.strip_suffix(".br").unwrap_or(name),
                "test-chain.wasm"
                    | "debug-service.wasm"
                    | "rust.lock"
                    | "web.lock"
                    | "cpp.lock"
                    | "cargo.lock"
                    | "self.lock"
            )
        {
            return "sdk";
        }
        if self.copied.contains(path) {
            "static"
        } else {
            "generated"
        }
    }
}

fn compare(path: &str, kind: &str, expected: Option<&Vec<u8>>, actual: Option<&Vec<u8>>) -> Value {
    let status = match (expected, actual) {
        (_, None) => "missing",
        (None, _) => "unexpected",
        (Some(a), Some(b)) if a != b => "changed",
        _ if matches!(kind, "prebuilt" | "input") => "unverified",
        _ => "match",
    };
    let mut row = json!({"path":path, "kind":kind, "status":status});
    if kind == "prebuilt" {
        row["reason"] = "Copied bytes have no independent compiler output.".into();
    }
    if kind == "input" {
        row["reason"] = "Prebuilt compiler input cannot be reconstructed by this SDK.".into();
    } else if let Some(bytes) = expected {
        row["expected"] = format!("{:x}", Sha256::digest(bytes)).into();
    }
    if let Some(bytes) = actual {
        row["bytes"] = bytes.len().into();
        row["actual"] = if status == "match" {
            row["expected"].clone()
        } else {
            format!("{:x}", Sha256::digest(bytes)).into()
        };
    }
    row
}

// Read custom sections without loading or executing the supplied module.
// Kind numbers and the size limit are defined in the pinned schema.mjs.
const SCHEMAS: [&str; 7] = [
    "service.schema.json",
    "ui-events.json",
    "node.bin",
    "node.graphql",
    "rpc.bin",
    "schema.bin",
    "schema.graphql",
];

fn embedded(wasm: &[u8]) -> Result<Vec<(&'static str, &[u8])>> {
    let mut input = BinaryReader::new(wasm, 0);
    let mut files = Vec::new();
    if input.read_bytes(8)? != b"\0asm\x01\0\0\0" {
        return Ok(files);
    }
    while !input.eof() {
        let id = input.read_u8()?;
        let start = input.current_position();
        let mut section = input.read_reader()?;
        if id != 0 || section.read_string()? != "psibase.schemas" {
            continue;
        }
        let size = section.bytes_remaining();
        ensure!(
            files.is_empty() && size <= 16 << 20,
            "Duplicate or oversized schema section"
        );
        let length = size + 16; // one-byte name length and the 15-byte name
        let uleb = |n: usize| (usize::BITS - n.leading_zeros()).div_ceil(7) as usize;
        ensure!(
            input.current_position() - start == length + uleb(length),
            "Noncanonical schema envelope"
        );
        ensure!(section.read_u8()? == 1, "Unknown schema version");
        let count = section.read_u8()? as usize;
        ensure!((1..=SCHEMAS.len()).contains(&count), "Invalid schema count");
        let mut prior = 0;
        for _ in 0..count {
            let kind = section.read_u8()? as usize;
            ensure!(kind > prior && kind <= SCHEMAS.len(), "Invalid schema kind");
            prior = kind;
            let at = section.current_position();
            let len = section.read_var_u32()? as usize;
            ensure!(
                len > 0 && section.current_position() - at == uleb(len),
                "Invalid schema length"
            );
            let name = SCHEMAS[kind - 1];
            let bytes = section.read_bytes(len)?;
            if name.ends_with(".json") {
                ensure!(
                    serde_json::from_slice::<Value>(bytes)?.is_object(),
                    "Invalid schema object"
                );
            } else if name.ends_with(".graphql") {
                ensure!(
                    !std::str::from_utf8(bytes)?.trim().is_empty(),
                    "Empty schema text"
                );
            }
            files.push((name, bytes));
        }
        ensure!(section.eof(), "Trailing schema data");
    }
    Ok(files)
}

fn sidecars(bundle: &Tree, rows: &mut [Value]) {
    let mut index: HashMap<_, _> = rows
        .iter_mut()
        .map(|row| (row["path"].as_str().unwrap().to_owned(), row))
        .collect();
    for (path, module) in bundle {
        if path.starts_with("source/") || !path.ends_with(".wasm") || !module.starts_with(b"\0asm")
        {
            continue;
        }
        let records = match embedded(module) {
            Ok(records) => records,
            Err(e) => {
                if let Some(row) = index.get_mut(path)
                    && row["status"] == "match"
                {
                    row["status"] = "unverified".into();
                    row["reason"] = format!("Cannot inspect embedded schemas: {e}").into();
                }
                continue;
            }
        };
        let dir = &path[..path.rfind('/').map_or(0, |i| i + 1)];
        for (name, expected) in records {
            let mut key = format!("{dir}{name}");
            let adjacent = format!("{}.schema.json", path.trim_end_matches(".wasm"));
            let mapped =
                name == "service.schema.json" && dir == "server/" && bundle.contains_key(&adjacent);
            if mapped {
                key = adjacent;
            }
            if let (Some(row), Some(actual)) = (index.get_mut(&key), bundle.get(&key)) {
                row["embeddedIn"] = path.as_str().into();
                // Psibase publishes the raw service schema next to the Wasm.
                // SDK custom sections can include extra reflection metadata.
                let same_schema = mapped
                    && matches!(
                        (serde_json::from_slice::<Value>(expected), serde_json::from_slice::<Value>(actual)),
                        (Ok(record), Ok(schema)) if record.get("schema").unwrap_or(&record) == &schema
                    );
                if expected != actual && !same_schema {
                    row["status"] = "changed".into();
                    row["reason"] =
                        format!("Schema differs from the custom section in {path}").into();
                }
            }
        }
    }
}

pub fn report(bundle: &Tree, rebuilt: &Tree, meta: &Value) -> Result<Value> {
    let meta = Meta::deserialize(meta)?;
    for path in &meta.prebuilt {
        ensure!(
            rebuilt.contains_key(path) && !path.starts_with("source/"),
            "Missing prebuilt output: {path}"
        );
    }
    let mut errors = Vec::new();
    let mut rows = Vec::new();
    let keys: BTreeSet<_> = bundle.keys().chain(rebuilt.keys()).collect();
    let (snapshot, release): (Vec<_>, Vec<_>) =
        keys.into_iter().partition(|p| p.starts_with("source/"));
    let source = if snapshot.iter().any(|p| bundle.contains_key(*p)) {
        Some(fingerprint_entries(bundle.iter().filter_map(|(p, b)| {
            p.strip_prefix("source/").map(|name| (name, b.as_slice()))
        })))
    } else {
        errors.push("No source snapshot in this app folder.");
        None
    };
    if !release.iter().any(|p| bundle.contains_key(*p)) {
        errors.push("No published files to compare.");
    }

    // Compare every snapshot byte, but keep matching source out of the
    // published file counts to match the browser verification report.
    for path in &snapshot {
        let expected = rebuilt.get(*path);
        let actual = bundle.get(*path);
        if expected != actual {
            rows.push(compare(path, "snapshot", expected, actual));
        }
    }
    for path in release {
        let expected = rebuilt.get(path);
        let kind = if expected.is_none() {
            "unknown"
        } else {
            meta.output_kind(path)
        };
        rows.push(compare(path, kind, expected, bundle.get(path)));
    }
    sidecars(bundle, &mut rows);
    for input in &meta.opaque {
        let mut path = format!("source/{input}");
        if input == "index.html" && !rebuilt.contains_key(&path) {
            path = "source/ui/index.html".into();
        }
        let actual = bundle.get(&path);
        if actual == rebuilt.get(&path) {
            ensure!(actual.is_some(), "Missing compiler input: {path}");
            rows.push(compare(&path, "input", actual, actual));
        }
    }

    let count = |status: &str| rows.iter().filter(|r| r["status"] == status).count();
    let matched = count("match");
    let pending = count("unverified");
    let changed = count("changed") + count("missing") + count("unexpected");
    let generated = rows
        .iter()
        .filter(|r| r["status"] == "match" && r["kind"] == "generated")
        .count();
    let status = if changed > 0 {
        "mismatch"
    } else if !errors.is_empty() {
        "unavailable"
    } else if pending > 0 {
        "partial"
    } else {
        "verified"
    };
    let summary = if let Some(error) = errors.first() {
        (*error).to_string()
    } else if changed == 1 {
        "1 file differs from the rebuild".into()
    } else if changed > 1 {
        format!("{changed} files differ from the rebuild")
    } else if pending > 0 {
        format!("{matched} files match · {pending} inputs or outputs unverified")
    } else {
        format!("{matched} files match the rebuild")
    };
    let release_hash = fingerprint_entries(
        bundle
            .iter()
            .filter(|(p, _)| !p.starts_with("source/"))
            .map(|(p, b)| (p.as_str(), b.as_slice())),
    );
    Ok(json!({
        "account": meta.account, "sdk": meta.sdk, "locked": meta.locked,
        "providers":meta.providers, "source":source, "release":release_hash, "bundle":fingerprint(bundle),
        "files":rows, "errors":errors, "status":status, "summary":summary, "ok":status=="verified",
        "counts":{ "matched":matched,"unverified":pending,"changed":changed,"generated":generated }
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn meta() -> Value {
        json!({"account":"test","sdk":"fixture","locked":true,
            "prebuilt":[],"opaque":[],"copied":["psibase.json"]})
    }

    fn sample() -> Tree {
        Tree::from([
            ("source/main.rs".into(), b"fn main() {}".to_vec()),
            ("psibase.json".into(), b"{}".to_vec()),
            ("site/app.js".into(), vec![]),
        ])
    }

    #[test]
    fn snapshot_differences_and_all_release_paths_count() -> Result<()> {
        let rebuilt = sample();
        let ok = report(&rebuilt, &rebuilt, &meta())?;
        assert_eq!(ok["ok"], true);
        assert_eq!(
            ok["counts"],
            json!({"matched":2,"unverified":0,"changed":0,"generated":1})
        );
        assert_eq!(
            ok["source"],
            fingerprint(&Tree::from([("main.rs".into(), b"fn main() {}".to_vec())]))
        );
        assert_eq!(ok["files"][1]["bytes"], 0);
        let mut actual = rebuilt.clone();
        actual.insert("source/main.rs".into(), b"changed".to_vec());
        actual.remove("psibase.json");
        actual.insert("site/app.js".into(), vec![1]);
        actual.insert("site/extra".into(), vec![]);
        let result = report(&actual, &rebuilt, &meta())?;
        assert_eq!(result["status"], "mismatch");
        assert_eq!(result["counts"]["changed"], 4);
        let rows = &result["files"];
        assert_eq!(rows[0]["kind"], "snapshot");
        assert_eq!(rows[1]["status"], "missing");
        assert_ne!(rows[2]["actual"], rows[2]["expected"]);
        assert_eq!(rows[3]["status"], "unexpected");
        Ok(())
    }

    #[test]
    fn matching_supplier_bytes_are_not_independent_rebuilds() -> Result<()> {
        let mut tree = sample();
        tree.insert("source/thing.bin".into(), vec![1]);
        let mut info = meta();
        info["prebuilt"] = json!(["site/app.js"]);
        info["opaque"] = json!(["thing.bin"]);
        let result = report(&tree, &tree, &info)?;
        assert_eq!(result["ok"], false);
        assert_eq!(result["status"], "partial");
        assert_eq!(result["counts"]["unverified"], 2);
        assert_eq!(result["files"][1]["kind"], "prebuilt");
        assert_eq!(result["files"][2]["kind"], "input");
        assert!(result["files"][2].get("expected").is_none());
        Ok(())
    }

    #[test]
    fn compare_sidecars_against_embedded_schema() -> Result<()> {
        let mut tree = sample();
        let mut module = b"\0asm\x01\0\0\0\0\x16\x0fpsibase.schemas".to_vec();
        module.extend_from_slice(&[1, 1, 1, 2, b'{', b'}']);
        tree.insert("server/code.wasm".into(), module);
        tree.insert("server/service.schema.json".into(), b"{}".to_vec());
        let matched = report(&tree, &tree, &meta())?;
        assert_eq!(matched["ok"], true);
        assert_eq!(matched["files"][2]["embeddedIn"], "server/code.wasm");
        tree.insert("server/service.schema.json".into(), b"{ }".to_vec());
        let result = report(&tree, &tree, &meta())?;
        assert_eq!(result["status"], "mismatch");
        assert_eq!(result["files"][2]["status"], "changed");
        Ok(())
    }

    #[test]
    fn no_source_or_no_outputs_cannot_verify() -> Result<()> {
        for path in ["source/main.rs", "site/app.js"] {
            let tree = Tree::from([(path.into(), vec![])]);
            assert_eq!(report(&tree, &tree, &meta())?["status"], "unavailable");
        }
        Ok(())
    }
}
