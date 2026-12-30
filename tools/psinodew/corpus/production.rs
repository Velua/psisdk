// Signed local test network. Same deterministic test producer identities as
// psinode-native/tests/system_services.rs. Never use these keys on a real network.
use super::*;
use k256::ecdsa::{signature::hazmat::PrehashSigner, Signature, SigningKey};
use psibase::{services::accounts::NewAccountMode, Claim, MethodNumber, Producer, TimePointSec};
use psinode_native::prover::Prover;

fn account(name: &str) -> AccountNumber {
    name.parse().unwrap()
}

struct Keys([SigningKey; 3]);
impl Keys {
    fn claim(key: &SigningKey) -> Claim {
        let mut spki = vec![
            0x30, 0x36, 0x30, 0x10, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06,
            0x05, 0x2b, 0x81, 0x04, 0x00, 0x0a, 0x03, 0x22, 0x00,
        ];
        spki.extend_from_slice(key.verifying_key().to_encoded_point(true).as_bytes());
        Claim {
            service: account("verify-k1"),
            rawData: spki.into(),
        }
    }
}
impl Prover for Keys {
    fn prove(&self, data: &[u8], claim: &Claim) -> psinode_native::Result<Vec<u8>> {
        let key = self
            .0
            .iter()
            .find(|key| Self::claim(key) == *claim)
            .ok_or_else(|| psinode_native::Error::msg("no test producer for claim"))?;
        let sig: Signature = key.sign_prehash(&psibase::sha256(data)).unwrap();
        Ok(sig.normalize_s().unwrap_or(sig).to_bytes().to_vec())
    }
}

fn action(sender: &str, service: &str, method: &str, raw: Vec<u8>) -> Action {
    Action {
        sender: account(sender),
        service: account(service),
        method: MethodNumber::from(method),
        rawData: raw,
    }
}

fn new_account(sender: &str, name: &str) -> Action {
    action(
        sender,
        "accounts",
        "newAccount",
        psio::to_pssz(&(
            account(name),
            account("auth-any"),
            NewAccountMode::RequireNew,
        )),
    )
}

fn service(name: &str) -> Vec<u8> {
    fs::read(std::path::Path::new(env!("PSINODE_SERVICES")).join(format!("{name}-service.wasm")))
        .unwrap()
}

fn test_key(seed: u8) -> SigningKey {
    SigningKey::from_slice(&[seed; 32]).unwrap()
}

use psibase::services::auth_sig::{KeySpec, SubjectPublicKeyInfo};
fn key_spec(seed: u8) -> KeySpec {
    KeySpec::of(SubjectPublicKeyInfo(
        Keys::claim(&test_key(seed)).rawData.to_vec(),
    ))
}
fn keyholder() -> Action {
    action(
        "alice",
        "auth-sig",
        "newAccount",
        psio::to_pssz(&(
            account("keyholder"),
            key_spec(11),
            key_spec(12),
            Some(account("alice")),
        )),
    )
}

fn deploy(version: u8) -> Action {
    let module = wat::parse_str(format!(
        r#"(module
        (import "env" "setRetval" (func $answer (param i32 i32)))
        (memory (export "memory") 1)
        (func (export "psibase_alloc") (param i32) (result i32) (i32.const 1024))
        (func (export "called") (param i64 i64 i64 i32 i32)
            (i32.store8 (i32.const 0) (i32.const {version}))
            (call $answer (i32.const 0) (i32.const 1))))"#
    ))
    .unwrap();
    action(
        "keyholder",
        "setcode",
        "setCode",
        psio::to_pssz(&(
            account("keyholder"),
            0u8,
            1u8,
            module.len() as u32,
            psibase::compress_code(&module),
        )),
    )
}

