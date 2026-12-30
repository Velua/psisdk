//! A private, disposable execution branch. Never publish its head through
//! the validator. On reopen the broker replays the signed journal on the
//! same verified base and checks every resulting block id.
use super::{hex, msg, Replay, Result};
use psibase::{
    account,
    services::{
        auth_sig::{AuthRecord, KeySpec, SubjectPublicKeyInfo, Wrapper as Auth},
        token_types::{Precision, Quantity, TokenName},
        tokens::{Address, Terms, TransferFlags, Wrapper as Tokens, STATE_ACCEPT},
    },
    AccountNumber, Action, Checksum256, Claim, ServiceWrapper, SignedTransaction, SigningHead,
};
use psinode_native::{
    block_context::{BlockContext, StatedGas},
    db::ConstRevisionPtr,
    db_mode::DbMode,
    native_functions::claim_gas_record,
    prover::FixedProver,
    transaction_context::TransactionContext,
    ui_events::{self, Audience, CheckedEvent},
};
use serde_json::{json, Value};
use std::rc::Rc;

const FROM: AccountNumber = account!("alicebob");
const TO: AccountNumber = account!("carolbob");

pub(super) struct Fork {
    pub head: ConstRevisionPtr,
    pub signing: SigningHead,
    checker: Checksum256,
    public_keys: [Vec<u8>; 2],
    token: u32,
    events: Vec<CheckedEvent>,
}

// Sandbox setup admits only a fixed, closed list of calls. Every user
// transaction goes through the native proof and Transact checks below.
fn seed(bc: &Rc<BlockContext>, action: Action) -> Result<Vec<u8>> {
    let tc = TransactionContext::new(
        bc,
        Rc::new(SignedTransaction::default()),
        DbMode::speculative(),
    );
    let method = action.method;
    tc.exec_non_trx_action(0, action)
        .map_err(|e| format!("{method}: {e}"))?;
    tc.take_trace()
        .action_traces
        .pop()
        .map(|t| t.raw_retval)
        .ok_or("No seed reply".into())
}

// Constrain the *claims* to this fork's test keys. The native proof checker
// verifies every signature over the whole transaction. Transact then checks
// each sender with that account's auth service, including delegations.
fn check_transaction(tx: &SignedTransaction, fork: &Fork, restoring: bool) -> Result<usize> {
    if tx.subjectiveData.is_some() != restoring || tx.proofs.is_empty() {
        return Err("Expected a signed test transaction".into());
    }
    let trx =
        psinode_native::block_context::read_transaction(tx.transaction.bytes()).map_err(msg)?;
    if trx.tapos.flags != 0 || trx.tapos.refBlockIndex != fork.signing.refBlockIndex {
        return Err("Sign for the current private head".into());
    }
    if trx.actions.is_empty() {
        return Err("Transaction needs at least one action".into());
    }
    if trx.claims.len() != tx.proofs.len()
        || trx.claims.iter().any(|claim| {
            claim.verifier != fork.checker || !fork.public_keys.contains(&claim.rawData)
        })
    {
        return Err("Use this fork's test keys for all claims".into());
    }
    Ok(trx.actions.len())
}

// Same rule as psicl PushReply::answers. Read the single Transact root,
// never inner traces, which can include unrelated nested calls.
fn action_answers(trace: &psibase::TransactionTrace, count: usize) -> Result<Vec<String>> {
    let mut roots = trace.action_traces.iter().filter(|r| {
        r.action.sender == AccountNumber::default()
            && r.action.service == psibase::TRANSACTION_SERVICE
    });
    let (Some(root), None) = (roots.next(), roots.next()) else {
        return Err("Missing transaction result".into());
    };
    if root.raw_retval.is_empty() {
        return Ok(vec![String::new(); count]);
    }
    let values: Vec<Vec<u8>> = psio::from_pssz(&root.raw_retval).map_err(msg)?;
    if values.len() != count {
        return Err("Mismatched transaction result count".into());
    }
    Ok(values.iter().map(|v| hex(v)).collect())
}

