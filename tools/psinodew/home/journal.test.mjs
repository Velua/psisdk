// Exercise the real worker request dispatcher, holding the journal write
// open after execution. No timer or polling is needed to create the race.
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {test} from "node:test";
import {runInNewContext} from "node:vm";

const source=await readFile(new URL("./node.js",import.meta.url),"utf8");
for(const abort of [false,true]) test("PQL waits for journal "+(abort?"abort":"commit"),{timeout:5000},async()=>{
    const id=n=>String(n).padStart(64,"0");
    const initial={id:id(1),number:1};
    let height=1,registered,reads=0;
    let saved;
    const entered=new Promise(resolve=>saved=resolve);
    const db={transaction:(_store,mode)=>{
        const tx={objectStore:()=>({getAll:()=>({result:[]}),add:()=>({})})};
        if(mode==="readonly"||height===2) queueMicrotask(()=>tx.oncomplete());
        else saved(tx);
        return tx;
    }};
    const catalog={height:1,id:initial.id,sites:{home:{files:[]}}};
    const globe={
        self:{},postMessage(){},TextEncoder,TextDecoder,decode:new TextDecoder(),Response,Headers,
        location:{host:"home.psinode.devchain.localhost"},PIN:{core:["home"],apps:["home"],test:[]},
        indexedDB:{open(){const request={result:db};queueMicrotask(()=>request.onsuccess());return request;}},
        IDBKeyRange:{lowerBound(){}},readCatalog:()=>({...catalog,height,id:id(height)}),hydrateSites(){},
        siteSettings:()=>({_csp:"default-src 'none'"}),serveSite:()=>new Response("test"),
        createSessions:async options=>{
            registered=options;
            await options.bootstrap({alicebob:"public1",carolbob:"public2"});
            return {visitor:()=>"alicebob",handle:()=>null};
        }
    };
    runInNewContext(source,globe);
    const worker=globe.self.homeRequests();
    worker.attach(op=>{
        if(op===46||op===45) return {height:++height,blockId:id(height),sandbox:true,journalHex:"00"};
        assert.equal(op,43);
        ++reads;
        const msg=new TextEncoder().encode(JSON.stringify({height,id:id(height),status:200,contentType:"text/plain"}));
        const raw=new Uint8Array(4+msg.length);
        new DataView(raw.buffer).setUint32(0,msg.length,true);
        raw.set(msg,4);
        return raw;
    },{row:initial});
    const send=extra=>new Promise(resolve=>worker.read({app:"home",caller:"home",path:"/",method:"GET",...extra},
        {postMessage:resolve,close(){}}));
    const ready=await send({init:true});
    assert.equal(ready.status,200,ready.error);
    const write=registered.submit([1]);
    const tx=await entered;
    const pending=send({method:"POST",path:"/pql",body:new ArrayBuffer(0)});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(reads,0,"query observed speculative state");
    if(abort){
        tx.onabort();
        await assert.rejects(write,/not saved/);
        assert.match((await pending).error,/Reopen/);
        assert.equal(reads,0);
    }else{
        tx.oncomplete();
        const record=await write, answer=await pending;
        assert.equal(answer.status,200,answer.error);
        assert.equal(new Headers(answer.headers).get("Psibase-Block-Id"),record.blockId);
        assert.equal(reads,1);
    }
});
