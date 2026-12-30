// Isolated experiment only. Never package this harness with the application.
// node live/opfs-image-bench.mjs WASM CAPTURE [engine] [rounds] [--bft] [--cache-mib=8] [--page-kib=64]
// Use a trusted local build and a signed opfs-bench capture. No image path,
// digest ticket, existing browser profile or external URL can be supplied.
import assert from "node:assert/strict";
import {createHash,randomBytes} from "node:crypto";
import {once} from "node:events";
import {createReadStream} from "node:fs";
import {mkdtemp,readFile,rm,stat} from "node:fs/promises";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {pipeline} from "node:stream/promises";
import {parseArgs} from "node:util";

const {values,positionals}=parseArgs({allowPositionals:true,options:{
    bft:{type:"boolean"},"cache-mib":{type:"string"},"page-kib":{type:"string"}
}});
const [wasm,dir,engine="chromium",count="3"]=positionals;
const cacheMiB=Number(values["cache-mib"]??8),pageKiB=Number(values["page-kib"]??64);
const rounds=Number(count),consensus=values.bft?"bft":"cft";
assert(wasm && dir && positionals.length<=4 && ["chromium","webkit","firefox"].includes(engine));
assert(Number.isSafeInteger(rounds) && rounds>0 && rounds<=20);
assert([8,32,64,128].includes(cacheMiB) && [16,32,64,128].includes(pageKiB));
const hash=b=>createHash("sha256").update(b).digest("hex");
const nonce=()=>randomBytes(16).toString("hex");
const json=async name=>JSON.parse(await readFile(join(dir,name)));
const native=[await json("native.json"),await json("more/native.json")];
const heights=native.map(h=>h.height);
const {attested}=await json("files.json");
const {chainId,policy}=await json("pin.json");
const config={heights,chainId,policy,consensus,cacheBytes:cacheMiB<<20,pageBytes:pageKiB<<10};
assert.equal(heights[1]-heights[0],5,"Expected exactly five follow-up deltas");

// Probe the state inaccessible through the public ABI, with two extra
// exports in a separate, untimed copy. The measured module stays unchanged.
// Refuse a different Wasm layout instead of assuming it can be hibernated.
function withProbeExports(bytes) {
    const module=new WebAssembly.Module(bytes);
    assert(WebAssembly.Module.imports(module).every(x=>x.kind==="function"));
    assert.deepEqual(WebAssembly.Module.exports(module).map(x=>x.name).sort(),["memory","reserve","result","step"]);
    let pos=8,section=null;
    function number() {
        let n=0;
        for (let shift=0;shift<35;shift+=7) {
            const b=bytes[pos++];
            n+=(b&127)*2**shift;
            if (b<128) return n;
        }
        throw Error("Invalid section length");
    }
    const seen=new Set();
    while (pos<bytes.length) {
        const start=pos, kind=bytes[pos++], len=number(), end=pos+len;
        const data=bytes.subarray(pos,end);
        if (kind===4) {
            assert.equal(number(),1);
            assert.equal(bytes[pos++],0x70); // one funcref table
            assert.equal(number(),1);
            assert.equal(number(),number(),"Expected a fixed-length function table");
            assert.equal(pos,end);
        }
        if (kind===5) assert.equal(number(),1);
        // One mutable i32 stack pointer, initialized to 16 MiB.
        if (kind===6) assert.equal(data.toString("hex"),"017f0141808080080b");
        if (kind===7) {
            assert.equal(number(),4);
            const entry=(name,type)=>Buffer.concat([Buffer.from([name.length]),Buffer.from(name),Buffer.from([type,0])]);
            const body=Buffer.concat([Buffer.from([6]),data.subarray(1),
                entry("imageStack",3),entry("imageTable",1)]);
            assert(body.length<128);
            section=Buffer.concat([bytes.subarray(0,start),Buffer.from([7,body.length]),body,bytes.subarray(end)]);
        }
        assert.notEqual(kind,8,"An image cannot run a Wasm start function");
        seen.add(kind);
        pos=end;
    }
    assert([4,5,6,7].every(i=>seen.has(i)));
    return section;
}

