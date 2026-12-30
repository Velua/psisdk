use super::{hex, msg, Replay, Result};
use psibase::{
    get_block_num, Block, BlockInfo, Checksum256, Consensus, ConsensusData, JointConsensus,
    PendingConsensus, SignedBlock, StateDeltaRef,
};
use psinode_native::{
    db::{SharedDatabase, WriterPtr},
    fork_db::{validate_block_signature, BlockHeaderState, MAX_FINALITY_DISTANCE},
    header_validation,
    system_context::SystemContext,
    vm_engine::WasmCache,
};
use psinode_storage::{DatabaseConfig, OpenMode};
use serde_json::{json, Value};
use std::{collections::VecDeque, path::Path, rc::Rc};

fn check_policy(consensus: &Consensus) -> Result<()> {
    if !matches!(consensus.data, ConsensusData::CftConsensus(_))
        || consensus.aggregateFinality.is_some()
    {
        return Err("Only signed CFT consensus is supported".into());
    }
    let mut names = std::collections::BTreeSet::new();
    let producers = consensus.data.producers();
    if producers.is_empty()
        || producers
            .iter()
            .any(|p| p.auth.names_no_code() || p.auth.rawData.is_empty() || !names.insert(p.name))
    {
        return Err("Expected distinct producers with signing claims".into());
    }
    header_validation::check_claims_are_listed(consensus).map_err(msg)
}

fn policy_hash(consensus: &Consensus) -> Checksum256 {
    psibase::sha256(&psio::to_pssz(consensus))
}

pub(super) fn inspect(genesis: &[u8]) -> Result<Value> {
    let signed: SignedBlock = psibase::exact_pssz(genesis).map_err(msg)?;
    let packed = psibase::packed_signed_block_header_bytes(genesis).map_err(msg)?;
    let id = psibase::packed_header_block_id(packed).map_err(msg)?;
    let h = &signed.block.header;
    if h.blockNum != 2 || h.previous != [0; 32] || h.commitNum != 2 {
        return Err("Expected genesis signed block".into());
    }
    let policy = h.newConsensus.as_ref().ok_or("Missing genesis policy")?;
    check_policy(policy)?;
    let producers: Vec<_> = policy.data.producers().iter().map(|p| {
        json!({"name": p.name.to_string(), "verifier": hex(&p.auth.verifier), "rawData": hex(&p.auth.rawData)})
    }).collect();
    Ok(json!({
        "chainId": hex(&id), "policy": hex(&policy_hash(policy)),
        "consensus": "cft", "producers": producers
    }))
}

pub(super) struct Verifier {
    chain: Checksum256,
    policy: Checksum256,
    anchor: Checksum256,
    system: Rc<SystemContext>,
    writer: WriterPtr,
    prev: BlockHeaderState,
    expected_delta: Option<StateDeltaRef>,
    pending: VecDeque<Checksum256>,
    signed: bool,
    failed: bool,
}

impl Verifier {
    pub(super) fn new(chain: Checksum256, policy: Checksum256) -> Result<Self> {
        if get_block_num(&chain) != 2 || policy == [0; 32] {
            return Err("Expected trusted genesis and producer policy".into());
        }
        let shared = SharedDatabase::open(
            Path::new(""),
            &DatabaseConfig::with_sizes(32 << 20),
            OpenMode::Temporary,
        )
        .map_err(msg)?;
        let writer = shared.create_writer();
        let system = Rc::new(SystemContext::new(
            shared.clone(),
            WasmCache::new(32, None).map_err(msg)?,
        ));
        let mut prev = BlockHeaderState::initial();
        prev.revision = Some(shared.get_head());
        prev.load_auth_state(&system, &writer).map_err(msg)?;
        Ok(Self {
            chain,
            policy,
            anchor: chain,
            system,
            writer,
            prev,
            expected_delta: None,
            pending: VecDeque::new(),
            signed: false,
            failed: false,
        })
    }

    pub(super) fn resume(r: &Replay, policy: Checksum256, anchor: Checksum256) -> Result<Self> {
        let id = *r.prev.block_id();
        if policy == [0; 32]
            || r.height < 2
            || r.height != get_block_num(&id)
            || r.system.shared_database.get_head().block_id() != Some(&id)
            || get_block_num(&anchor) < r.height
            || (get_block_num(&anchor) == r.height && anchor != id)
        {
            return Err("Invalid finalized checkpoint or anchor".into());
        }
        if r.height == 2 {
            if id != r.chain
                || r.prev.info.header.newConsensus.as_ref().map(policy_hash) != Some(policy)
            {
                return Err("Stored genesis policy mismatch".into());
            }
        } else {
            check_policy(&r.prev.producers.consensus)?;
        }
        if let Some(next) = &r.prev.next_producers {
            check_policy(&next.consensus)?;
        }
        let reference = r
            .system
            .shared_database
            .get_delta_reference(&r.writer, &id)
            .map_err(msg)?
            .ok_or("Missing checkpoint delta")?;
        Ok(Self {
            chain: r.chain,
            policy,
            anchor,
            system: r.system.clone(),
            writer: r.writer.clone(),
            prev: r.prev.clone(),
            expected_delta: Some(reference),
            pending: VecDeque::from([id]),
            signed: false,
            failed: false,
        })
    }

