import {noPager} from "../opfs.mjs";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {join} from "node:path";

const [wasmFile, capture, mode, pinFile] = process.argv.slice(2);
const wasm = new WebAssembly.Module(readFileSync(wasmFile));
const read = name => readFileSync(join(capture, name));
const rows = read("headers.jsonl").toString().trim().split("\n").map(line => JSON.parse(line));
const stream = read("headers.pssz");
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const one = Buffer.of(1);
const threshold = names => Math.floor(2 * names.length / 3) + 1;
const genesis = {chainId: rows[0].id, policy: rows[0].policy};
if (pinFile) assert.deepEqual(genesis, JSON.parse(readFileSync(pinFile)));
const pins = [genesis.chainId, genesis.policy, genesis.chainId].map(h => Buffer.from(h, "hex"));
const row = n => rows[n - 2];

function worker() {
    const {exports: v} = new WebAssembly.Instance(wasm, {
        pager: noPager,
        clock: {monotonic_ms: () => performance.now(), unix_ms: Date.now}
    });
    return (op, data = Buffer.alloc(0)) => {
        const ptr = v.reserve(data.length);
        new Uint8Array(v.memory.buffer, ptr, data.length).set(data);
        const size = v.step(op);
        if (op === 11 && size) return;
        const bytes = Buffer.from(v.memory.buffer, v.result(), size || v.step(9));
        const value = JSON.parse(bytes);
        if (value?.error) throw Error(value.error);
        return value;
    };
}

function votes(bytes) {
    const count = bytes.readUInt32LE(0) / 4;
    assert(Number.isInteger(count) && count <= bytes.length / 4);
    return Array.from({length: count}, (_, i) => bytes.subarray(bytes.readUInt32LE(4 * i),
        i + 1 < count ? bytes.readUInt32LE(4 * i + 4) : bytes.length));
}

function packVotes(list) {
    let offset = list.length * 4;
    return Buffer.concat([...list.map(v => {
        const start = u32(offset);
        offset += v.length;
        return start;
    }), ...list]);
}

function packet(bytes) {
    const fixed = bytes.readUInt32LE(0);
    assert(fixed === 8 || fixed === 12);
    const offset = i => 4 + bytes.readUInt32LE(i);
    const block = bytes.subarray(offset(4), offset(8));
    const signature = bytes.subarray(offset(8), fixed === 8 ? bytes.length : offset(12));
    if (fixed === 8) return {block, signature};
    assert.equal(bytes[offset(12)], 1);
    const proof = bytes.subarray(offset(12) + 1);
    const end = proof.readUInt32LE(0) === 12 ? 4 + proof.readUInt32LE(12) : proof.length;
    const commits = votes(proof.subarray(4 + proof.readUInt32LE(8), end));
    const next = end === proof.length ? null : votes(proof.subarray(end + 1));
    return {block, signature, num: proof.readUInt32LE(4), commits, next};
}

function pack({block, signature, num, commits, next}) {
    if (!commits) return Buffer.concat([u32(8), u32(8), u32(8 + block.length), block, signature]);
    const head = 12 + block.length;
    const votes = packVotes(commits);
    const fixed = next ? 12 : 8;
    return Buffer.concat([u32(12), u32(12), u32(head), u32(head + signature.length), block, signature,
        one, u32(fixed), u32(num), u32(fixed), ...(next ? [u32(fixed + votes.length), votes, one,
            packVotes(next)] : [votes])]);
}

let offset = 0, change;
const handoffs = [];
for (const [i, r] of rows.entries()) {
    const length = stream.readUInt32LE(offset);
    offset += 4;
    r.wire = stream.subarray(offset, offset + length);
    offset += length;
    assert.equal(r.height, i + 2);
    assert.equal(r.wire.length, r.bytes);
    r.packet = packet(r.wire);
    assert.deepEqual(pack(r.packet), r.wire);
    assert.equal(r.packet.num, r.proof?.for);
    assert.equal(r.packet.commits?.length, r.proof?.commits.length);
    assert.equal(r.packet.next?.length, r.proof?.next?.length);
    if (r.set) change = r;
    if (change && r.commit >= change.height) {
        if (r.proof?.next) handoffs.push({start: change, end: r});
        change = null;
    }
}
assert.equal(offset, stream.length);
const direct = rows.filter(r => r.proof && !r.proof.next && r.proof.for === r.height);
assert(direct.length >= 2, "Need two native direct BFT confirmations");
const first = direct[0], last = direct.at(-1);
const carriers = new Set(handoffs.map(h => h.end.height));
if (mode === "--rotation") assert(handoffs.length, "Expected BFT producer rotation");

function before(target, opcode = 10) {
    const w = worker();
    w(opcode, Buffer.concat(pins));
    for (const r of rows) {
        if (r.height === target.height) return w;
        w(11, carriers.has(r.height) ? r.wire : pack({...r.packet, commits: null}));
    }
    assert.fail("Missing target header");
}

function quorum(set, signers, required, expected) {
    assert.equal(required, threshold(set));
    assert.deepEqual(signers, expected);
    assert.equal(new Set(signers).size, signers.length);
    assert(signers.length >= required && signers.every(name => set.includes(name)));
}

function checkTip(r) {
    const w = before(r);
    w(11, r.wire);
    const proof = w(12);
    assert.equal(proof.consensus, "bft");
    assert.equal(proof.witnessHeight, r.height);
    assert.equal(proof.witnessId, r.id);
    assert.equal(proof.height, r.proof.for);
    assert.equal(proof.id, row(r.proof.for).id);
    quorum(proof.producers, proof.signers, proof.required, r.proof.commits);
    if (r.proof.next) quorum(proof.nextProducers, proof.nextSigners, proof.nextRequired, r.proof.next);
    return proof;
}

