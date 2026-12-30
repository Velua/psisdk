"""Stage only signed peer messages, quorum checks and producer proofs from the pinned node."""
from pathlib import Path
import sys

source, dest = map(Path, sys.argv[1:])
node = source / "rust/node"
messages = (node / "psinode-net/src/messages.rs").read_text()
serializer = (node / "psinode-net/src/serializer.rs").read_text()
fork = (node / "psinode-native/src/fork_db.rs").read_text()
bft = (node / "psinode/src/bft.rs").read_text()
snapshot = (node / "psinode/src/snapshot.rs").read_text()


def item(text, start, end="\n}", derive=False):
    mark = "\n" + start
    if text.count(mark) != 1:
        raise ValueError(f"Need exactly one declaration for {start}")
    first = text.index(mark) + 1
    last = text.index(end, first) + len(end)
    if derive:
        first = text.rindex("#[derive(", 0, first)
    return text[first:last] + "\n"


def adapt(text, old, new, count=1):
    if text.count(old) != count:
        raise ValueError(f"Unexpected native source at {old}")
    return text.replace(old, new)


code = """#![allow(non_snake_case)]
use psibase::{AccountNumber, BlockNum, Checksum256, Claim, TermNum};
use psinode_native::{
    fork_db::{ConsensusAlgorithm, ProducerSet},
    prover::Prover, system_context::SystemContext,
    verify_prover::{ListedState, VerifyProver}, Error,
};
use std::rc::Rc;

pub struct ProofChecker {
    pub system_context: Rc<SystemContext>,
}

impl ProofChecker {
"""
method = item(fork, "    pub fn verify_revision(", "\n    }")
code += adapt(method, "Result<()>", "Result<(), Error>")
code += """}
mod psinode_net {
#![allow(dead_code)]
use psibase::{AccountNumber, BlockNum, Checksum256, Claim};
"""
code += item(messages, "pub fn checksum_to_string(")
code += item(messages, "pub trait NetMessage:")
code += item(messages, "macro_rules! net_message {")
for name in ("PrepareMessage", "CommitMessage"):
    code += item(messages, f"pub struct {name} {{", "\n));", derive=True)
for name in ("ProducerConfirm", "AggregateConfirm", "BlockConfirm"):
    code += item(messages, f"pub struct {name} {{", derive=True)
code += item(serializer, "pub fn serialize_unsigned_message<")
for name in ("commit_signed_bytes", "prepare_signed_bytes"):
    code += item(serializer, f"pub fn {name}(")
code += """}
pub use psinode_net::{BlockConfirm, ProducerConfirm};
"""
code += item(bft, "pub fn is_leader_of(")
code += adapt(item(bft, "pub(crate) fn verify_msig("), "&ForkDb", "&ProofChecker")
code += item(snapshot, "pub fn confirm_counts(")
code += item(snapshot, "pub fn too_many_signatures(")
verify = adapt(item(snapshot, "pub fn verify_block_data("), "&ForkDb", "&ProofChecker")
code += adapt(verify, "crate::bft::verify_msig(", "verify_msig(", 2)
(dest / "native_bft.rs").write_text(code)
