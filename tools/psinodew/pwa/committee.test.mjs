import {test} from "node:test";
import assert from "node:assert/strict";
import {checkCommittee,sameNames,checkHandoff} from "./committee.mjs";

const proof={
    consensus:"bft",producers:["a","b","c","d"],signers:["c","d","a"],required:3,
    finalized:8,finalId:"00000008"+"7".repeat(56),witness:11,witnessId:"0000000b"+"6".repeat(56),
};
test("checks distinct BFT quorum, including a later witness",()=>{
    checkCommittee(proof);
    checkCommittee({...proof,witness:proof.finalized,witnessId:proof.finalId});
    for (const override of [
        {witness:7},{witness:10},{signers:["a","a","d"]},{signers:["a","b"]},
        {signers:["a","b","x"]},{required:2},{producers:["a","a","c","d"]},
    ]) assert.throws(()=>checkCommittee({...proof,...override}));
});
test("requires the joint committee to satisfy its own quorum",()=>{
    const joint={...proof,nextProducers:["a","b","c","e"],nextSigners:["a","c","e"],nextRequired:3};
    checkCommittee(joint);
    assert.throws(()=>checkCommittee({...joint,nextSigners:proof.signers}));
    assert.throws(()=>checkCommittee({...joint,nextSigners:["a","c"]}));
    assert.throws(()=>checkCommittee({...proof,nextRequired:1}));
    assert(sameNames(joint.producers,[...proof.producers].reverse()));
    assert(!sameNames(joint.nextProducers,proof.producers));
});
test("a handoff has two distinct quorums tied to the certified block in the verified interval",()=>{
    const incoming=["a","b","c","e"];
    const certificate={
        start:12,end:17,commit:14,id:"0000000e"+"a".repeat(56),outgoing:proof.producers,
        incoming,outgoingVoters:["a","b","d"],incomingVoters:["a","c","e"],
        outgoingRequired:3,incomingRequired:3,
    };
    const check=override=>checkHandoff({...certificate,...override},proof,{producers:incoming,finalized:18},12);
    check({});
    for (const update of [{commit:10},{start:11},{end:21},{outgoing:incoming},
        {outgoingVoters:["a","c","e"]},{incomingVoters:["a","b","d"]},
        {incomingVoters:["a","a","b"]},{incomingRequired:2}]) assert.throws(()=>check(update));
});