fn provision(bc: &Rc<BlockContext>, input: &[u8]) -> Result<(Checksum256, u32, [Vec<u8>; 2])> {
    if input.len() > 1024 {
        return Err("Malformed test keys".into());
    }
    let keys: Value = serde_json::from_slice(input).map_err(msg)?;
    let decode = |name: &str| -> Result<Vec<u8>> {
        Ok(
            psio::hex::from_hex_array::<91>(keys[name].as_str().ok_or("Missing test key")?)
                .map_err(msg)?
                .to_vec(),
        )
    };
    let public_keys = [decode("alicebob")?, decode("carolbob")?];
    if public_keys[0] == public_keys[1] {
        return Err("Use distinct test keys".into());
    }
    for (name, public) in ["alicebob", "carolbob"].into_iter().zip(&public_keys) {
        let mut key = KeySpec::of(SubjectPublicKeyInfo(public.clone()));
        key.verifier = Some(account!("verify-br1"));
        seed(
            bc,
            Auth::pack_from(account!("accounts")).newAccount(
                AccountNumber::from_exact(name).map_err(msg)?,
                key.clone(),
                key,
                None,
            ),
        )?;
    }
    let record = seed(bc, Auth::pack_from(FROM).getRecord(FROM))?;
    let checker = psio::from_pssz::<Option<AuthRecord>>(&record)
        .map_err(msg)?
        .ok_or("No test account")?
        .active
        .verifier;
    let created = seed(
        bc,
        Tokens::pack_from(FROM).create(Precision::new(4).map_err(msg)?, Quantity::new(1_000_000)),
    )?;
    let token = psio::from_pssz::<u32>(&created).map_err(msg)?;
    seed(
        bc,
        Tokens::pack_from(FROM).setName(token, TokenName::from_exact("test").unwrap()),
    )?;
    seed(
        bc,
        Tokens::pack_from(FROM).mint(token, Quantity::new(1_000_000), Default::default()),
    )?;
    seed(bc, Tokens::pack_from(TO).accept(token))?;
    for who in [FROM, TO] {
        seed(bc, Tokens::pack_from(who).setState(token, STATE_ACCEPT))?;
    }
    Ok((checker, token, public_keys))
}

pub(super) fn advance(
    r: &Replay,
    fork: Option<&Fork>,
    input: &[u8],
    restoring: bool,
) -> Result<(Fork, Value)> {
    let head = fork
        .map(|f| f.head.clone())
        .unwrap_or_else(|| r.system.shared_database.get_head());
    let bc = BlockContext::new(&r.system, head.clone(), r.writer.clone(), true).map_err(msg)?;
    let previous = fork.map(|f| f.signing.headNum).unwrap_or(r.height);
    bc.start(None, AccountNumber::default(), 0, previous)
        .map_err(msg)?;
    bc.keep_ui_events.set(true);
    bc.begin_indexing();
    bc.call_start_block().map_err(msg)?;
    let time = bc.current.borrow().header.time;
    let mut result = json!({"sandbox":true,"base":hex(r.prev.block_id())});
    result["maxBlockSize"] = json!(bc.max_block_size.get());
    let (checker, token, public_keys) = if let Some(old) = fork {
        // The journal includes extra producer observations. Only apply
        // the wire envelope bound to a fresh push, never to its replay.
        if !restoring && input.len() > bc.max_block_size.get() as usize {
            return Err("Local transaction too large".into());
        }
        let tx = psibase::exact_pssz::<SignedTransaction>(input).map_err(msg)?;
        let count = check_transaction(&tx, old, restoring)?;
        if !bc.fits(&tx) {
            return Err("Local transaction exceeds block limit".into());
        }
        let proof = BlockContext::new_read_only(&r.system, head).map_err(msg)?;
        proof
            .start(Some(time), AccountNumber::default(), 0, previous)
            .map_err(msg)?;
        let (_, checked) = proof.verify_proofs(
            tx.transaction.bytes(),
            &tx.proofs,
            None,
            Some(&bc),
            &[],
            StatedGas::Held,
        );
        let checked = checked.map_err(msg)?;
        result["id"] = json!(hex(&psibase::sha256(tx.transaction.bytes())));
        // The signed transaction alone omits its producer's subjective
        // observations (including billed time). Native replay consumes
        // exactly those recorded observations and rechecks all proofs.
        let (trace, ran) = if restoring {
            bc.is_producing.set(false);
            let run = bc.replay_transaction(tx, Some(checked));
            bc.is_producing.set(true);
            run
        } else {
            let mut journal = tx.clone();
            let run = bc.push_transaction_checked(tx, checked, true, true);
            if run.1.is_ok() {
                journal.subjectiveData = Some(
                    bc.current
                        .borrow()
                        .subjectiveData
                        .last()
                        .ok_or("Missing transaction receipt")?
                        .clone(),
                );
                result["journalHex"] = json!(hex(&psio::to_pssz(&journal)));
            }
            run
        };
        ran.map_err(msg)?;
        result["answersHex"] = json!(action_answers(&trace, count)?);
        result["traceHex"] = json!(hex(&psio::to_pssz(&trace)));
        result["trace"] = serde_json::to_value(trace).map_err(msg)?;
        (old.checker, old.token, old.public_keys.clone())
    } else {
        let setup = provision(&bc, input)?;
        let checkers = super::query::common(&bc, "/common/checkers")?;
        if checkers.status != 200 {
            return Err("No local checker list".into());
        }
        result["checkersHex"] = json!(hex(&checkers.body));
        let sample = Tokens::pack_from(FROM).transfer(
            setup.1,
            Address::own(FROM),
            Address::own(TO),
            Quantity::new(10_000),
            Default::default(),
            Vec::new(),
            TransferFlags::NONE,
            Terms::NONE,
        );
        result["sample"] = json!({"sender":sample.sender.value.to_string(),"service":sample.service.value.to_string(),"method":sample.method.value.to_string(),"data":hex(&sample.rawData)});
        setup
    };
    let pair = claim_gas_record(&bc.db).map_err(msg)?.current;
    let (revision, id) = bc
        .write_revision(&FixedProver::new(Vec::new()), &Claim::default(), None)
        .map_err(msg)?;
    let signing = SigningHead::of_block(
        previous + 1,
        &id,
        psibase::TimePointSec::from_ticks(time.ticks().into()),
        pair,
    );
    result["blockId"] = json!(hex(&id));
    result["checker"] = json!(hex(&checker));
    result["tokenId"] = json!(token);
    result["height"] = json!(signing.headNum);
    result["headTime"] = json!(time.ticks());
    result["refBlockIndex"] = json!(signing.refBlockIndex);
    result["claimBudget"] = json!(signing.signature_budget(1));
    result["taposHeadHex"] = json!(hex(&psio::to_pssz(&signing)));
    // Match the native hub's order. Only validated service emissions
    // survive, followed by the node's public transact event.
    let header = &bc.current.borrow().header;
    let block = ui_events::PublishedBlock {
        block_num: header.blockNum,
        block_id: id,
        previous: header.previous,
        time_us: psinode_native::block_context::block_micros(time),
        producer: header.producer,
        commit_num: header.commitNum,
        events: std::mem::take(&mut *bc.events.borrow_mut()),
    };
    let mut events: Vec<_> = block
        .events
        .iter()
        .filter_map(|e| ui_events::check_event(e.service, e.kind, &e.event))
        .collect();
    events.push(ui_events::block_event(&block));
    let fork = Fork {
        head: revision,
        signing,
        token,
        checker,
        public_keys,
        events,
    };
    fork.add_events(None, &mut result);
    Ok((fork, result))
}