fn authorized(height: u32, head: Checksum256) -> SignedTransaction {
    use psibase::claim_gas::{budget, DEFAULT_PAIR};
    let key = test_key(if height == 7 { 22 } else { 12 });
    let mut claim = Keys::claim(&key);
    let code_hash = psibase::CodeByHashRow::of_module(&service("verify-k1"), 0, 1).codeHash;
    claim.service = AccountNumber::new(u64::from_le_bytes(psibase::code_id(&code_hash)));
    let actions = match height {
        3 => vec![deploy(1)],
        5 => vec![deploy(2)],
        7 => vec![action(
            "producers",
            "producers",
            "setProducers",
            psio::to_pssz(&(vec![Producer {
                name: account("alice"),
                auth: Keys::claim(&test_key(43)),
                finality: None,
            }],)),
        )],
        _ => vec![action(
            "keyholder",
            "keyholder",
            "version",
            psio::to_pssz(&()),
        )],
    };
    let mut transaction = signed(Transaction {
        tapos: Tapos {
            expiration: TimePointSec::from_ticks(i64::from(height + 3)),
            refBlockIndex: psibase::recent_block_slots(height - 1).0,
            claimBudget: budget(DEFAULT_PAIR, &[150_000_000]).unwrap(),
            ..Default::default()
        },
        actions,
        claims: vec![claim],
    });
    let digest = psibase::signed_hash(&head, &psibase::sha256(transaction.transaction.bytes()));
    let signature: Signature = key.sign_prehash(&digest).unwrap();
    transaction.proofs.push(
        signature
            .normalize_s()
            .unwrap_or(signature)
            .to_bytes()
            .to_vec(),
    );
    transaction
}

// Keep the body and header internally consistent after altering the transaction
// proof. The producer signs this variant so only the claim check should fail.
pub(super) fn invalid_proof(block: &SignedBlock) -> SignedBlock {
    assert_eq!(block.block.header.producer, account("alice"));
    let mut wrong = block.clone();
    let proofs = wrong.block.proofs.as_mut().unwrap();
    proofs.last_mut().unwrap()[0][1] ^= 1;
    wrong.block.proofHash = psibase::proof_hash(proofs);
    wrong.block.header.trxHash = psibase::trx_hash(&wrong.block).unwrap();
    assert!(psibase::body_matches_header(&wrong.block));
    let keys = Keys([test_key(41), test_key(42), test_key(43)]);
    wrong.signature = keys
        .prove(
            &psibase::BlockSignatureInfo::new(&id_of(&wrong)).data,
            &Keys::claim(&keys.0[0]),
        )
        .unwrap();
    wrong
}

pub(super) fn retired_key(block: &SignedBlock) -> SignedBlock {
    assert_eq!(block.block.header.blockNum, 9);
    assert_eq!(block.block.header.producer, account("alice"));
    let mut wrong = block.clone();
    let keys = Keys([test_key(41), test_key(42), test_key(43)]);
    wrong.signature = keys
        .prove(
            &psibase::BlockSignatureInfo::new(&id_of(block)).data,
            &Keys::claim(&keys.0[0]),
        )
        .unwrap();
    assert_ne!(wrong.signature, block.signature);
    wrong
}

fn boot(keys: &Keys, proofs: bool) -> Vec<SignedTransaction> {
    let services = [
        ("transact", CodeRow::IS_PRIVILEGED),
        ("db", CodeRow::IS_PRIVILEGED),
        ("accounts", 0),
        ("setcode", CodeRow::IS_PRIVILEGED),
        ("producers", CodeRow::IS_PRIVILEGED),
        ("auth-any", 0),
        ("auth-none", 0),
        (
            "cpu-limit",
            CodeRow::IS_PRIVILEGED | CodeRow::ALLOW_SUBJECTIVE_MODE,
        ),
        ("verify-k1", CodeRow::IS_VERIFY),
    ]
    .into_iter()
    .chain(proofs.then_some(("auth-sig", 0)))
    .map(|(name, flags)| GenesisService::of_module(account(name), flags, 1, &service(name)))
    .collect();
    let genesis = signed(Transaction {
        tapos: Default::default(),
        actions: vec![Action {
            rawData: psio::to_pssz(&GenesisActionData {
                debug: None,
                memo: String::new(),
                services,
            }),
            ..Default::default()
        }],
        claims: Vec::new(),
    });
    let producers: Vec<_> = ["alice", "bob"]
        .into_iter()
        .zip(&keys.0)
        .map(|(name, key)| Producer {
            name: account(name),
            auth: Keys::claim(key),
            finality: None,
        })
        .collect();
    let mut startup = vec![
        action("accounts", "accounts", "init", psio::to_pssz(&())),
        new_account("accounts", "alice"),
        new_account("accounts", "bob"),
    ];
    if proofs {
        startup.push(keyholder());
        let claim = Keys::claim(&keys.0[2]);
        let proof = keys
            .prove(
                &psibase::candidate_key_preimage(account("alice"), &claim),
                &claim,
            )
            .unwrap();
        startup.push(action(
            "alice",
            "producers",
            "regCandidate",
            psio::to_pssz(&("alice.invalid:1".to_string(), claim, proof)),
        ));
        startup.push(action("setcode", "setcode", "init", psio::to_pssz(&())));
        startup.push(action(
            "producers",
            "auth-sig",
            "setKeys",
            psio::to_pssz(&(key_spec(21), key_spec(22))),
        ));
        startup.push(action(
            "producers",
            "accounts",
            "setAuthServ",
            psio::to_pssz(&(account("auth-sig"),)),
        ));
    }
    startup.push(action(
        "producers",
        "producers",
        "setProducers",
        psio::to_pssz(&(producers,)),
    ));
    startup.push(action(
        "transact",
        "transact",
        "finishBoot",
        psio::to_pssz(&()),
    ));
    let transaction = signed(Transaction {
        tapos: Tapos {
            expiration: TimePointSec::from_ticks(3),
            ..Default::default()
        },
        actions: startup,
        claims: Vec::new(),
    });
    vec![genesis, transaction]
}