const validator=await readFile(wasm),probe=withProbeExports(validator);
const source=path=>readFile(new URL(path,import.meta.url),"utf8");
const pager=await source("../opfs.mjs");
const worker=[
    'import { openPager,openDurablePager,noPager } from "/pager.mjs";',
    await source("../store.mjs"),await source("../worker.js"),await source("./worker.js"),
    await source("./opfs-image-worker.js")
].join("\n");
const routes=new Map([
    ["/",{type:"text/html",body:"<!doctype html><title>Disposable local image test</title>"}],
    ["/validator.wasm",{type:"application/wasm",body:validator}],
    ["/probe.wasm",{type:"application/wasm",body:probe}],
    ["/pager.mjs",{type:"text/javascript",body:pager}],
    ["/trial.mjs",{type:"text/javascript",body:worker}]
]);
const inputs={};
for (const name of ["proof.bin","headers.bin","delta.bin","more/headers.bin","more/delta.bin","stream.bin"]) {
    const path=join(dir,name), bytes=(await stat(path)).size;
    const stream=name==="stream.bin";
    routes.set(stream?"/stream/"+attested.through:"/"+name,{path,bytes:stream?null:bytes,type:"application/octet-stream"});
    const digest=createHash("sha256");
    for await (const part of createReadStream(path)) digest.update(part);
    inputs[name]={bytes,sha256:digest.digest("hex")};
}
const server=createServer(async(req,res)=>{
    const f=routes.get(req.url);
    if (req.method!=="GET" || !f || req.headers.host!=="127.0.0.1:"+server.address().port)
        return res.writeHead(404).end();
    res.setHeader("Cache-Control","no-store");
    res.setHeader("Content-Type",f.type);
    res.setHeader("Cross-Origin-Resource-Policy","same-origin");
    res.setHeader("Content-Security-Policy","default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; frame-ancestors 'none'");
    if (f.body) return res.end(f.body);
    if (f.bytes) res.setHeader("Content-Length",f.bytes);
    try { await pipeline(createReadStream(f.path),res); } catch(e) { res.destroy(e); }
});

