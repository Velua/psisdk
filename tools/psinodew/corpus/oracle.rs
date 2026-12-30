use psinode_native::fork_db::{build_state_checksum, BlockHeaderState};
use serde_json::json;
use std::fs;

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

fn compact_workload() -> Vec<Vec<SignedTransaction>> {
    let balance = |n: u64| {
        let mut row = vec![0x11; 40];
        row[8..16].copy_from_slice(&n.to_le_bytes());
        row
    };
    vec![
        vec![],
        vec![
            script(
                1,
                &[
                    Op::Put(b"alice", balance(1000)),
                    Op::Put(b"bob", balance(5)),
                ],
            ),
            script(2, &[Op::Put(b"carol", b"pending".to_vec())]),
        ],
        vec![
            script(
                3,
                &[
                    Op::Put(b"alice", balance(990)),
                    Op::Put(b"bob", balance(15)),
                ],
            ),
            script(
                4,
                &[
                    Op::Put(b"carol", b"confirmed".to_vec()),
                    Op::Remove(b"nobody"),
                ],
            ),
            script(5, &[Op::Put(b"brief", b"present".to_vec())]),
            script(6, &[Op::Remove(b"brief")]),
            script(
                7,
                &[
                    Op::Put(b"alice", balance(0)),
                    Op::Put(b"failed", vec![5]),
                    Op::Fail,
                ],
            ),
        ],
        vec![],
        vec![script(
            8,
            &[Op::Remove(b"carol"), Op::Put(b"bob", balance(16))],
        )],
        vec![script(
            9,
            &[Op::Put(b"alice", balance(999)), Op::Put(b"bob", balance(7))],
        )],
    ]
}

mod production;

#[derive(Clone, Copy, PartialEq)]
enum Case {
    Rows,
    Signed,
    Proofs,
    Stress,
}

fn main() {
    let base = std::path::PathBuf::from(std::env::args_os().nth(1).expect("output directory"));
    for (name, case) in [
        ("vectors", Case::Rows),
        ("signed", Case::Signed),
        ("proofs", Case::Proofs),
        ("stress", Case::Stress),
    ] {
        if case == Case::Stress && std::env::var("PSINODEW_STRESS").as_deref() != Ok("1") {
            continue;
        }
        let out = base.join(name);
        fs::create_dir_all(&out).unwrap();
        println!("Generating {name}");
        generate(&out, case);
    }
}

fn produce(case: Case) -> Produced {
    if case == Case::Stress {
        return produced("stress");
    }
    let mut node = Node::new("producer");
    let (blocks, states) = if case == Case::Rows {
        let mut blocks = Vec::new();
        let mut states = Vec::new();
        for txs in compact_workload() {
            blocks.push(node.produce(txs));
            states.push(node.state());
        }
        assert_eq!(
            blocks
                .iter()
                .map(|b| b.block.transactions.len())
                .collect::<Vec<_>>(),
            [1, 3, 5, 1, 2, 2]
        );
        (blocks, states)
    } else {
        production::produce(&mut node, case == Case::Proofs)
    };
    Produced {
        node,
        blocks,
        states,
    }
}

