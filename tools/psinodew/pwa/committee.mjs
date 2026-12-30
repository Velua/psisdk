// Independent checks of the quorum reported by the verified worker and
// stored beside the checkpoint. Signature verification belongs to the Wasm.
import assert from "node:assert/strict";

export function sameNames(a,b) {
    return Array.isArray(a) && Array.isArray(b) && a.length===b.length &&
        new Set(a).size===a.length && a.every(n=>b.includes(n));
}

function group(names,signers,required,algorithm) {
    assert(Array.isArray(names) && names.length && names.every(name=>typeof name==="string" && name));
    assert.equal(new Set(names).size,names.length,"Duplicate producer");
    assert(Array.isArray(signers) && signers.every(name=>names.includes(name)),"Unknown signer");
    assert.equal(new Set(signers).size,signers.length,"Repeated signer");
    assert(Number.isInteger(required) && required>0 && required<=names.length);
    if (algorithm==="bft") assert.equal(required,Math.floor(2*names.length/3)+1,"Wrong BFT threshold");
    assert(signers.length>=required,"Insufficient signers");
}

export function checkCommittee(record) {
    assert(["bft","cft"].includes(record.consensus),"Unknown consensus");
    assert(Number.isSafeInteger(record.finalized) && record.finalized>=2);
    assert(Number.isSafeInteger(record.witness) && record.witness>=record.finalized,"Finality beyond the witness");
    assert.match(record.witnessId,/^[0-9a-f]{64}$/);
    assert.equal(parseInt(record.witnessId.slice(0,8),16),record.witness);
    if (record.witness===record.finalized) assert.equal(record.witnessId,record.finalId);
    group(record.producers,record.signers,record.required,record.consensus);
    if (record.nextProducers?.length) {
        group(record.nextProducers,record.nextSigners,record.nextRequired,record.nextConsensus || record.consensus);
    } else {
        assert(!record.nextSigners?.length && !record.nextRequired,"Unexpected next quorum");
    }
}

export function checkHandoff(receipt,before,after,proposal) {
    assert(receipt,"Missing verified committee handoff");
    const {start,end,commit,id,outgoing,incoming,outgoingVoters,incomingVoters,
        outgoingRequired,incomingRequired}=receipt;
    assert([start,end,commit].every(Number.isSafeInteger));
    assert(before.finalized<start && start<=commit && commit<=end && end<=after.finalized,
        "Handoff is outside the verified interval");
    if (proposal!==undefined) assert(proposal<=start,"Handoff predates the proposal");
    assert.match(id,/^[0-9a-f]{64}$/);
    assert.equal(parseInt(id.slice(0,8),16),commit);
    assert(sameNames(outgoing,before.producers),"Unexpected outgoing producers");
    assert(sameNames(incoming,after.producers),"Unexpected incoming producers");
    group(outgoing,outgoingVoters,outgoingRequired,"bft");
    group(incoming,incomingVoters,incomingRequired,"bft");
}
