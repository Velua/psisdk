//! Produce a private deterministic development chain with the real package
//! resolver, ForkDb and verifier. Replay the blocks on one independent
//! database and apply the committed deltas to another.
//!
//! The database and producer setup follows psinode-native/tests/state_deltas.rs.
//! No RPC client, live signing material or connection to a running node.
mod common;
use common::Scratch;
use psibase::{
    AccountNumber, Action, BlockTime, Checksum256, SignedBlock, SignedTransaction, Tapos,
    Transaction,
};
use psinode_native::db::{ConstRevisionPtr, Database, SharedDatabase};
use psinode_native::fork_db::{build_state_checksum, execute_block, BlockHeaderState, ForkDb};
use psinode_native::index_threads::{IndexThreads, Spawn};
use psinode_native::state_delta;
use psinode_native::state_deltas::{self, StateDeltas};
use psinode_native::system_context::SystemContext;
use psinode_native::vm_engine::WasmCache;
use psinode_storage::{DatabaseConfig, OpenMode};
use std::collections::BTreeMap;
use std::rc::Rc;

use serde_json::json;
use std::fs;

fn signed(transaction: Transaction) -> SignedTransaction {
    SignedTransaction {
        transaction: psio::pssz::Nested::new(&transaction).unwrap(),
        proofs: Vec::new(),
        subjectiveData: None,
    }
}

type State = BTreeMap<(u32, Vec<u8>), Vec<u8>>;

/// Every row of the covered databases at `revision`.
fn state_of(shared: &SharedDatabase, revision: &ConstRevisionPtr) -> State {
    let database = Database::new(shared.clone(), revision.clone());
    let _reading = database.start_read().unwrap();
    let mut state = State::new();
    for db in [psibase::DbId::Native, psibase::DbId::Service] {
        let mut key = Vec::new();
        while let Some(row) = database.kv_greater_equal_raw(db, &key, 0).unwrap() {
            key = row.key.clone();
            key.push(0);
            state.insert((state_delta::number_of(db).unwrap(), row.key), row.value);
        }
    }
    state
}

/// A node: a store, a fork database, state deltas kept as files.
struct Node {
    shared: SharedDatabase,
    system_context: Rc<SystemContext>,
    db: ForkDb,
    /// The last field: the folder is removed when the database in it has
    /// been closed (a close writes into it, and would leave it behind).
    _scratch: Scratch,
}

fn context(scratch: &Scratch, mode: OpenMode) -> (SharedDatabase, Rc<SystemContext>) {
    let shared = SharedDatabase::open(
        &scratch.join("node"),
        &DatabaseConfig::with_sizes(1 << 28),
        mode,
    )
    .unwrap();
    let system_context = Rc::new(SystemContext::new(
        shared.clone(),
        WasmCache::new(128, None).unwrap(),
    ));
    let deltas = StateDeltas::new(
        shared.share(),
        Some(state_deltas::directory_of(&shared.directory())),
    )
    .unwrap();
    *system_context.state_deltas.borrow_mut() = Some(Rc::new(deltas));
    indexer(&system_context, &shared);
    (shared, system_context)
}

impl Node {
    fn new(name: &str) -> Node {
        let scratch = Scratch::new(name);
        let (shared, system_context) = context(&scratch, OpenMode::CreateNew);
        let mut db = ForkDb::new(system_context.clone()).unwrap();
        db.set_term(1);
        Node {
            _scratch: scratch,
            shared,
            system_context,
            db,
        }
    }
    fn deltas(&self) -> Rc<StateDeltas> {
        self.system_context.state_deltas.borrow().clone().unwrap()
    }
    fn head(&self) -> Checksum256 {
        *self.db.get_head_state().block_id()
    }
    fn state(&self) -> State {
        state_of(&self.shared, &self.db.get_head_revision())
    }
}
fn id_of(block: &SignedBlock) -> Checksum256 {
    psibase::block_id(&block.block.header)
}

fn hex(value: &[u8]) -> String {
    value.iter().map(|b| format!("{b:02x}")).collect()
}

fn strip_time(action: &mut psibase::ActionTrace) {
    action.total_time = Default::default();
    for child in &mut action.inner_traces {
        if let psibase::InnerTraceEnum::ActionTrace(action) = &mut child.inner {
            strip_time(action);
        }
    }
}