// Verify the complete native stream as well as the sparse case below.
const complete = worker();
complete(10, Buffer.concat(pins));
assert.equal(complete(17), false);
for (const r of rows) complete(11, r.wire);
assert.equal(complete(17), true);
const chain = complete(12);
assert.equal(chain.witnessId, rows.at(-1).id);
assert.equal(chain.id, row(chain.height).id);
// Both validation paths must select the same certified block, signer sets
// and handoff. Exercise both explicit range sealing and direct finish.
const linked = worker();
linked(21, Buffer.concat(pins));
for (const r of rows) linked(11, r.wire);
assert.equal(linked(17), true);
assert.deepEqual(linked(12), chain);
const endProof = checkTip(last);
if (last === rows.at(-1)) assert.deepEqual(chain, endProof);
const noProof = before(last);
noProof(11, pack({...last.packet, commits: null}));
assert(noProof(12).height < last.height, "A signed leader header alone must not finalize a BFT block");
const rejected = [];
function reject(name, target, edits, pattern) {
    const w = before(target);
    const data = pack({...target.packet, ...edits});
    assert.throws(() => w(11, data), pattern, name);
    assert.throws(() => w(12), /No header verifier/, name);
    const range = before(target, 21);
    assert.throws(() => {
        range(11, data);
        range(17);
    }, pattern, name + " in linked range");
    assert.throws(() => range(12), /No header verifier/);
    rejected.push(name);
}
const flip = bytes => {
    const result = Buffer.from(bytes);
    result[result.length - 1] ^= 1;
    return result;
};
// A missing interior header breaks the ancestry before the endpoint.
const gap = before(first, 21);
assert.throws(() => gap(11, row(first.height + 1).wire), /extend verified chain/);
assert.throws(() => gap(12), /No header verifier/);
const commits = first.packet.commits;
assert(commits.length >= 2);
reject("bad producer signature", first, {signature: flip(first.packet.signature)}, /signature invalid/);
reject("bad commit signature", first, {commits: [flip(commits[0]), ...commits.slice(1)]}, /signature invalid/);
reject("insufficient commits", first, {commits: commits.slice(0, 1)}, /Not enough confirmations/);
reject("repeated signer", first, {commits: [commits[0], commits[0], ...commits.slice(2)]}, /ordered by producer/);
reject("wrong block", first, {num: first.height + 1}, /Missing ancestor|out of range/);
reject("old votes", last, {commits}, /signature invalid|Not a valid producer/);
for (const {start, end} of handoffs) {
    const proof = checkTip(end);
    const badStart = before(start, 21);
    assert.throws(() => badStart(11, pack({...start.packet, signature:flip(start.packet.signature)})),
        /signature invalid/);
    const badEnd = before(end, 21);
    assert.throws(() => badEnd(11, pack({...end.packet, signature:flip(end.packet.signature)})),
        /signature invalid/);
    // A legal earlier joint certificate in the end header proves only
    // its named block. A later final block must confirm the handoff.
    if (start.height < end.height && start.proof?.next && start.proof.for === start.height &&
        start.height >= end.commit) {
        const earlier = pack({...end.packet, num:start.height, commits:start.packet.commits,
            next:start.packet.next});
        const carried = before(end, 21);
        carried(11, earlier);
        const indirect = carried(12);
        assert.equal(indirect.id, start.id);
        assert.equal(indirect.witnessId, end.id);
        assert.notEqual(indirect.handoff?.id, start.id);
        if (row(end.height + 1)?.proof?.for === end.height + 1) {
            const extension = before(end, 21);
            extension(11, earlier);
            extension(11, row(end.height + 1).wire);
            assert.equal(extension(12).handoff.id, start.id);
        }
    }
    assert.deepEqual([...proof.nextProducers].sort(), [...start.set].sort());
    reject("missing transition proof", end, {commits: null}, /Missing BFT proof/);
    reject("missing next quorum", end, {next: null}, /nextCommits required/);
    reject("insufficient next quorum", end, {next: end.packet.next.slice(0, 1)}, /Not enough confirmations/);
    reject("bad next signature", end, {next: [flip(end.packet.next[0]), ...end.packet.next.slice(1)]},
        /signature invalid/);
}
// With no proof for the scanned tail, report the actual earlier
// authenticated carrier rather than the most recently fetched header.
if (last.height > first.height + 1 && !carriers.has(last.height)) {
    const sparse = worker();
    sparse(21, Buffer.concat(pins));
    for (const r of rows) {
        sparse(11, r === last ? pack({...r.packet,commits:null}) : r.wire);
        if (r === last) break;
    }
    const prior = sparse(12);
    assert(prior.height < last.height && prior.witnessHeight < last.height);
    assert.equal(prior.witnessId, row(prior.witnessHeight).id);
}
if (handoffs.length) {
    const {start, end} = handoffs.at(-1);
    const h = endProof.handoff;
    assert.equal(h.start, start.height);
    assert.equal(h.end, end.height);
    assert.equal(h.commit, end.proof.for);
    assert.equal(h.id, row(h.commit).id);
    quorum(h.outgoing, h.outgoingVoters, h.outgoingRequired, end.proof.commits);
    quorum(h.incoming, h.incomingVoters, h.incomingRequired, end.proof.next);
    assert.deepEqual(h.incoming, endProof.producers);
}
console.log(JSON.stringify({proof: endProof, headers: rows.length, handoffs: handoffs.length, rejected}));