fn generate(out: &std::path::Path, case: Case) {
    let is_signed = matches!(case, Case::Signed | Case::Proofs);
    let proofs = case == Case::Proofs;
    let Produced {
        node: producer,
        blocks,
        states,
    } = produce(case);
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
        WasmCache::new(16, None).unwrap(),
    ));
    let join_writer = joining.create_writer();
    let mut index = vec![];
    for (i, source) in blocks.iter().enumerate() {
        let raw = psio::to_pssz(source);
        let block: SignedBlock = psio::from_pssz(&raw).unwrap();
        assert_eq!(&block, source);
        let number = block.block.header.blockNum;
        let id = id_of(&block);
        let mut bad_signature = None;
        let mut bad_proof = None;
        let mut bad_old_key = None;
        if proofs && number == 9 {
            let wrong = production::retired_key(&block);
            let rejected = execute_block(&system, &writer, &prev, &wrong)
                .err()
                .expect("retired producer key accepted");
            println!("block {number} retired key refused: {}", rejected.error);
            assert!(rejected.traces.is_empty());
            assert_eq!(rejected.error.what(), "signature invalid");
            let name = format!("{number:08}.bad-old-key.pssz");
            fs::write(out.join(&name), psio::to_pssz(&wrong)).unwrap();
            bad_old_key = Some(name);
        }
        if is_signed && i > 0 {
            assert_eq!(block.signature.len(), 64);
            let mut wrong = block.clone();
            wrong.signature[1] ^= 1;
            let rejected = execute_block(&system, &writer, &prev, &wrong)
                .err()
                .expect("altered producer signature accepted");
            println!(
                "block {number} altered signature refused: {}",
                rejected.error
            );
            assert!(rejected.traces.is_empty());
            assert_eq!(rejected.error.what(), "signature invalid");
            if i == 1 {
                let file = format!("{number:08}.bad-signature.pssz");
                fs::write(out.join(&file), psio::to_pssz(&wrong)).unwrap();
                bad_signature = Some(file);
                if proofs {
                    let wrong = production::invalid_proof(&block);
                    psinode_native::fork_db::validate_block_signature(
                        &system,
                        &prev,
                        &psibase::BlockInfo::new(wrong.block.header.clone()),
                        &wrong.signature,
                    )
                    .unwrap();
                    let rejected = execute_block(&system, &writer, &prev, &wrong)
                        .err()
                        .expect("altered transaction proof accepted");
                    println!(
                        "block {number} altered transaction proof refused: {}",
                        rejected.error
                    );
                    assert!(rejected.traces.is_empty());
                    assert_eq!(rejected.error.what(), "signature invalid");
                    let file = format!("{number:08}.bad-proof.pssz");
                    fs::write(out.join(&file), psio::to_pssz(&wrong)).unwrap();
                    bad_proof = Some(file);
                }
            }
        }
        let executed = execute_block(&system, &writer, &prev, &block)
            .unwrap_or_else(|failure| panic!("block {number}: {}", failure.error));
        prev = executed.state;
        assert_eq!(*prev.block_id(), id);
        let revision = prev.revision.clone().unwrap();
        shared.set_head(&writer, revision.clone()).unwrap();
        assert_eq!(state_of(&shared, &revision), states[i]);
        let rows: Vec<(u32, Vec<u8>, Vec<u8>)> = states[i]
            .iter()
            .map(|((db, key), value)| (*db, key.clone(), value.clone()))
            .collect();
        let row_hash = hex(&psibase::sha256(&psio::to_pssz(&rows)));
        let sum = build_state_checksum(&system, &revision).unwrap();
        assert!(sum.eventsRoots.is_none());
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
        assert_eq!(proof_traces.len(), usize::from(proofs && i > 0));
        let mut delta_id = None;
        let mut delta_hash = None;
        let mut delta_size = None;
        let delta = blocks.get(i + 1).map(|next| {
            let bytes = producer.deltas().bytes(&id).unwrap().unwrap();
            let next = &next.block.header;
            let reference = state_delta::reference(&bytes);
            assert_eq!(next.previousDelta, Some(reference));
            delta_id = Some(hex(&reference.id));
            delta_hash = Some(hex(&psibase::sha256(&bytes)));
            delta_size = Some(reference.size);
            if case == Case::Stress && number == 3 {
                assert!(reference.size > (2 << 20));
                assert_ne!(delta_id, delta_hash);
            }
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
            assert_eq!(state_of(&joining, &joining.get_head()), states[i]);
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
            "rowHash": row_hash, "rowCount": rows.len(),
            "serviceRoot": hex(&sum.serviceRoot), "nativeRoot": hex(&sum.nativeRoot),
            "block": name, "header": header,
            "delta": delta, "deltaId": delta_id, "deltaHash": delta_hash, "deltaSize": delta_size,
            "traces": traces, "proofTraces": proof_traces,
            "badSignature": bad_signature, "badProof": bad_proof, "badOldKey": bad_old_key,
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
    assert_eq!(state_of(&joining, &revision), *states.last().unwrap());
    assert_eq!(
        build_state_checksum(&join_system, &revision).unwrap(),
        build_state_checksum(&system, &shared.get_head()).unwrap()
    );
    println!("delta succession and ordinary replay reached the same head");
    let manifest = json!({"format":1,"chainId":hex(&id_of(&blocks[0])),"blocks":index});
    fs::write(
        out.join("index.json"),
        serde_json::to_string_pretty(&manifest).unwrap() + "\n",
    )
    .unwrap();
}
