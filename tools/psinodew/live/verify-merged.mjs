// Offline regression from a live capture. The reference roots must come
// from an independent native sample. See live/README.md for file names.
import {noPager} from "../opfs.mjs";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {join} from "node:path";

const [file,dir]=process.argv.slice(2);
const wasm=new WebAssembly.Module(readFileSync(file));
const read=name=>readFileSync(join(dir,name));
const {chainId,policy}=JSON.parse(read("pin.json"));
const native=JSON.parse(read("native.json"));
const digest=data=>createHash("sha256").update(data).digest("hex");
const u32=n=>{const b=Buffer.alloc(4); b.writeUInt32LE(n); return b;};
const hex=s=>Buffer.from(s,"hex");
const request=Buffer.concat([hex(chainId),hex(policy),u32(native.height+1),read("proof.bin")]);
const set=read("set.bin");
function frames(b) {
    const parts=[];
    for (let i=0;i<b.length;) {
        const n=b.readUInt32LE(i);
        i+=4;
        if (!n || n>b.length-i) throw Error("Truncated file in capture");
        parts.push(b.subarray(i,i+n));
        i+=n;
    }
    return parts;
}
const [directory,head,...files]=frames(set);
const headers=frames(read("headers.bin")), deltas=frames(read("delta.bin"));
function worker() {
    const {exports:w}=new WebAssembly.Instance(wasm,{
        pager:noPager,
        clock:{monotonic_ms:()=>performance.now(),unix_ms:Date.now}
    });
    return (op,data=Buffer.alloc(0))=>{
        const ptr=w.reserve(data.length);
        new Uint8Array(w.memory.buffer,ptr,data.length).set(data);
        let n=w.step(op);
        if (op===6 || op===11 || op===30 || op===39 || op===43 || op===51) {
            if (n) return Buffer.from(new Uint8Array(w.memory.buffer,w.result(),n));
            n=w.step(9);
        }
        const json=JSON.parse(Buffer.from(w.memory.buffer,w.result(),n));
        if (json?.error) throw new Error(json.error);
        return json;
    };
}
const rejected={};
function reject(name,op,pattern) {
    assert.throws(op,e=>{
        rejected[name]=e.message;
        return !(e instanceof WebAssembly.RuntimeError) && pattern.test(e.message);
    },name);
}
function flip(b,i) {
    assert(i>=0 && i<b.length);
    const copy=Buffer.from(b);
    copy[i]^=1;
    return copy;
}

