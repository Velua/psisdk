// A folder somebody stored in an account's files before the capture, read
// back through the node module the way a page reads it: the listing by the
// folder's handle, then every file by its own handle, each missing leaf
// restored from the export's chunk folder. Every file must equal the one on
// this computer. A file of more than one chunk is answered by the file
// store as rows for the node to send, so this is also the check of that.
//   node live/verify-stored.mjs PSINODEW_WASM CAPTURE_DIR CID_DIR HANDLE=FOLDER [HANDLE=FOLDER...]
import {noPager} from "../opfs.mjs";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFileSync, readdirSync} from "node:fs";
import {join} from "node:path";

const [file, dir, cids, ...pairs] = process.argv.slice(2);
assert(pairs.length > 0 && pairs.every(p => /^bafybei[a-z2-7]{52}=./.test(p)), "HANDLE=FOLDER");
const read = name => readFileSync(join(dir, name));
const {chainId, policy} = JSON.parse(read("pin.json"));
const native = JSON.parse(read("native.json"));
const digest = data => createHash("sha256").update(data).digest("hex");
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const hex = s => Buffer.from(s, "hex");
function frames(b) {
    const parts = [];
    for (let i = 0; i < b.length;) {
        const n = b.readUInt32LE(i);
        i += 4;
        if (!n || n > b.length - i) throw Error("Truncated file in capture");
        parts.push(b.subarray(i, i + n));
        i += n;
    }
    return parts;
}
const {exports: w} = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(file)), {
    pager: noPager, clock: {monotonic_ms: () => performance.now(), unix_ms: Date.now}});
const invoke = (op, data = Buffer.alloc(0)) => {
    const ptr = w.reserve(data.length);
    new Uint8Array(w.memory.buffer, ptr, data.length).set(data);
    let n = w.step(op);
    if (op === 11 || op === 43) {
        if (n) return Buffer.from(new Uint8Array(w.memory.buffer, w.result(), n));
        n = w.step(9);
    }
    const json = JSON.parse(Buffer.from(w.memory.buffer, w.result(), n));
    if (json?.error) throw new Error(json.error);
    return json;
};
// The capture is brought to its head as verify-merged.mjs does it.
const headers = frames(read("headers.bin")), deltas = frames(read("delta.bin"));
invoke(22, Buffer.concat([hex(chainId), hex(policy), u32(native.height + 1), read("proof.bin")]));
invoke(23, headers[0]);
{
    const [directory, own, ...files] = frames(read("set.bin"));
    const leaf = 1 << 20;
    invoke(24, directory);
    for (const [i, data] of files.entries())
        for (let at = 0; at < data.length; at += leaf)
            invoke(25, Buffer.concat([u32(i), u32(at / leaf), data.subarray(at, at + leaf)]));
    for (let at = 0; at < own.length; at += leaf) invoke(26, own.subarray(at, at + leaf));
    invoke(27);
}
const packed = headers.map(h => invoke(11, h));
assert.equal(invoke(17), true);
const proof = invoke(12);
invoke(8, Buffer.concat([hex(proof.id), u32(native.height)]));
for (const bytes of packed) invoke(1, bytes);
for (const bytes of deltas.slice(0, -1)) invoke(15, bytes);
invoke(2, deltas.at(-1));
assert.equal(invoke(5).id, native.id);

let leaves = 0;
// One GET of the file store, as home/node.js asks it: a leaf this node does
// not hold is named in the error, restored and the request made again.
function get(target, ifNoneMatch) {
    const meta = Buffer.from(JSON.stringify({account: "ipfs", method: "GET", target, contentType: "", ifNoneMatch}));
    const input = Buffer.concat([u32(meta.length), meta]);
    const asked = new Set();
    for (;;) {
        try {
            const out = invoke(43, input);
            const split = 4 + out.readUInt32LE();
            return {info: JSON.parse(out.subarray(4, split)), body: out.subarray(split)};
        } catch (e) {
            const cid = /^Missing verified chunk (bafkrei[a-z2-7]{52})$/.exec(e.message)?.[1];
            if (!cid || asked.has(cid)) throw e;
            asked.add(cid);
            const leaf = readFileSync(join(cids, cid));
            assert.deepEqual(invoke(49, leaf), {cid, bytes: leaf.length});
            leaves++;
        }
    }
}
function folder(handle, path) {
    const listed = new Map();
    for (let after = "";;) {
        const {info, body} = get("/ipfs/" + handle + "?first=200&after=" + encodeURIComponent(after));
        assert.equal(info.status, 200, path);
        const part = JSON.parse(body);
        assert.equal(part.id, handle, path);
        for (const entry of part.entries) listed.set(entry.name, entry);
        if (part.hasNextPage !== true) break;
        after = part.endCursor;
    }
    const here = readdirSync(path, {withFileTypes: true}).filter(e => e.isFile() || e.isDirectory());
    assert.deepEqual([...listed.keys()].sort(), here.map(e => e.name).sort(), "names of " + path);
    let files = 0, bytes = 0, rows = 0;
    for (const item of here) {
        const entry = listed.get(item.name), at = join(path, item.name);
        if (item.isDirectory()) {
            assert.equal(entry.kind, "folder", at);
            const inner = folder(entry.handle, at);
            files += inner.files; bytes += inner.bytes; rows += inner.rows;
            continue;
        }
        const expected = readFileSync(at);
        assert.equal(entry.kind, "file", at);
        assert.equal(Number(entry.size), expected.length, at);
        const {info, body} = get("/ipfs/" + entry.handle);
        assert.equal(info.status, 200, at + ": " + body.subarray(0, 200));
        assert.equal(body.length, expected.length, at);
        assert.equal(digest(body), digest(expected), at);
        if (expected.length > 1 << 20) {
            // More than one chunk: sent from rows, and the tag is the handle.
            rows++;
            assert.equal(info.headers.ETag, '"' + entry.handle + '"', at);
            const again = get("/ipfs/" + entry.handle, info.headers.ETag);
            assert.equal(again.info.status, 304, at);
            assert.equal(again.body.length, 0, at);
        }
        files++; bytes += expected.length;
    }
    return {files, bytes, rows};
}
const result = pairs.map(pair => {
    const handle = pair.slice(0, 59), path = pair.slice(60);
    return {handle, ...folder(handle, path)};
});
console.log(JSON.stringify({height: native.height, folders: result, leaves, memoryMiB: w.memory.buffer.byteLength >> 20}, null, 2));
