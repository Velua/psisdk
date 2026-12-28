//! A disposable Rust contract test chain. Compiled only when running tests.
//! Uses the same pinned Wasmi, services, host functions and transaction rules
//! as the browser simulator. No node, credentials or host filesystem.
#[cfg(not(feature = "live"))]
compile_error!("Enable the simulator live feature to compile the sandbox host.");
mod actions;
mod db;
mod kit;
mod meter;
mod query;
mod tester;
mod vm;
use psibase::{
    account, sha256, AccountNumber as Account, Action, ProcessTransactionArgs, Transaction,
};
use psio::{from_hex as hex, to_pssz};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use vm::{Chain, Runtime};
type R<T> = Result<T, String>;
fn err(e: impl ToString) -> String {
    e.to_string()
}
mod script {
    pub struct Install {
        pub account: String,
        pub wasm: String,
        pub sha256: String,
    }
}
#[derive(Deserialize)]
struct Reference {
    seed: Vec<(u32, String, String)>,
    clock: u32,
    #[serde(rename = "codeHashes")]
    hashes: BTreeMap<String, String>,
}

// The staging step appends the same baseline, events, and transaction helpers as the live runner.