pub(crate) fn produce(producer: &mut Node, proofs: bool) -> (Vec<SignedBlock>, Vec<State>) {
    let keys = Rc::new(Keys(
        [41u8, 42u8, 43u8].map(|seed| SigningKey::from_slice(&[seed; 32]).unwrap()),
    ));
    let mut blocks = Vec::new();
    let mut states = Vec::new();
    for height in 2u32..=(if proofs { 10 } else { 5 }) {
        let maker = if height == 4 || height == 8 {
            "bob"
        } else {
            "alice"
        };
        if height == 3 {
            producer.db.set_prover(keys.clone());
        }
        producer
            .db
            .start_block(
                BlockTime::from_ticks(height - 1),
                account(maker),
                1,
                (height - 1).max(2),
            )
            .unwrap();
        let txs = if height == 2 {
            boot(&keys, proofs)
        } else if proofs {
            vec![authorized(height, producer.head())]
        } else {
            let actions = match height {
                3 => vec![new_account("alice", "alice+1")],
                4 => vec![
                    action(
                        "bob",
                        "accounts",
                        "getAccount",
                        psio::to_pssz(&(account("alice+1"),)),
                    ),
                    new_account("bob", "bob+1"),
                ],
                _ => vec![action(
                    "alice",
                    "accounts",
                    "getAccount",
                    psio::to_pssz(&(account("bob+1"),)),
                )],
            };
            vec![signed(Transaction {
                tapos: Tapos {
                    expiration: TimePointSec::from_ticks(i64::from(height + 3)),
                    refBlockIndex: psibase::recent_block_slots(height - 1).0,
                    ..Default::default()
                },
                actions,
                claims: Vec::new(),
            })]
        };
        {
            let bc = producer.db.get_block_context().unwrap().clone();
            for (i, tx) in txs.into_iter().enumerate() {
                if !tx.proofs.is_empty() {
                    let (_, checked) =
                        bc.verify_proofs(tx.transaction.bytes(), &tx.proofs, None, None, &[]);
                    bc.proofs_checked(checked.unwrap());
                }
                let (trace, result) = bc.push_transaction(tx, height != 2 || i != 0, true);
                result.unwrap_or_else(|e| panic!("producer {height}:{i} {e}: {trace}"));
                if proofs && [4, 6, 8, 9, 10].contains(&height) {
                    let values: Vec<Vec<u8>> =
                        psio::from_pssz(&trace.action_traces[0].raw_retval).unwrap();
                    assert_eq!(values, vec![vec![if height == 4 { 1 } else { 2 }]]);
                }
            }
        }
        let state = producer.db.finish_block().expect("produced");
        let stored = producer.db.get(state.block_id()).unwrap().unwrap();
        let block = (*stored.block).clone();
        assert_eq!(block.block.header.blockNum, height);
        if height > 2 {
            let which = if height >= 9 {
                2
            } else {
                usize::from(maker == "bob")
            };
            assert_eq!(block.block.header.newConsensus.is_some(), height == 7);
            let claim = Keys::claim(&keys.0[which]);
            assert_eq!(
                block.signature,
                keys.prove(
                    &psibase::BlockSignatureInfo::new(&id_of(&block)).data,
                    &claim
                )
                .unwrap()
            );
        }
        blocks.push(block);
        states.push(producer.state());
    }
    (blocks, states)
}