fn indexer(system: &SystemContext, shared: &SharedDatabase) {
    let index = shared.clone();
    *system.index_threads.borrow_mut() = Some(Rc::new(IndexThreads::new(Spawn::Inline(Box::new(
        move |metered| {
            let cache = if metered {
                WasmCache::metered(128, None)?
            } else {
                WasmCache::new(128, None)?
            };
            Ok(SystemContext::new(index.clone(), cache))
        },
    )))));
}
mod production;
fn main() {
    let out = std::path::PathBuf::from(std::env::args_os().nth(1).unwrap());
    fs::create_dir_all(&out).unwrap();
    generate(&out);
}
fn digest(state: State) -> (String, usize) {
    let rows = state
        .into_iter()
        .map(|((db, k), v)| (db, k, v))
        .collect::<Vec<_>>();
    (hex(&psibase::sha256(&psio::to_pssz(&rows))), rows.len())
}
fn generate(out: &std::path::Path) {
    let mut producer = Node::new("producer");
    let (blocks, states) = production::produce(&mut producer);
    let scratch = Scratch::new("replay");
    let (shared, system) = context(&scratch, OpenMode::CreateNew);
    let writer = shared.create_writer();
    let mut prev = BlockHeaderState::initial();
    prev.revision = Some(shared.get_head());
    prev.load_auth_state(&system, &writer).unwrap();
    let join_dir = Scratch::new("delta");
    let joining = SharedDatabase::open(
        &join_dir.join("node"),
        &DatabaseConfig::with_sizes(1 << 28),
        OpenMode::CreateNew,
    )
    .unwrap();
    let join_system = Rc::new(SystemContext::new(
        joining.clone(),
        WasmCache::new(128, None).unwrap(),
    ));
    indexer(&join_system, &joining);
    let join_writer = joining.create_writer();
    // Boot #2 and at least five ordinary blocks follow any configuration.
    // To test a longer continuation, keep a second join at a chosen prefix.
    let mut index = vec![];
    for (i, source) in blocks.iter().enumerate() {
        let raw = psio::to_pssz(source);
        let block: SignedBlock = psio::from_pssz(&raw).unwrap();
        assert_eq!(&block, source);
        let number = block.block.header.blockNum;
        let id = id_of(&block);

        let mut bad_signature = None;

        if i == 1 {
            let mut wrong = block.clone();
            wrong.signature[1] ^= 1;
            let rejected = execute_block(&system, &writer, &prev, &wrong)
                .err()
                .unwrap();
            assert_eq!(rejected.error.what(), "signature invalid");
            let file = format!("{number:08}.bad-signature.pssz");
            fs::write(out.join(&file), psio::to_pssz(&wrong)).unwrap();
            bad_signature = Some(file);
        }
        let executed = execute_block(&system, &writer, &prev, &block)
            .unwrap_or_else(|failure| panic!("block {number}: {}", failure.error));
        prev = executed.state;
        assert_eq!(*prev.block_id(), id);
        let revision = prev.revision.clone().unwrap();
        psinode_native::fork_db::set_head_executed(&system, &writer, revision.clone()).unwrap();

        assert_eq!(digest(state_of(&shared, &revision)), states[i]);
        let (row_hash, row_count) = &states[i];
        let sum = build_state_checksum(&system, &revision).unwrap();
        let events_hash = sum
            .eventsRoots
            .as_ref()
            .map(|r| hex(&psibase::sha256(&psio::to_pssz(r))));
        let name = format!("{number:08}.pssz");
        let header = format!("{number:08}.header");
        fs::write(out.join(&name), &raw).unwrap();
        fs::write(out.join(&header), psio::to_pssz(&block.block.header)).unwrap();
        assert_eq!(executed.traces.len(), block.block.transactions.len());
        let trace_hash = |mut trace: psibase::TransactionTrace| {
            assert!(trace.error.is_none());
            for action in &mut trace.action_traces {
                strip_time(action);
            }
            hex(&psibase::sha256(&psio::to_pssz(&trace)))
        };
        let traces = executed
            .traces
            .into_iter()
            .zip(&block.block.transactions)
            .map(|(trace, tx)| {
                json!({
                    "id": hex(&psibase::packed_transaction_id(tx)),
                    "hash": trace_hash(trace)
                })
            })
            .collect::<Vec<_>>();
        let proof_traces = executed
            .proof_traces
            .into_iter()
            .map(trace_hash)
            .collect::<Vec<_>>();

        let mut delta_id = None;
        let mut delta_hash = None;
        let mut delta_size = None;
        // Trust a delta only after verifying its commitment in the next header.
        let delta = blocks.get(i + 1).map(|next| {
            let bytes = producer.deltas().bytes(&id).unwrap().unwrap();
            let next = &next.block.header;
            let reference = state_delta::reference(&bytes);
            assert_eq!(next.previousDelta, Some(reference));
            delta_id = Some(hex(&reference.id));
            delta_hash = Some(hex(&psibase::sha256(&bytes)));
            delta_size = Some(reference.size);
            assert_eq!(
                system
                    .state_deltas
                    .borrow()
                    .as_ref()
                    .unwrap()
                    .bytes(&id)
                    .unwrap()
                    .unwrap(),
                bytes
            );
            let mut bad = bytes.clone();
            bad[bytes.len() / 2] ^= 1;
            assert!(
                state_deltas::apply_block_delta(&join_system, &join_writer, &bad, next, None)
                    .is_err()
            );
            let applied =
                state_deltas::apply_block_delta(&join_system, &join_writer, &bytes, next, None)
                    .unwrap();
            assert_eq!(applied.head.blockId, id);
            assert_eq!(digest(state_of(&joining, &joining.get_head())), states[i]);
            assert_eq!(
                build_state_checksum(&join_system, &joining.get_head()).unwrap(),
                sum
            );
            assert!(state_deltas::apply_block_delta(
                &join_system,
                &join_writer,
                &bytes,
                next,
                None
            )
            .is_err());
            let d = format!("{number:08}.delta");
            fs::write(out.join(&d), bytes).unwrap();
            d
        });
        println!(
            "block {number} {} {} tx, native replay and state matched",
            hex(&id),
            traces.len()
        );
        index.push(json!({
            "number": number, "id": hex(&id),
            "rowHash": row_hash, "rowCount":row_count, "eventsHash":events_hash,
            "serviceRoot": hex(&sum.serviceRoot), "nativeRoot": hex(&sum.nativeRoot),
            "block": name, "header": header,
            "delta": delta, "deltaId": delta_id, "deltaHash": delta_hash, "deltaSize": delta_size,
            "traces": traces, "proofTraces": proof_traces,
            "badSignature": bad_signature, "badProof": null, "badOldKey": null,
        }));
    }

    let ancestor = psibase::BlockInfo::new(blocks[blocks.len() - 2].block.header.clone());
    state_deltas::finish_join(&join_system, &join_writer, &ancestor).unwrap();
    let resumed =
        BlockHeaderState::from_revision(ancestor, &join_system, joining.get_head()).unwrap();
    resumed.load_auth_state(&join_system, &join_writer).unwrap();
    *join_system.state_deltas.borrow_mut() =
        Some(Rc::new(StateDeltas::new(joining.share(), None).unwrap()));
    let tip = blocks.last().unwrap();
    let replay = execute_block(&join_system, &join_writer, &resumed, tip)
        .unwrap_or_else(|failure| panic!("resuming execution after delta join: {}", failure.error));
    assert_eq!(*replay.state.block_id(), id_of(tip));
    let revision = replay.state.revision.unwrap();
    assert_eq!(
        digest(state_of(&joining, &revision)),
        *states.last().unwrap()
    );
    assert_eq!(
        build_state_checksum(&join_system, &revision).unwrap(),
        build_state_checksum(&system, &shared.get_head()).unwrap()
    );
    println!("delta succession and ordinary replay reached the same head");
    // Restart a second delta-only replica *on disk*, then use execute_block
    // for the last five blocks. Publication of each revision must work after
    // restoration, including verification of its own signed predecessor.
    continuation(out, &blocks, &states);
    let manifest = json!({"format":1,"chainId":hex(&id_of(&blocks[0])),"blocks":index});
    fs::write(
        out.join("index.json"),
        serde_json::to_string_pretty(&manifest).unwrap() + "\n",
    )
    .unwrap();
}

