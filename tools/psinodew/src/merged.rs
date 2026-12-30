//! Authenticated fast start. No state escapes this module until the native
//! set loader accepts the directory and the tail links to the proven reveal.
use super::{finality::Verifier, hex, msg, proof, state, Replay, Result};
use psibase::{Block, BlockHeader, Checksum256, SignedBlock};
use psinode_native::{
    db::{Database, SharedDatabase},
    fork_db::BlockHeaderState,
    state_delta::Reader,
    state_delta_set::{made_of_bytes, set_directory, set_id, Entry, Kind},
    state_deltas::{apply_set_with_head_delta, finish_join, HeadDelta, SET_WITHIN_CHANGE},
    system_context::SystemContext,
    vm_engine::WasmCache,
};
use psinode_storage::{DatabaseConfig, OpenMode};
use serde_json::{json, Value};
use std::{path::Path, rc::Rc};

const LIMIT: usize = 32 << 20;

pub(super) struct Bootstrap {
    chain: Checksum256,
    policy: Checksum256,
    verified: proof::Verified,
    successor: Option<BlockHeader>,
}

fn frame<'a>(data: &mut &'a [u8]) -> Result<&'a [u8]> {
    let (n, rest) = data.split_at_checked(4).ok_or("Missing set frame length")?;
    let n = u32::from_le_bytes(n.try_into().unwrap()) as usize;
    if n == 0 {
        return Err("Empty set frame".into());
    }
    let (item, tail) = rest.split_at_checked(n).ok_or("Truncated set frame")?;
    *data = tail;
    Ok(item)
}

impl Bootstrap {
    pub fn begin(input: &[u8]) -> Result<Self> {
        if input.len() <= 68 || input.len() > LIMIT + 68 {
            return Err("Invalid set proof length".into());
        }
        let chain = input[..32].try_into().unwrap();
        let policy = input[32..64].try_into().unwrap();
        let before = u32::from_le_bytes(input[64..68].try_into().unwrap());
        if psibase::get_block_num(&chain) != 2 || policy == [0; 32] {
            return Err("Missing genesis pins".into());
        }
        // The light validator writes scratch revisions. Never use the
        // replay store (including a previous failed attempt) for this.
        let shared = SharedDatabase::open(
            Path::new(""),
            &DatabaseConfig::with_sizes(32 << 20),
            OpenMode::Temporary,
        )
        .map_err(msg)?;
        let system = Rc::new(SystemContext::new(
            shared,
            WasmCache::new(32, None).map_err(msg)?,
        ));
        let verified = proof::verify(&system, chain, policy, &input[68..])?;
        if verified.through < 2
            || verified.through >= before
            || verified.reveal <= verified.through
            || psibase::get_block_num(&verified.reveal_id) != verified.reveal
        {
            return Err("Delta proof outside requested checkpoint range".into());
        }
        Ok(Self {
            chain,
            policy,
            verified,
            successor: None,
        })
    }

    pub fn info(&self) -> Value {
        let v = &self.verified;
        json!({"through":v.through,"id":hex(&v.id),"reveal":v.reveal,
            "revealId":hex(&v.reveal_id),"proven":v.proven,"changes":v.changes,"handoff":v.handoff})
    }

    pub fn successor(&mut self, data: &[u8]) -> Result<()> {
        let block: SignedBlock = psibase::exact_pssz(data).map_err(msg)?;
        let h = &block.block.header;
        if self.successor.is_some()
            || block.block != Block::header_only(h.clone())
            || h.blockNum != self.verified.through + 1
        {
            return Err("Expected the checkpoint successor".into());
        }
        self.successor = Some(block.block.header);
        Ok(())
    }

    pub fn apply(&self, mut data: &[u8]) -> Result<Option<(Replay, Verifier, usize)>> {
        if data.len() > LIMIT {
            return Err("Oversize checkpoint".into());
        }
        let v = &self.verified;
        let directory = frame(&mut data)?;
        if set_id(directory) != v.id {
            return Err("Delta directory differs from attested ID".into());
        }
        let head = HeadDelta {
            bytes: frame(&mut data)?,
            next_header: self
                .successor
                .as_ref()
                .ok_or("Missing checkpoint successor")?,
            store: None,
        };
        let mut entries = Vec::new();
        let mut files = Vec::new();
        let mut first = 2;
        // Reconstruct the canonical directory from actual file contents, in
        // order. This binds every range, IPFS tree, length and link Tsize.
        while !data.is_empty() {
            let bytes = frame(&mut data)?;
            let reader = Reader::new(bytes).map_err(msg)?;
            if reader.first_block != first
                || reader.last_block > v.through
                || entries.len() >= directory.len() / 32
            {
                return Err("Invalid merged delta range".into());
            }
            entries.push(Entry {
                first,
                last: reader.last_block,
                // The node's merge schedule isn't a consensus input. These
                // two scheduler-only fields do not enter the UnixFS link.
                kind: Kind::Base,
                reserved: false,
                made: made_of_bytes(bytes),
            });
            files.push(bytes);
            first = reader.last_block + 1;
        }
        if first != v.through + 1 || set_directory(&entries) != directory {
            return Err("Merged delta files differ from attested directory".into());
        }
        let mut replay = Replay::empty(self.chain, v.reveal_id, v.reveal - 1)?;
        let join = match apply_set_with_head_delta(
            &replay.system,
            &replay.writer,
            &files,
            v.through,
            &head,
        ) {
            Ok(join) => join,
            Err(e) if msg(&e) == SET_WITHIN_CHANGE => return Ok(None),
            Err(e) => return Err(msg(e)),
        };
        let shared = &replay.system.shared_database;
        let revision = shared.get_head();
        {
            let db = Database::new(shared.clone(), revision.clone());
            let _read = db.start_read().map_err(msg)?;
            let status = state::status(&db)?;
            if status.chainId != self.chain
                || status.head.as_ref() != Some(&join.head)
                || join.head.header.consensusState
                    != psibase::sha256(&psio::to_pssz(&status.consensus))
            {
                return Err("Merged state does not match the pinned chain or consensus".into());
            }
        }
        finish_join(&replay.system, &replay.writer, &join.head).map_err(msg)?;
        replay.height = v.through;
        replay.prev =
            BlockHeaderState::from_revision(join.head, &replay.system, revision).map_err(msg)?;
        replay
            .prev
            .load_auth_state(&replay.system, &replay.writer)
            .map_err(msg)?;
        // Recheck the successor under the imported authority and require
        // this exact reveal, even if the provider supplies a later quorum.
        let mut verifier = Verifier::resume(&replay, self.policy, v.reveal_id)?;
        verifier.authenticate_ranges();
        Ok(Some((replay, verifier, files.len())))
    }
}
