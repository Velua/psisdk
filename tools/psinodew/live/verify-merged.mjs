// Offline regression from a live capture. The reference roots must come
// from an independent native sample. See live/README.md for file names.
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
        assert(n && n<=b.length-i);
        parts.push(b.subarray(i,i+n));
        i+=n;
    }
    return parts;
}
const [directory,head,...files]=frames(set);
const headers=frames(read("headers.bin")), deltas=frames(read("delta.bin"));
function worker() {
    const {exports:w}=new WebAssembly.Instance(wasm,{
        clock:{monotonic_ms:()=>performance.now(),unix_ms:Date.now}
    });
    return (op,data=Buffer.alloc(0))=>{
        const ptr=w.reserve(data.length);
        new Uint8Array(w.memory.buffer,ptr,data.length).set(data);
        let n=w.step(op);
        if (op===6 || op===11) {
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

const invoke=worker();
const checkpoint=invoke(22,request);
assert.equal(checkpoint.id,digest(directory));
assert.equal(headers.length,native.height+1-checkpoint.through);
assert.equal(deltas.length,headers.length-1);
invoke(23,headers[0]);
assert.deepEqual(invoke(24,set),{files:files.length});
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
const snapshot=digest(invoke(6));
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
    ["merged file",flip(set,location(files[0])),/directory|delta/i],
    ["truncated file",set.subarray(0,-1),/Truncated/],
    ["omitted range",bundle([directory,head,...files.slice(1)]),/range|directory/],
    ["extra range",bundle([directory,head,...files,files[0]]),/range/]
]) reject(name,()=>begin()(24,b),expected);
reject("wrong successor",()=>{const w=worker();w(22,request);w(23,headers[1]);},/successor/);
reject("unsealed snapshot",()=>{const w=begin();w(24,set);w(6);},/Unconfirmed/);
reject("skipped header",()=>{const w=begin();w(24,set);w(11,headers[1]);},/extend/);
reject("missing finality",()=>{const w=begin();w(24,set);w(12);},/finality/);
const retry=begin();
retry(24,set);
retry(18);
assert.deepEqual(retry(22,request),checkpoint);
console.log(JSON.stringify({actual,checkpoint,snapshot,files:files.length,headers:headers.length,
    deltas:deltas.length,rejected,abandonedAndRetried:true},null,2));