fn continuation(out: &std::path::Path, blocks: &[SignedBlock], states: &[(String, usize)]) {
    let scratch = Scratch::new("continuation");
    let cut = blocks.len() - 5;
    let last = psibase::BlockInfo::new(blocks[cut - 1].block.header.clone());
    let root = scratch.join("node");
    {
        let shared = SharedDatabase::open(
            &root,
            &DatabaseConfig::with_sizes(1 << 28),
            OpenMode::CreateNew,
        )
        .unwrap();
        let system = Rc::new(SystemContext::new(
            shared.clone(),
            WasmCache::new(128, None).unwrap(),
        ));
        let writer = shared.create_writer();
        for i in 0..cut {
            let name = format!("{:08}.delta", blocks[i].block.header.blockNum);
            let bytes = fs::read(out.join(name)).unwrap();
            state_deltas::apply_block_delta(
                &system,
                &writer,
                &bytes,
                &blocks[i + 1].block.header,
                None,
            )
            .unwrap();
        }
        state_deltas::finish_join(&system, &writer, &last).unwrap();
    }
    let (shared, system) = context(&scratch, OpenMode::ReadWrite);
    let writer = shared.create_writer();
    let mut prev = BlockHeaderState::from_revision(last, &system, shared.get_head()).unwrap();
    prev.load_auth_state(&system, &writer).unwrap();
    assert_eq!(
        digest(state_of(&shared, &shared.get_head())),
        states[cut - 1]
    );
    for (i, block) in blocks.iter().enumerate().skip(cut) {
        let done = execute_block(&system, &writer, &prev, block)
            .unwrap_or_else(|failure| panic!("continued replay: {}", failure.error));
        prev = done.state;
        assert_eq!(*prev.block_id(), id_of(block));
        psinode_native::fork_db::set_head_executed(
            &system,
            &writer,
            prev.revision.clone().unwrap(),
        )
        .unwrap();
        assert_eq!(digest(state_of(&shared, &shared.get_head())), states[i]);
    }
    println!(
        "Reopened delta join after block {} then executed five signed blocks",
        blocks[cut - 1].block.header.blockNum
    );
}