const variants=["cold","hot","image"], runs=[];
function checkState(observed,expected) {
    for (const k of ["height","id","serviceRoot","nativeRoot"]) assert.equal(observed[k],expected[k],k);
    assert.match(observed.rowHash,/^[0-9a-f]{64}$/);
}
function checkRun(r,reference,direct=false) {
    if (!direct) {
        checkState(r.initial.state,native[0]);
        assert.deepEqual(r.initial.state,reference.initial.state);
    }
    checkState(r.final.state,native[1]);
    assert.deepEqual(r.final.state,reference.final.state);
    assert.deepEqual(r.next,reference.next);
    assert.match(r.exported.digest,/^[0-9a-f]{64}$/);
    for (const k of ["parts","bytes","digest"]) assert.equal(r.exported[k],reference.exported[k]);
}
function medians(rows,fields) {
    return Object.fromEntries(Object.entries(fields).map(([key,f])=>{
        const n=rows.map(f).sort((a,b)=>a-b);
        assert(n.every(Number.isFinite),key);
        return [key,(n[Math.floor((n.length-1)/2)]+n[Math.floor(n.length/2)])/2];
    }));
}
function summarize() {
    return {
        save:medians(runs,{commitMs:r=>r.seed.commitMs,saveMs:r=>r.seed.image.saveMs,
            hashMs:r=>r.seed.image.hashMs,writeMs:r=>r.seed.image.writeMs,imageBytes:r=>r.seed.image.bytes}),
        ...Object.fromEntries(variants.map(mode=>[mode,medians(runs.map(r=>r[mode]),{
            startupMs:r=>r.startup.ms,startupBytes:r=>r.startup.bytes,
            manifestBytes:r=>r.startup.manifestBytes,pageReadBytes:r=>r.startup.pageReadBytes,
            openMs:r=>r.startup.openMs,instantiateMs:r=>r.startup.instantiateMs,
            restoreMs:r=>r.startup.restoreMs,
            ...(mode==="image"?{readMs:r=>r.startup.readMs,hashMs:r=>r.startup.hashMs,
                hydrateMs:r=>r.startup.hydrateMs,rawReadAndCopyMs:r=>r.startup.readMs+r.startup.hydrateMs}
                :{prefetched:r=>r.startup.prefetched}),
            checkMs:r=>r.initial.ms,checkedMs:r=>r.startup.ms+r.initial.ms,
            checkReadBytes:r=>r.checked.cache.readBytes-r.loaded.cache.readBytes,
            directAdvanceMs:r=>r.direct.advanceMs,
            directReopenAndAdvanceMs:r=>r.direct.startup.ms+r.direct.advanceMs,
            advanceMs:r=>r.advanceMs,nextCheckMs:r=>r.final.ms,exportMs:r=>r.exported.ms,
            wasmBytes:r=>r.loaded.wasmBytes
        })]))
    };
}
const pw=await import(process.env.PW||"playwright-core");
const profile=await mkdtemp(join(tmpdir(),"psinodew-image-"));
let context;
try {
    server.listen(0,"127.0.0.1");
    await once(server,"listening");
    context=await pw[engine].launchPersistentContext(profile,{serviceWorkers:"block"});
    const page=await context.newPage();
    await page.goto("http://127.0.0.1:"+server.address().port+"/");
    const modules={validator:hash(validator),probe:hash(probe)};
    const compileMs=await page.evaluate(async expected=>{
        const compiled={}, times={};
        for (const [key,digest] of Object.entries(expected)) {
            const bytes=await (await fetch("/"+key+".wasm")).arrayBuffer();
            const got=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),
                n=>n.toString(16).padStart(2,"0")).join("");
            if (got!==digest) throw Error("Wrong compiled module");
            const start=performance.now();
            compiled[key]={moduleHash:got,module:await WebAssembly.compile(bytes)};
            times[key]=performance.now()-start;
        }
        // Compile once. Instances, OPFS handles and workers never cross trials.
        window.runTrial=options=>new Promise((resolve,reject)=>{
            const w=new Worker("/trial.mjs",{type:"module"});
            const timer=setTimeout(()=>done("Timed out"),180000);
            function done(error,result) {
                clearTimeout(timer);
                w.terminate();
                if (error) reject(Error(error)); else resolve(result);
            }
            w.onmessage=({data})=>done(data.error,data.result);
            w.onerror=e=>done(e.message||"Worker failed");
            w.postMessage({...options,...compiled[options.mode==="probe"?"probe":"validator"]});
        });
        return times;
    },modules);
    const run=(mode,name,ticket,direct=false)=>page.evaluate(o=>window.runTrial(o),
        {...config,mode,name,ticket,direct});
    const inspection=await run("probe",nonce());
    assert(inspection.unchanged);
    checkState(inspection.initial.state,native[0]);
    const rejected=[];
    for (let round=0;round<rounds;round++) {
        const name=nonce();
        const seed=await run("seed",name);
        assert.equal(seed.checkpoint.id,attested.id);
        assert.equal(seed.merged.bytes,inputs["stream.bin"].bytes);
        assert.deepEqual(seed.initial.state,inspection.initial.state);
        checkRun(seed,runs[0]?.seed??seed);
        // Keep this round's descriptor in the local controller only. It is
        // neither published to the server nor read from the browser profile.
        const ticket=Object.freeze(seed.image.ticket);
        delete seed.image.ticket;
        assert.equal(ticket.moduleHash,modules.validator);
        const row={round:round+1,seed};
        const i=round%3;
        for (const mode of [...variants.slice(i),...variants.slice(0,i)]) {
            const r=await run(mode,name,ticket);
            checkRun(r,seed);
            assert.equal(r.loaded.cache.cacheBytes,config.cacheBytes);
            assert.equal(r.loaded.cache.pageBytes,config.pageBytes);
            if (mode==="image") assert.equal(r.loaded.wasmBytes,seed.image.bytes);
            r.direct=await run(mode,name,ticket,true);
            checkRun(r.direct,seed,true);
            row[mode]=r;
            console.error(engine,consensus,round+1,mode,r.startup.ms.toFixed(2),"ms",r.startup.bytes,"bytes");
        }
        runs.push(row);
        if (round===0) {
            for (const [mode,change,reason] of [
                ["image",{moduleHash:modules.probe},"Module digest mismatch"],
                ["image",{generation:ticket.generation+1},"Generation mismatch"],
                ["tamper",{},"Image digest mismatch"]
            ]) {
                const r=await run(mode,name,{...ticket,...change});
                assert.deepEqual(r,{rejected:reason,calls:0});
                rejected.push(r);
            }
        }
        await page.evaluate(async name=>{
            const root=await navigator.storage.getDirectory();
            await root.removeEntry(name+".image");
        },name);
    }
    console.log(JSON.stringify({engine,version:context.browser().version(),config,modules,compileMs,
        workerSha256:hash(worker),pagerSha256:hash(pager),inspection,native,inputs,
        medians:summarize(),rejected,runs},null,2));
} finally {
    try { await context?.close(); }
    finally {
        server.close();
        await rm(profile,{recursive:true,force:true,maxRetries:3});
    }
}