impl Fork {
    fn add_events(&self, user: Option<AccountNumber>, out: &mut Value) {
        let mut bodies = Vec::new();
        let mut services = std::collections::BTreeSet::new();
        for event in &self.events {
            let allowed = match &event.audience {
                Audience::Public => true,
                Audience::Readers(readers) => {
                    user.is_some_and(|user| readers.contains(&user.value))
                }
                Audience::Nobody => false,
            };
            if allowed {
                bodies.push(hex(&event.body));
                services.insert(AccountNumber::new(event.service).to_string());
            }
        }
        out["events"] = json!(bodies);
        out["eventServices"] = json!(services);
    }
    // The broker supplies an authenticated visitor bound to this fork.
    // Retain exactly the last block. An older request must reset, never
    // attach a newer block's events to an old height.
    pub(super) fn events_for(&self, input: &[u8]) -> Result<Vec<u8>> {
        if input.len() > 1024 {
            return Err("Invalid event request".into());
        }
        let spec: Value = serde_json::from_slice(input).map_err(msg)?;
        let id = hex(&self.signing.refBlockId);
        if spec["blockId"].as_str() != Some(&id) {
            return Err("Stale event cursor".into());
        }
        let user = match &spec["user"] {
            Value::Null => None,
            Value::String(name) => {
                let account = AccountNumber::from_exact(name).map_err(msg)?;
                if !matches!(account, FROM | TO) {
                    return Err("Unknown test visitor".into());
                }
                Some(account)
            }
            _ => return Err("Invalid event visitor".into()),
        };
        let mut reply = json!({"blockId":id,"height":self.signing.headNum,"headTime":self.signing.headTime.ticks()});
        self.add_events(user, &mut reply);
        serde_json::to_vec(&reply).map_err(msg)
    }

    pub(super) fn roots(&self, r: &Replay) -> Result<Vec<u8>> {
        let _scan = super::Scan::begin();
        let sum =
            psinode_native::fork_db::build_state_checksum(&r.system, &self.head).map_err(msg)?;
        let events = sum
            .eventsRoots
            .map(|e| hex(&psibase::sha256(&psio::to_pssz(&e))));
        serde_json::to_vec(&json!({"sandbox": true, "height":self.signing.headNum,"blockId":hex(&self.signing.refBlockId),
            "serviceRoot":hex(&sum.serviceRoot),"nativeRoot":hex(&sum.nativeRoot),"eventsHash":events})).map_err(msg)
    }
}
