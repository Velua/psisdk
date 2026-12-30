#[path = "native_bft.rs"]
pub(super) mod native_bft;

use super::{hex, msg, Replay, Result};
use psibase::{
    get_block_num, AccountNumber, Block, BlockInfo, Checksum256, Consensus, ConsensusData,
    JointConsensus, PendingConsensus, SignedBlock, StateDeltaRef,
};
use psinode_native::{
    db::{SharedDatabase, WriterPtr},
    fork_db::{
        validate_block_signature, BlockHeaderState, ConsensusAlgorithm, ProducerSet,
        MAX_FINALITY_DISTANCE,
    },
    header_validation,
    system_context::SystemContext,
    vm_engine::WasmCache,
};
use psinode_storage::{DatabaseConfig, OpenMode};
use serde_json::{json, Value};
use std::{collections::VecDeque, path::Path, rc::Rc};

pub(super) fn check_policy(consensus: &Consensus) -> Result<()> {
    if consensus.aggregateFinality.is_some() {
        return Err("Aggregate finality is unsupported".into());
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
        "consensus": match &policy.data { ConsensusData::CftConsensus(_) => "cft", ConsensusData::BftConsensus(_) => "bft" }, "producers": producers
    }))
}

#[derive(Clone)]
struct Pending {
    id: Checksum256,
    state_hash: Checksum256,
    producers: Rc<ProducerSet>,
    next: Option<Rc<ProducerSet>>,
}

impl From<&BlockHeaderState> for Pending {
    fn from(state: &BlockHeaderState) -> Self {
        Self {
            id: *state.block_id(),
            state_hash: state.info.header.consensusState,
            producers: state.producers.clone(),
            next: state.next_producers.clone(),
        }
    }
}

// One provisional endpoint, even when the server sends a proof for every
// block. Keep its own parent and committed block: the latter can be older
// than the carrier and may leave the rolling commit window before flush.
struct Endpoint {
    parent: BlockHeaderState,
    carrier: BlockHeaderState,
    signature: Vec<u8>,
    committed: Pending,
    certificate: Option<Vec<u8>>,
}

struct Witness {
    carrier: Checksum256,
    author: AccountNumber,
    id: Checksum256,
    producers: Rc<ProducerSet>,
    signers: Vec<AccountNumber>,
    next: Option<(Rc<ProducerSet>, Vec<AccountNumber>)>,
}

fn names(set: &ProducerSet) -> Vec<String> {
    set.active_producers
        .keys()
        .map(ToString::to_string)
        .collect()
}

fn signers(votes: &[native_bft::ProducerConfirm]) -> Result<Vec<AccountNumber>> {
    votes
        .iter()
        .map(|v| {
            if v.signature.is_empty() {
                Err("Missing BFT commit signature".into())
            } else {
                Ok(v.producer)
            }
        })
        .collect()
}

