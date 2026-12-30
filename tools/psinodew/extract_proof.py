"""Stage the pinned node's attested delta set and snapshot consensus checks for Wasm."""
from pathlib import Path
import sys


def item(text, start):
    marker = "\n" + start
    if text.count(marker) != 1:
        raise ValueError(f"Expected one native declaration starting with {start}")
    first = text.index(marker) + 1
    return text[first:text.index("\n}", first) + 2] + "\n"


def adapt(text, old, new, count=1):
    if text.count(old) != count:
        raise ValueError(f"Unexpected native verifier source at {old}")
    return text.replace(old, new)


def use_bft(text, count):
    # extract_bft.py uses a minimal ProofChecker with the same system context
    # and the original ForkDb::verify_revision method.
    return adapt(text, "crate::bft::verify_msig(\n                chain,",
                 "native_bft::verify_msig(\n                &checker(chain),", count)


source, dest = map(Path, sys.argv[1:])
node = source / "rust/node/psinode/src"
delta = (node / "delta_proof.rs").read_text()
snapshot = (node / "snapshot.rs").read_text()
code = use_bft(item(snapshot, "pub fn light_verify("), 2)
code += item(delta, "pub struct Attested {")
verify = use_bft(item(delta, "pub fn verify("), 1)
# The browser pins the initial signing policy as well as the chain ID.
# Record the latest checked joint quorum for display. All native checks,
# including writes to the disposable verifier database, remain in force.
verify = adapt(verify, "    proof: &DeltaSetProof,",
               "    proof: &DeltaSetProof,\n    policy: Checksum256,\n    handoff: &mut Value,")
verify = adapt(verify, "        let num = block.block.header.blockNum;",
               "        check_header(i, &block, policy)?;\n        let num = block.block.header.blockNum;")
verify = adapt(verify, "crate::snapshot::light_verify(c, s, i, b)",
               "checked_change(c, s, i, b, handoff)")
(dest / "native_proof.rs").write_text(code + verify)
