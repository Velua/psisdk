// A site published in the private fork is served from the fork's head: after
// the block that publishes it, and after a restart that replays that block.
// The real worker dispatcher runs against a stand-in for the node.
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {test} from "node:test";
import {runInNewContext} from "node:vm";

const source=await readFile(new URL("./node.js",import.meta.url),"utf8");
const id=n=>String(n).padStart(64,"0");
const leafCid="bafkrei"+"a".repeat(52), leafBytes=new TextEncoder().encode("<!doctype html>fork");
const published={cid:"fork-site",files:[{path:"/index.html",chunks:[{cid:leafCid,bytes:leafBytes.length}]}]};

// `publishedAt`: the height from which the catalog lists @alicebob's site.
// `saved`: blocks a previous session left in the journal.
async function open(publishedAt,saved=[]) {
    const initial={id:id(1),number:1};
    let height=1,registered;
    const asked=[],hydrated=[],events=[];
    const db={transaction:()=>{
        const tx={objectStore:()=>({getAll:()=>({result:saved.splice(0)}),add:()=>({})})};
        queueMicrotask(()=>tx.oncomplete());
        return tx;
    }};
    const base={home:{cid:"home-site",files:[]}};
    const globe={
        self:{},postMessage:m=>events.push(m.nodeEvent),TextEncoder,TextDecoder,decode:new TextDecoder(),
        Response,Headers,location:{host:"home.psinode.devchain.localhost"},
        PIN:{core:["home"],apps:["alicebob","home"],test:["alicebob"]},
        indexedDB:{open(){const request={result:db};queueMicrotask(()=>request.onsuccess());return request;}},
        IDBKeyRange:{lowerBound(){}},
        // The static host has no copy of a leaf the fork made.
        fetch:async url=>{asked.push(url);return {ok:false};},
        readCatalog:(_invoke,names)=>{
            assert.deepEqual([...names],["alicebob","home"]);
            return {height,id:id(height),sites:height>=publishedAt?{...base,alicebob:published}:base};
        },
        async hydrateSites(catalog,names,options) {
            const got=[];
            for(const name of names) for(const file of catalog.sites[name].files)
                for(const part of file.chunks) got.push(await options.fetchChunk(part.cid));
            hydrated.push({names:[...names],got});
        },
        siteSettings:()=>({_csp:"default-src 'none'"}),
        serveSite:(tree,app)=>tree.sites[app]?new Response(tree.sites[app].cid):new Response(null,{status:404}),
        createSessions:async options=>{
            registered=options;
            await options.bootstrap({alicebob:"public1",carolbob:"public2"});
            return {visitor:()=>"alicebob",handle:()=>null};
        }
    };
    runInNewContext(source,globe);
    const worker=globe.self.homeRequests();
    worker.attach((op,input)=>{
        if([45,46,47].includes(op)) return {height:++height,blockId:id(height),sandbox:true,journalHex:"00"};
        assert.equal(op,43);
        const size=new DataView(input.buffer,input.byteOffset).getUint32(0,true);
        const spec=JSON.parse(new TextDecoder().decode(input.subarray(4,4+size)));
        assert.deepEqual(spec,{account:"ipfs",method:"POST",target:"/graphql",contentType:"application/x-ipfs-chunk"});
        assert.equal(new TextDecoder().decode(input.subarray(4+size)),leafCid);
        const meta=new TextEncoder().encode(JSON.stringify({status:200}));
        const raw=new Uint8Array(4+meta.length+leafBytes.length);
        new DataView(raw.buffer).setUint32(0,meta.length,true);
        raw.set(meta,4);
        raw.set(leafBytes,4+meta.length);
        return raw;
    },{row:initial});
    const send=extra=>new Promise(resolve=>worker.read({app:"home",caller:"home",path:"/",method:"GET",...extra},
        {postMessage:resolve,close(){}}));
    const page=async()=>{
        const reply=await send({app:"alicebob",caller:"alicebob",mode:"navigate"});
        return {status:reply.status,text:new TextDecoder().decode(reply.body)};
    };
    const ready=await send({init:true});
    assert.equal(ready.status,200,ready.error);
    return {ready,page,submit:bytes=>registered.submit(bytes),asked,hydrated,events};
}

test("a site published by a block of the fork is served after it",{timeout:5000},async()=>{
    const node=await open(3);
    // A test account has a frame before it has a site.
    assert.deepEqual([...node.ready.frames],["alicebob"]);
    assert.equal((await node.page()).status,404);
    // The checkpoint's sites were fetched once, when the network opened.
    assert.deepEqual(node.hydrated.map(h=>h.names),[["home"]]);
    await node.submit([1]);
    assert.deepEqual(await node.page(),{status:200,text:"fork-site"});
    // Only the changed site was fetched, and its leaf came from the fork.
    assert.deepEqual(node.hydrated.map(h=>h.names),[["home"],["alicebob"]]);
    assert.deepEqual([...node.hydrated[1].got[0]],[...leafBytes]);
    assert.deepEqual(node.asked,["/sync/cid/"+leafCid]);
    assert.ok(node.events.some(e=>e?.phase==="sites" && e.sites.alicebob==="fork-site"));
    // A block that publishes nothing fetches nothing.
    await node.submit([2]);
    assert.equal(node.hydrated.length,2);
});

test("a site published before a restart is served when the saved blocks are replayed",{timeout:5000},async()=>{
    const seed=new TextEncoder().encode(JSON.stringify({alicebob:"public1",carolbob:"public2"}));
    const node=await open(3,[{number:2,id:id(2),bytes:seed},{number:3,id:id(3),bytes:new Uint8Array([0])}]);
    assert.deepEqual(await node.page(),{status:200,text:"fork-site"});
    assert.deepEqual(node.hydrated.map(h=>h.names),[["home"],["alicebob"]]);
});