// Fixtures keep the original frame order for reproducible offline regression.
// Supply at most one IPFS leaf per call, including for the final block delta.
function apply(w,input) {
    const [dir,own,...files]=frames(input);
    w(24,dir);
    const leaf=1<<20;
    for (const [file,data] of files.entries()) {
        for (let i=0;i<data.length;i+=leaf)
            w(25,Buffer.concat([u32(file),u32(i/leaf),data.subarray(i,i+leaf)]));
    }
    for (let i=0;i<own.length;i+=leaf) w(26,own.subarray(i,i+leaf));
    return w(27);
}
const invoke=worker();
const checkpoint=invoke(22,request);
assert.equal(checkpoint.id,digest(directory));
assert.equal(headers.length,native.height+1-checkpoint.through);
assert.equal(deltas.length,headers.length-1);
invoke(23,headers[0]);
assert.deepEqual(apply(invoke,set),{files:files.length});
const packed=headers.map(h=>invoke(11,h));
assert.equal(invoke(17),true);
const proof=invoke(12);
assert.equal(proof.chainId,chainId);
assert.equal(proof.policy,policy);
assert.equal(proof.height,native.height+1);
invoke(8,Buffer.concat([hex(proof.id),u32(native.height)]));
for (const bytes of packed) invoke(1,bytes);
for (const bytes of deltas.slice(0,-1)) invoke(15,bytes);
const row=invoke(2,deltas.at(-1));
assert.equal(invoke(5).id,native.id);
const actual={height:row.number,id:row.id,serviceRoot:row.serviceRoot,nativeRoot:row.nativeRoot};
assert.deepEqual(actual,native);
// Compare the paged save with the independently requested single-buffer
// export. This test deliberately keeps both formats, unlike the live worker.
const original=invoke(6), snapshot=digest(original);
invoke(29);
let offset=0, pages=0, pageHash=null;
while (!pageHash) {
    const page=invoke(30);
    assert(page.length>0 && page.equals(original.subarray(offset,offset+page.length)));
    offset+=page.length;
    pages++;
    pageHash=invoke(31);
}
assert.equal(offset,original.length);
assert.equal(pageHash,snapshot);
const target=Buffer.concat([hex(proof.id),u32(native.height)]);
function restore(expected,w=worker()) {
    w(0,Buffer.concat([hex(chainId),target]));
    w(32,expected);
    // Split inside the record header, payload and checkpoint trailer.
    let pos=0;
    for (const end of [1,11,12,13,14,17,31]) {
        w(33,original.subarray(pos,end));
        pos=end;
    }
    const last=original.length-3;
    while (pos<last) {
        const end=Math.min(last,pos+(1<<22)-1);
        w(33,original.subarray(pos,end));
        pos=end;
    }
    w(33,original.subarray(pos));
    w(34);
    return w(8,Buffer.concat([target,hex(proof.id)]));
}
assert.deepEqual(restore(hex(pageHash)),{height:native.height,id:native.id});
if (process.argv.includes("--sandbox")) {
    const {verifySandbox}=await import("./verify-sandbox.mjs");
    const result=await verifySandbox(invoke,()=>{
        const w=worker();
        assert.deepEqual(restore(hex(pageHash),w),{height:native.height,id:native.id});
        return w;
    },native);
    console.log(JSON.stringify({actual,snapshot,pages,sandbox:result},null,2));
    process.exit(0);
}
reject("checkpoint digest",()=>restore(flip(hex(pageHash),0)),/digest mismatch/);
reject("replace saved state",()=>invoke(22,request),/fresh session/);

for (const [name,b] of [
    ["chain",flip(request,31)],["policy",flip(request,63)],
    ["truncated proof",request.subarray(0,-1)],
    ["terminal proof",flip(request,request.length-1)],
    ["set id",flip(request,request.indexOf(hex(checkpoint.id)))]
]) reject(name,()=>worker()(22,b),/./);
const begin=()=>{
    const w=worker();
    w(22,request);
    w(23,headers[0]);
    return w;
};
const location=b=>b.byteOffset-set.byteOffset+b.length-1;
const bundle=parts=>Buffer.concat(parts.flatMap(b=>[u32(b.length),b]));
for (const [name,b,expected] of [
    ["directory",flip(set,location(directory)),/attested ID/],
    ["checkpoint delta",flip(set,location(head)),/delta/i],
    ["merged file",flip(set,location(files[0])),/directory|delta|ordering/i],
    ["truncated file",set.subarray(0,-1),/Truncated|assert|evaluated/i],
    ["omitted range",bundle([directory,head,...files.slice(1)]),/range|directory|delta|link/i],
    ["extra range",bundle([directory,head,...files,files[0]]),/range|directory|delta|link/i]
]) reject(name,()=>apply(begin(),b),expected);
reject("out-of-order chunk",()=>{const w=begin();w(24,directory);w(25,Buffer.alloc(9,1));},/reordered/);
reject("incomplete record",()=>{const w=begin();w(24,directory);
    w(25,Buffer.concat([u32(0),u32(0),files[0].subarray(0,12)]));w(26,head);},/Truncated/);
reject("wrong successor",()=>{const w=worker();w(22,request);w(23,headers[1]);},/successor/);
reject("unsealed snapshot",()=>{const w=begin();apply(w,set);w(6);},/Unconfirmed/);
reject("skipped header",()=>{const w=begin();apply(w,set);w(11,headers[1]);},/extend/);
reject("missing finality",()=>{const w=begin();apply(w,set);w(12);},/finality/);
const retry=begin();
apply(retry,set);
retry(18);
assert.deepEqual(retry(22,request),checkpoint);
console.log(JSON.stringify({actual,checkpoint,snapshot,pages,files:files.length,headers:headers.length,
    deltas:deltas.length,rejected,abandonedAndRetried:true},null,2));
