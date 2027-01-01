// A file of a signed folder that is no site's (a folder stored in an account's
// files) is read through the account's own proxy address. Its leaf was not
// fetched when the network opened: the node asks the static host for it when a
// query first needs it and takes it only if its bytes hash to the CID the chain
// named. The real worker dispatcher and the real leaf check run against a
// stand-in for the node.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFile} from "node:fs/promises";
import {test} from "node:test";
import {runInNewContext} from "node:vm";
import {verifiedChunk} from "./assets.mjs";

const source=await readFile(new URL("./node.js",import.meta.url),"utf8");
const id=n=>String(n).padStart(64,"0");
function rawCid(bytes) {
    const alphabet="abcdefghijklmnopqrstuvwxyz234567";
    let out="b",value=0,bits=0;
    for (const b of [1,0x55,0x12,0x20,...createHash("sha256").update(bytes).digest()]) {
        value=((value<<8)|b)&0xffff;
        bits+=8;
        while (bits>=5) {
            bits-=5;
            out+=alphabet[(value>>>bits)&31];
        }
    }
    return out+alphabet[(value<<(5-bits))&31];
}
const leafBytes=new TextEncoder().encode("a library of the platform");
const leafCid=rawCid(leafBytes);
const fileId="bafybeiahqjj6d2okbbhm6dqqg5tzxnhsf6n6wsk4linzz2qpkq3a5ehxhi";

// `host`: what the static host answers for the leaf's address.
async function open(host) {
    const initial={id:id(1),number:1};
    const asked=[],kept=[],saved=new Map();
    let stored=false,height=1;
    globalThis.location={origin:"https://home.example.invalid"};
    globalThis.caches={open:async()=>({
        async match(key){return saved.get(key)?.clone();},
        async put(key,res){saved.set(key,res);},
        async delete(key){return saved.delete(key);}
    })};
    const db={transaction:()=>{
        const tx={objectStore:()=>({getAll:()=>({result:[]}),add:()=>({})})};
        queueMicrotask(()=>tx.oncomplete());
        return tx;
    }};
    const globe={
        self:{},postMessage(){},TextEncoder,TextDecoder,decode:new TextDecoder(),
        Response,Headers,location:{host:"home.psinode.devchain.localhost"},
        PIN:{core:["home"],apps:["home","ipfs","pside"],test:[],chainId:"00"},
        indexedDB:{open(){const request={result:db};queueMicrotask(()=>request.onsuccess());return request;}},
        IDBKeyRange:{lowerBound(){}},
        fetch:async url=>{asked.push(url);return host();},
        // The catalog is read again at the fork's head once the sessions are open.
        readCatalog:()=>({height,id:id(height),sites:{home:{cid:"home-site",files:[]}}}),
        async hydrateSites() {},
        siteSettings:()=>({_csp:"default-src 'none'"}),
        serveSite:(tree,app)=>tree.sites[app]?new Response(tree.sites[app].cid):new Response(null,{status:404}),
        verifiedChunk,
        createSessions:async options=>{
            await options.bootstrap({});
            return {visitor:()=>null,handle:()=>null};
        }
    };
    runInNewContext(source,globe);
    const worker=globe.self.homeRequests();
    worker.attach((op,input)=>{
        if([45,46,47].includes(op)) return {height:++height,blockId:id(height),sandbox:true,journalHex:"00"};
        if(op===49) {
            kept.push(new Uint8Array(input));
            stored=true;
            return {cid:leafCid,bytes:input.length};
        }
        assert.equal(op,43);
        const size=new DataView(input.buffer,input.byteOffset).getUint32(0,true);
        const spec=JSON.parse(new TextDecoder().decode(input.subarray(4,4+size)));
        assert.equal(spec.account,"ipfs");
        assert.equal(spec.target,"/ipfs/"+fileId);
        assert.equal(spec.via,"pside");
        if(!stored) throw Error("Missing verified chunk "+leafCid);
        const meta=new TextEncoder().encode(JSON.stringify({status:200,contentType:"application/octet-stream",
            height,id:id(height)}));
        const raw=new Uint8Array(4+meta.length+leafBytes.length);
        new DataView(raw.buffer).setUint32(0,meta.length,true);
        raw.set(meta,4);
        raw.set(leafBytes,4+meta.length);
        return raw;
    },{row:initial});
    const send=extra=>new Promise(resolve=>worker.read({app:"home",caller:"home",path:"/",method:"GET",
        body:new ArrayBuffer(0),headers:[],...extra},{postMessage:resolve,close(){}}));
    const ready=await send({init:true});
    assert.equal(ready.status,200,ready.error);
    const file=()=>send({app:"pside",caller:"pside",path:"/proxy/ipfs/ipfs/"+fileId,search:"",destination:""});
    return {file,asked,kept,saved};
}

test("a stored folder's leaf is asked of the static host once, held to its CID and kept",{timeout:5000},async()=>{
    const node=await open(()=>new Response(leafBytes));
    const first=await node.file();
    assert.equal(first.status,200,first.error);
    assert.deepEqual([...new Uint8Array(first.body)],[...leafBytes]);
    assert.deepEqual(node.asked,["/sync/cid/"+leafCid]);
    assert.deepEqual(node.kept.map(k=>[...k]),[[...leafBytes]]);
    assert.equal(node.saved.size,1);
    // The node has the leaf now: the static host is asked nothing more.
    assert.equal((await node.file()).status,200);
    assert.equal(node.asked.length,1);
});

test("a leaf the static host does not have, or gives wrongly, is not taken",{timeout:5000},async()=>{
    const absent=await open(()=>new Response(null,{status:404}));
    assert.match((await absent.file()).error,/^Missing verified chunk /);
    assert.deepEqual(absent.kept,[]);

    const wrong=await open(()=>new Response("another library's bytes!!"));
    assert.match((await wrong.file()).error,/CID verification/);
    assert.deepEqual(wrong.kept,[]);
    assert.equal(wrong.saved.size,0);

    const large=await open(()=>new Response(new Uint8Array((1<<20)+1)));
    assert.match((await large.file()).error,/Oversize Files chunk/);
    assert.deepEqual(large.kept,[]);
});