pub(super) struct Verifier {
    chain: Checksum256,
    policy: Checksum256,
    anchor: Checksum256,
    system: Rc<SystemContext>,
    writer: WriterPtr,
    prev: BlockHeaderState,
    expected_delta: Option<StateDeltaRef>,
    pending: VecDeque<Pending>,
    finalized: Option<Witness>,
    linked: bool,
    endpoint: Option<Endpoint>,
    // Publish a handoff only after the carrier itself has become final.
    handoffs: VecDeque<(u32, Value)>,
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
            finalized: None,
            linked: false,
            endpoint: None,
            handoffs: VecDeque::new(),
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
            pending: VecDeque::from([Pending::from(&r.prev)]),
            finalized: None,
            linked: false,
            endpoint: None,
            handoffs: VecDeque::new(),
            failed: false,
        })
    }

    pub(super) fn authenticate_ranges(&mut self) {
        self.linked = true;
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
        if signed.block != Block::header_only(h.clone()) {
            return Err("Expected header-only SignedBlock".into());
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
            return Err("Invalid commit height or finality distance".into());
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
                return Err("Missing signature from an active producer".into());
            }
        }
        let info = BlockInfo {
            blockId: id,
            header: signed.block.header,
        };
        // The announcement supplies the next verifier code. Authenticate it
        // under the *previous* authority before loading any of those bytes.
        let announcement = info.header.newConsensus.is_some();
        if !self.linked || announcement {
            validate_block_signature(&self.system, &self.prev, &info, &signed.signature)
                .map_err(msg)?;
        }
        let next = BlockHeaderState::next(&self.system, &self.writer, &self.prev, info, None)
            .map_err(msg)?;
        let h = &next.info.header;
        let expected =
            if announcement || self.prev.ends_joint_consensus() || self.expected_delta.is_some() {
                let consensus = JointConsensus {
                    current: next.producers.consensus.clone(),
                    next: next.next_producers.as_ref().map(|set| PendingConsensus {
                        consensus: set.consensus.clone(),
                        blockNum: next.next_producers_block_num,
                    }),
                };
                psibase::sha256(&psio::to_pssz(&consensus))
            } else {
                // BlockHeaderState::next shares both sets until a boundary.
                self.prev.info.header.consensusState
            };
        if h.consensusState != expected {
            return Err("Signed header consensus commitment mismatch".into());
        }
        if h.blockNum > 2 && (h.commitNum == h.blockNum) != next.single_producer() {
            return Err("Invalid producer self-commit".into());
        }
        let bft = next.producers.algorithm == ConsensusAlgorithm::Bft;
        if bft && !native_bft::is_leader_of(&next.producers, h.term, h.producer) {
            return Err("Wrong BFT leader".into());
        }
        self.pending.push_back(Pending::from(&next));
        while self
            .pending
            .front()
            .is_some_and(|block| get_block_num(&block.id) < h.commitNum)
        {
            self.pending.pop_front();
        }
        let boundary = next.ends_joint_consensus();
        if self.linked && boundary && !announcement {
            validate_block_signature(&self.system, &self.prev, &next.info, &signed.signature)
                .map_err(msg)?;
        }
        let certificate = signed.auxConsensusData;
        let committed = if bft {
            if let Some(aux) = &certificate {
                let (num, _, _) = native_bft::confirm_counts(aux).map_err(msg)?;
                let held = self
                    .pending
                    .iter()
                    .find(|block| get_block_num(&block.id) == num);
                // A resumed follower need not reconstruct confirmations older
                // than its trusted prefix. Never omit a mandatory joint proof.
                if self.linked && !boundary && num <= get_block_num(&self.anchor) {
                    None
                } else {
                    Some(held.ok_or("Missing ancestor for BFT commit")?.clone())
                }
            } else if next.needs_irreversible_signature() {
                return Err("Missing BFT proof at the end of a producer change".into());
            } else {
                None
            }
        } else if certificate.is_some() {
            return Err("Unexpected consensus data under CFT".into());
        } else {
            self.pending
                .front()
                .filter(|b| h.blockNum > 2 && get_block_num(&b.id) == h.commitNum)
                .cloned()
        };
        if let Some(held) = committed {
            if !self.linked || boundary || announcement {
                // A handoff cannot defer authorization to the committee it installs.
                self.certify(&next, &held, certificate.as_deref())?;
                if self
                    .endpoint
                    .as_ref()
                    .is_some_and(|e| get_block_num(&e.committed.id) <= get_block_num(&held.id))
                {
                    self.endpoint = None;
                }
            } else if self
                .endpoint
                .as_ref()
                .is_none_or(|e| get_block_num(&e.committed.id) <= get_block_num(&held.id))
            {
                self.endpoint = Some(Endpoint {
                    parent: self.prev.clone(),
                    carrier: next.clone(),
                    signature: signed.signature,
                    committed: held,
                    certificate,
                });
            }
        }
        self.expected_delta = None;
        self.prev = next;
        self.failed = false;
        Ok(())
    }

    fn record(&mut self, witness: Witness) {
        if self
            .finalized
            .as_ref()
            .is_none_or(|old| get_block_num(&old.id) <= get_block_num(&witness.id))
        {
            while self.handoffs.len() > 1 && self.handoffs[1].0 <= get_block_num(&witness.id) {
                self.handoffs.pop_front();
            }
            self.finalized = Some(witness);
        }
    }

    // A provisional endpoint never reaches finish(), the state engine or
    // durable storage without the producer signature and (for BFT) quorum.
    fn flush(&mut self) -> Result<()> {
        if let Some(e) = self.endpoint.take() {
            validate_block_signature(&self.system, &e.parent, &e.carrier.info, &e.signature)
                .map_err(msg)?;
            self.certify(&e.carrier, &e.committed, e.certificate.as_deref())?;
        }
        Ok(())
    }

    fn certify(
        &mut self,
        carrier: &BlockHeaderState,
        held: &Pending,
        certificate: Option<&[u8]>,
    ) -> Result<()> {
        let num = get_block_num(&held.id);
        if carrier.producers.algorithm == ConsensusAlgorithm::Cft {
            self.record(Witness {
                carrier: *carrier.block_id(),
                author: carrier.info.header.producer,
                id: held.id,
                producers: carrier.producers.clone(),
                signers: vec![carrier.info.header.producer],
                next: None,
            });
            return Ok(());
        }
        let aux = certificate.ok_or("Missing BFT certificate")?;
        let h = &carrier.info.header;
        if carrier.needs_irreversible_signature() && held.state_hash != h.consensusState {
            return Err("BFT proof belongs to a different producer change".into());
        }
        let checker = native_bft::ProofChecker {
            system_context: self.system.clone(),
        };
        native_bft::verify_block_data(
            &checker,
            h.commitNum,
            h.blockNum,
            &held.producers,
            held.next.as_deref(),
            &|n| {
                if n == num {
                    Ok(held.id)
                } else {
                    Err(psinode_native::Error::msg("Wrong BFT commit height"))
                }
            },
            aux,
        )
        .map_err(msg)?;
        let proof: native_bft::BlockConfirm = psibase::exact_pssz(aux).map_err(msg)?;
        if proof.aggregate.is_some() || proof.nextAggregate.is_some() {
            return Err("Aggregate finality is unsupported".into());
        }
        let next = match (&held.next, &proof.nextCommits) {
            (Some(producers), Some(commits)) => Some((producers.clone(), signers(commits)?)),
            (None, None) => None,
            _ => return Err("Inconsistent BFT joint proof".into()),
        };
        if carrier.ends_joint_consensus() {
            let (incoming, votes) = next.as_ref().ok_or("Missing incoming quorum")?;
            // Keep the last transition and any newer ones still being finalized.
            self.handoffs.push_back((h.blockNum, json!({
                "start": carrier.next_producers_block_num, "end": h.blockNum, "commit": num,
                "id": hex(&held.id), "outgoing": names(&held.producers),
                "incoming": names(incoming),
                "outgoingVoters": proof.commits.iter().map(|v| v.producer.to_string()).collect::<Vec<_>>(),
                "incomingVoters": votes.iter().map(ToString::to_string).collect::<Vec<_>>(),
                "outgoingRequired": held.producers.threshold(), "incomingRequired": incoming.threshold()
            })));
        }
        self.record(Witness {
            carrier: *carrier.block_id(),
            author: carrier.info.header.producer,
            id: held.id,
            producers: held.producers.clone(),
            signers: signers(&proof.commits)?,
            next,
        });
        Ok(())
    }

    // A network hint may be newer than every available certificate.
    // Preserve the streaming verifier across ranges that contain no proof.
    pub(super) fn advanced(&mut self) -> Result<bool> {
        self.flush()?;
        Ok(!self.failed
            && self
                .finalized
                .as_ref()
                .is_some_and(|proof| get_block_num(&proof.id) > get_block_num(&self.anchor)))
    }

    pub(super) fn finish(&mut self) -> Result<Value> {
        self.flush()?;
        if self.failed {
            return Err("Finality verification failed previously".into());
        }
        let Some(proof) = &self.finalized else {
            return Err(
                if self.prev.producers.algorithm == ConsensusAlgorithm::Bft {
                    "No authenticated BFT finality witness"
                } else {
                    "No authenticated CFT finality witness"
                }
                .into(),
            );
        };
        let height = get_block_num(&proof.id);
        if height < get_block_num(&self.anchor) {
            return Err("Finality would roll back a verified anchor".into());
        }
        let bft = proof.producers.algorithm == ConsensusAlgorithm::Bft;
        let mut result = json!({
            "chainId": hex(&self.chain), "policy": hex(&self.policy),
            "consensus": if bft { "bft" } else { "cft" }, "height": height, "id": hex(&proof.id),
            "witnessHeight": get_block_num(&proof.carrier), "witnessId": hex(&proof.carrier),
            "producer": proof.author.to_string(), "producers": names(&proof.producers),
            "signers": proof.signers.iter().map(ToString::to_string).collect::<Vec<_>>(),
            "required": if bft { proof.producers.threshold() } else { 1 }
        });
        if let Some((set, votes)) = &proof.next {
            result["nextConsensus"] = json!(if set.algorithm == ConsensusAlgorithm::Bft {
                "bft"
            } else {
                "cft"
            });
            result["nextProducers"] = json!(names(set));
            result["nextSigners"] =
                json!(votes.iter().map(ToString::to_string).collect::<Vec<_>>());
            result["nextRequired"] = json!(set.threshold());
        }
        if let Some((_, handoff)) = self.handoffs.iter().rev().find(|(end, _)| *end <= height) {
            result["handoff"] = handoff.clone();
        }
        Ok(result)
    }
}
