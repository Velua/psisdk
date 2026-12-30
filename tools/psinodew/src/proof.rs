//! Attested delta-set verification against the pinned genesis and signing policy.
//! The caller supplies a fresh, disposable in-memory context with no chain state.
use super::{
    finality::{check_policy, native_bft},
    hex, msg,
};
use native_bft::BlockConfirm;
use psibase::{
    BlockInfo, BlockNum, BlockSignatureInfo, Checksum256, DeltaRevealRecord, DeltaSetProof,
    DeltaSetRef, SignedBlock,
};
use psinode_native::{
    fork_db::{
        read_light_header, ConsensusAlgorithm, ForkDb, LightHeaderState, ProducerSet,
        MAX_FINALITY_DISTANCE,
    },
    system_context::SystemContext,
    Error,
};
use serde_json::{json, Value};
use std::rc::Rc;

mod native {
    use super::*;
    include!("native_proof.rs");
}

pub(super) struct Verified {
    pub through: u32,
    pub id: Checksum256,
    pub reveal: u32,
    pub reveal_id: Checksum256,
    pub proven: u32,
    pub changes: usize,
    pub handoff: Value,
}

fn checker(chain: &ForkDb) -> native_bft::ProofChecker {
    native_bft::ProofChecker {
        system_context: chain.system_context().clone(),
    }
}

fn check_header(index: usize, block: &SignedBlock, policy: Checksum256) -> super::Result<()> {
    let header = &block.block.header;
    if index == 0 {
        if header.previous != [0; 32] || header.commitNum != 2 {
            return Err("Expected genesis signed block".into());
        }
        let genesis = header
            .newConsensus
            .as_ref()
            .ok_or("Missing genesis policy")?;
        if psibase::sha256(&psio::to_pssz(genesis)) != policy {
            return Err("Genesis signing policy differs from the trusted pin".into());
        }
    }
    if let Some(consensus) = &header.newConsensus {
        check_policy(consensus)?;
    }
    Ok(())
}

// Native light_verify is called on optional auxiliary data as well as mandatory
// joint commits. Only the latter are handoffs. Never infer voters from membership.
fn checked_change(
    chain: &ForkDb,
    state: &LightHeaderState,
    info: &BlockInfo,
    block: &SignedBlock,
    handoff: &mut Value,
) -> Result<BlockNum, Error> {
    let number = native::light_verify(chain, state, info, block)?;
    if state.producers.algorithm == ConsensusAlgorithm::Bft {
        let start = state
            .state
            .next
            .as_ref()
            .ok_or_else(|| Error::msg("Missing pending change"))?
            .blockNum;
        if info.header.commitNum >= start {
            let incoming = state
                .next_producers
                .as_ref()
                .ok_or_else(|| Error::msg("Missing next committee"))?;
            let aux = block
                .auxConsensusData
                .as_ref()
                .ok_or_else(|| Error::msg("Missing handoff proof"))?;
            let proof: BlockConfirm =
                psibase::exact_pssz(aux).map_err(|e| Error::msg(format!("BlockConfirm: {e}")))?;
            if proof.aggregate.is_some() || proof.nextAggregate.is_some() {
                return Err(Error::msg("Aggregate finality is unsupported"));
            }
            let next = proof
                .nextCommits
                .as_ref()
                .ok_or_else(|| Error::msg("Missing incoming votes"))?;
            let committed = state
                .pending_blocks
                .iter()
                .rev()
                .find(|b| b.num == number)
                .ok_or_else(|| Error::msg("Missing committed block"))?;
            let names = |set: &ProducerSet| {
                set.active_producers
                    .keys()
                    .map(ToString::to_string)
                    .collect::<Vec<_>>()
            };
            let votes = |v: &[native_bft::ProducerConfirm]| {
                v.iter().map(|v| v.producer.to_string()).collect::<Vec<_>>()
            };
            *handoff = json!({
                "start": start, "end": info.header.blockNum, "commit": number,
                "id": hex(&committed.id), "outgoing": names(&state.producers),
                "incoming": names(incoming),
                "outgoingVoters": votes(&proof.commits), "incomingVoters": votes(next),
                "outgoingRequired": state.producers.threshold(), "incomingRequired": incoming.threshold()
            });
        }
    }
    Ok(number)
}

pub(super) fn verify(
    system: &Rc<SystemContext>,
    chain: Checksum256,
    policy: Checksum256,
    proof_bytes: &[u8],
) -> super::Result<Verified> {
    let proof: DeltaSetProof =
        psibase::exact_pssz(proof_bytes).map_err(|e| format!("DeltaSetProof: {e}"))?;
    let db = ForkDb::new(system.clone()).map_err(msg)?;
    let mut handoff = Value::Null;
    let checked = native::verify(&db, &chain, &proof, policy, &mut handoff)?;
    Ok(Verified {
        through: checked.set.through,
        id: checked.set.id,
        reveal: checked.reveal,
        reveal_id: checked.reveal_id,
        proven: checked.proven,
        changes: checked.changes,
        handoff,
    })
}
