import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {join} from "node:path";

const [validator, corpus] = process.argv.slice(2);
const wasm = new WebAssembly.Module(readFileSync(validator));
const policy = "51581206ec6382ecca39c54512d9623b19e072b125d975ca095089fffb7aea43";
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const changed = hex => { const b = Buffer.from(hex, "hex"); b[31] ^= 1; return b; };

function worker() {
    const {exports: v} = new WebAssembly.Instance(wasm, {
        clock: {monotonic_ms: () => performance.now(), unix_ms: Date.now}
    });
    return (op, ...parts) => {
        const data = Buffer.concat(parts.map(p => typeof p === "string" ? Buffer.from(p, "hex") : p));
        const ptr = v.reserve(data.length);
        new Uint8Array(v.memory.buffer, ptr, data.length).set(data);
        const size = v.step(op);
        const bytes = Buffer.from(new Uint8Array(v.memory.buffer, v.result(), size || v.step(9)));
        if (size && (op === 6 || op === 11)) return bytes;
        const value = JSON.parse(bytes);
        if (value?.error) throw Error(value.error);
        return value;
    };
}

function signedHeader(signed, header) {
    assert.equal(signed.readUInt32LE(0), 8);
    const block = 4 + signed.readUInt32LE(4);
    const offsets = block + 4;
    const start = offsets + signed.readUInt32LE(offsets);
    const end = offsets + signed.readUInt32LE(offsets + 4);
    assert.deepEqual(signed.subarray(start, end), header);
    const signature = signed.subarray(4 + signed.readUInt32LE(8));
    const tail = 44 + header.length;
    return Buffer.concat([
        u32(8), u32(8), u32(12 + tail), u32(44), u32(44), u32(tail), u32(tail),
        Buffer.alloc(32), header, signature
    ]);
}

for (const [name, height] of [["signed", 4], ["proofs", 9]]) {
    const read = file => readFileSync(join(corpus, name, file));
    const {chainId, blocks} = JSON.parse(read("index.json"));
    const at = n => blocks[n - 2];
    const packet = (n, field = "block") => signedHeader(read(at(n)[field]), read(at(n).header));
    const pin = worker()(13, packet(2));
    assert.equal(pin.chainId, chainId);
    assert.equal(pin.policy, policy);
    assert.deepEqual(pin.producers.map(p => p.name), ["alice", "bob"]);

    const begin = () => { const w = worker(); w(10, chainId, policy, chainId); return w; };
    const fresh = begin();
    const raw = [];
    for (const b of blocks) raw[b.number] = fresh(11, packet(b.number));
    const proof = fresh(12);
    const range = worker();
    range(21, chainId, policy, chainId);
    for (const b of blocks) range(11, packet(b.number));
    assert.deepEqual(range(12), proof);
    const last = worker();
    last(21, chainId, policy, chainId);
    for (const b of blocks) {
        if (b.number === height + 1) break;
        last(11, packet(b.number));
    }
    const invalid = Buffer.from(packet(height + 1));
    invalid[invalid.length - 1] ^= 1;
    assert.throws(() => { last(11, invalid); last(12); }, /signature invalid/);
    assert.equal(proof.height, height);
    assert.equal(proof.id, at(height).id);
    assert.equal(proof.witnessHeight, height + 1);
    assert.equal(proof.witnessId, at(height + 1).id);
    const wrong = worker();
    wrong(10, chainId, changed(policy), chainId);
    assert.throws(() => wrong(11, packet(2)), /policy/);
    const bad = begin();
    bad(11, packet(2));
    assert.throws(() => bad(11, packet(3, "badSignature")), /signature invalid/);
    assert.throws(() => bad(12), /No header verifier/);

    const prior = height - 1;
    const base = Math.max(2, prior - 2);
    const initial = begin();
    for (let n = 2; n <= height; ++n) initial(11, packet(n));
    const anchor = initial(12).id;
    assert.equal(anchor, at(prior).id);
    initial(0, chainId, anchor, u32(prior - 1));
    for (let n = 3; n <= prior; ++n) initial(1, raw[n]);
    for (let n = 2; n <= base; ++n) initial(15, read(at(n).delta));
    const image = initial(6);
    const digest = createHash("sha256").update(image).digest();
    function recover() {
        const w = worker();
        w(0, chainId, anchor, u32(prior - 1));
        w(7, digest, image);
        for (let n = base + 1; n <= prior; ++n) w(1, raw[n]);
        for (let n = base + 1; n < prior; ++n) w(15, read(at(n).delta));
        assert.equal(w(5).id, at(prior - 1).id);
        return w;
    }
    const fork = recover();
    fork(10, chainId, policy, changed(anchor));
    assert.throws(() => fork(11, packet(prior)), /anchor/);
    const stale = recover();
    stale(10, chainId, policy, anchor);
    stale(11, packet(prior));
    assert.throws(() => stale(12), /roll back/);
    if (name === "proofs") {
        const retired = recover();
        retired(10, chainId, policy, anchor);
        retired(11, packet(8));
        assert.throws(() => retired(11, packet(9, "badOldKey")), /signature invalid/);
    }

    const resumedRange = recover();
    resumedRange(21, chainId, policy, anchor);
    for (let n = prior; n <= height + 1; ++n) resumedRange(11, packet(n));
    assert.equal(resumedRange(17), true);
    assert.deepEqual(resumedRange(12), proof);
    const resumed = recover();
    resumed(10, chainId, policy, anchor);
    for (let n = prior; n <= height + 1; ++n) resumed(11, packet(n));
    assert.deepEqual(resumed(12), proof);
    resumed(8, proof.id, u32(prior), anchor);
    resumed(1, raw[height]);
    assert.equal(resumed(2, read(at(prior).delta)).rowHash, at(prior).rowHash);
    assert.equal(resumed(5).height, prior);
    const result = resumed(3, read(at(height).block));
    assert.equal(result.rowHash, at(height).rowHash);
    assert.equal(result.deltaHash, at(height).deltaHash);
    assert.equal(resumed(4).id, proof.id);
    console.log(name, "finalized", height, "witness", height + 1, "restored", base, "journal", prior - 1 - base);
}