    pub(super) fn push(&mut self, bytes: &[u8]) -> Result<()> {
        if self.failed {
            return Err("Finality verification failed previously".into());
        }
        self.failed = true;
        let signed: SignedBlock = psibase::exact_pssz(bytes).map_err(msg)?;
        let packed = psibase::packed_signed_block_header_bytes(bytes).map_err(msg)?;
        let id = psibase::packed_header_block_id(packed).map_err(msg)?;
        let h = &signed.block.header;
        if signed.block != Block::header_only(h.clone()) || signed.auxConsensusData.is_some() {
            return Err("Expected header-only CFT SignedBlock".into());
        }
        if self.prev.block_num().checked_add(1) != Some(h.blockNum)
            || self.prev.block_id() != &h.previous
            || (h.blockNum > 2 && h.time <= self.prev.info.header.time)
            || (h.blockNum > 2) != h.previousDelta.is_some()
            || (self.expected_delta.is_some() && self.expected_delta != h.previousDelta)
        {
            return Err("Signed header does not extend verified chain".into());
        }
        if h.blockNum == get_block_num(&self.anchor) && id != self.anchor {
            return Err("Finalized anchor mismatch".into());
        }
        if h.commitNum < 2
            || h.commitNum > h.blockNum
            || h.commitNum < self.prev.info.header.commitNum
            || h.blockNum - h.commitNum > MAX_FINALITY_DISTANCE
        {
            return Err("Invalid CFT commit height or finality distance".into());
        }
        if let Some(next) = &h.newConsensus {
            check_policy(next)?;
        } else if h.authCode.is_some() {
            return Err("Unexpected authentication code".into());
        }
        if h.blockNum == 2 {
            if id != self.chain
                || h.commitNum != 2
                || !signed.signature.is_empty()
                || h.newConsensus.as_ref().map(policy_hash) != Some(self.policy)
            {
                return Err("Genesis or producer policy mismatch".into());
            }
        } else {
            let active = if self.prev.ends_joint_consensus() {
                self.prev
                    .next_producers
                    .as_ref()
                    .ok_or("Missing active producer policy")?
            } else {
                &self.prev.producers
            };
            if !active.is_producer(h.producer) || signed.signature.is_empty() {
                return Err("Missing signature from an active CFT producer".into());
            }
        }
        let info = BlockInfo {
            blockId: id,
            header: signed.block.header,
        };
        validate_block_signature(&self.system, &self.prev, &info, &signed.signature)
            .map_err(msg)?;
        let next = BlockHeaderState::next(&self.system, &self.writer, &self.prev, info, None)
            .map_err(msg)?;
        let consensus = JointConsensus {
            current: next.producers.consensus.clone(),
            next: next.next_producers.as_ref().map(|set| PendingConsensus {
                consensus: set.consensus.clone(),
                blockNum: next.next_producers_block_num,
            }),
        };
        let h = &next.info.header;
        if h.consensusState != psibase::sha256(&psio::to_pssz(&consensus)) {
            return Err("Signed header consensus commitment mismatch".into());
        }
        if h.blockNum > 2 && (h.commitNum == h.blockNum) != next.single_producer() {
            return Err("Invalid CFT self-commit".into());
        }
        self.pending.push_back(id);
        while self
            .pending
            .front()
            .is_some_and(|key| get_block_num(key) < h.commitNum)
        {
            self.pending.pop_front();
        }
        self.signed = h.blockNum > 2;
        self.expected_delta = None;
        self.prev = next;
        self.failed = false;
        Ok(())
    }

    pub(super) fn finish(&self) -> Result<Value> {
        let h = &self.prev.info.header;
        if self.failed || !self.signed {
            return Err("No authenticated CFT finality witness".into());
        }
        if h.commitNum < get_block_num(&self.anchor) {
            return Err("Finality would roll back a verified anchor".into());
        }
        let id = self
            .pending
            .front()
            .filter(|key| get_block_num(key) == h.commitNum)
            .ok_or("CFT witness did not commit a supplied ancestor")?;
        Ok(json!({
            "chainId": hex(&self.chain), "policy": hex(&self.policy),
            "consensus": "cft", "height": h.commitNum, "id": hex(id),
            "witnessHeight": h.blockNum, "witnessId": hex(self.prev.block_id()),
            "producer": h.producer.to_string()
        }))
    }
}
