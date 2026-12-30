// Build the header-only wire frame from a signed native corpus block.
import assert from "node:assert/strict";

const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };

export function signedHeader(signed, header) {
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
