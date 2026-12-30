// node live/opfs-bench.mjs WASM CAPTURE [chromium|webkit|firefox] [rounds] [16,32,64,128|heap]
//                         [--cache-mib=8|32|64|128] [--bft] [--faults]
// A signed CFT or BFT capture contains stream.bin (the original bridge framing),
// proof.bin, headers.bin, delta.bin, pin.json, native.json, files.json and
// more/{headers.bin,delta.bin,native.json}. Native IDs and roots stay in Node.
// Each trial starts a fresh worker and pager. Use a persistent, disposable
// browser profile so OPFS has its normal disk backing, even in headless mode.
// "heap" runs the same signed sync and paged export using in-memory storage.
// --bft requires BFT certificates at both sampled successors.
// --cache-mib defaults to 8. Roomy caches must keep every page in memory.
// --faults uses the first selected page size with a separate 8 MiB cache
// to force real evictions, even when the main trial fits entirely in RAM.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {once} from "node:events";
import {createReadStream} from "node:fs";
import {mkdtemp, readFile, rm, stat} from "node:fs/promises";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {pipeline} from "node:stream/promises";
import {parseArgs} from "node:util";

const {values,positionals:args}=parseArgs({allowPositionals:true,options:{
    faults:{type:"boolean"},bft:{type:"boolean"},"cache-mib":{type:"string"}
}});
const faults=values.faults, consensus=values.bft?"bft":"cft";
const budget=values["cache-mib"]??"8";
assert(["8","32","64","128"].includes(budget),"Expected --cache-mib=8|32|64|128");
const [wasm, dir, engine="chromium", count="1", pages="16,32,64,128"]=args;
const heap=pages==="heap", cacheBytes=heap?0:Number(budget)<<20, rounds=Number(count);
const sizes=heap?[0]:pages.split(",").map(Number);
assert(wasm && dir && args.length<=5 && ["chromium","webkit","firefox"].includes(engine),
    "Usage: node live/opfs-bench.mjs WASM CAPTURE [engine] [rounds] [pageKiB,...|heap] [--cache-mib=N] [--bft] [--faults]");
assert(Number.isSafeInteger(rounds) && rounds>0);
if (heap) assert(!faults && !values["cache-mib"],"Fault cases and cache sizes require OPFS");
else assert(sizes.every(n=>[16,32,64,128].includes(n)) && new Set(sizes).size===sizes.length);

// Appended to the same store and worker scripts as the packaged application.
// Reuse its PSSZ transport, bounded checkpoint stream, ABI and paged save.
async function trial({pageBytes,cacheBytes,chainId,policy,heights,fault,canScan,consensus}) {
    const now=()=>performance.now();
    const wasm=await (await fetch("/validator.wasm")).arrayBuffer();
    const validator=await liveValidator(pageBytes?{wasm,backend:"opfs",pageBytes,cacheBytes}:
        {wasm,backend:"memory"});
    const {invoke,info,file}=validator;
    let observed=false, verified=0;
    try {
        const stats=(flush=false)=>{
            validator.inspect(flush);
            return {wasmBytes:info.memoryBytes,cache:info.pager,scratchBytes:info.scratchBytes};
        };
        const initial=stats();
        if (pageBytes && (!file || info.backend!=="opfs" || info.fallback || info.scratchBytes!==0 ||
            initial.cache.pageBytes!==pageBytes || initial.cache.cacheBytes!==cacheBytes))
            throw Error("Expected an empty OPFS pager with the configured cache");
        if (fault) {
            // One disposable worker per fault. Leave the Wasm imports and
            // transfer/retry code untouched. Intercept only browser file I/O.
            const method=fault==="write"?"write":"read";
            const proto=FileSystemSyncAccessHandle.prototype, original=proto[method];
            let partial=false;
            proto[method]=function(bytes,options) {
                if (fault==="digest") {
                    // The first reload of an evicted page encounters a real
                    // flipped byte on disk. Read it back before handing off.
                    if (original.call(this,bytes,options)!==bytes.length) throw Error("Short fixture read");
                    bytes[0]^=1;
                    if (this.write(bytes.subarray(0,1),options)!==1) throw Error("Short fixture write");
                    observed=true;
                    return original.call(this,bytes,options);
                }
                // A partial transfer is recoverable. Force the mandatory
                // retry to make no progress.
                if (partial) { observed=true; return 0; }
                partial=true;
                return original.call(this,bytes.subarray(0,bytes.length/2),options);
            };
        }

        async function batch(path,count) {
            const data=await receive(path,32<<20);
            const view=new DataView(data.buffer);
            const frames=[];
            for (let pos=0;pos<data.length;) {
                const size=view.getUint32(pos,true);
                pos+=4;
                if (!size || size>data.length-pos || frames.length===count)
                    throw Error("Invalid capture frame in "+path);
                frames.push(data.subarray(pos,pos+size));
                pos+=size;
            }
            if (frames.length!==count) throw Error("Incomplete capture "+path);
            return frames;
        }
        // Like verify-merged, inspect only each tail's final row. Intermediate
        // deltas still get full commitment and ordering checks in Wasm.
        async function advanceTail(path,after,height,headers,anchor) {
            if (anchor) {
                const trust=new Uint8Array(96);
                trust.set(idBytes(chainId));
                trust.set(idBytes(policy),32);
                trust.set(idBytes(anchor),64);
                invoke(21,trust);
            }
            const packed=headers.map(h=>invoke(11,h));
            if (!invoke(17)) throw Error("No finality witness");
            const proof=invoke(12);
            if (proof.chainId!==chainId || proof.policy!==policy || proof.height!==height+1 ||
                proof.witnessHeight!==proof.height || proof.consensus!==consensus)
                throw Error("Unexpected terminal finality witness");
            invoke(8,pins(null,proof.id,height,anchor));
            // The first continued header authenticates the prior successor.
            // It has already been fed to the state machine.
            for (let i=anchor?1:0;i<packed.length;i++) invoke(1,packed[i]);
            const deltas=await batch(path+"delta.bin",height-after);
            for (let i=0;i<deltas.length-1;i++) invoke(15,deltas[i]);
            const row=invoke(2,deltas.at(-1)), head=invoke(5);
            ++verified;
            if (head.anchor!==proof.id || head.height!==height ||
                row.number!==height || head.id!==row.id) throw Error("Wrong signed tail");
            return {height,id:row.id,nativeRoot:row.nativeRoot,serviceRoot:row.serviceRoot,
                rowHash:row.rowHash,rowCount:row.rowCount,anchor:proof.id,
                consensus:proof.consensus,voters:proof.signers,required:proof.required,
                headers:headers.length,deltas:deltas.length};
        }

        const started=now();
        const proof=await receive("/proof.bin",32<<20);
        const request=new Uint8Array(proof.length+68);
        request.set(pins(chainId,policy,heights[0]+1));
        request.set(proof,68);
        const checkpoint=invoke(22,request);
        const headers=await batch("/headers.bin",heights[0]+1-checkpoint.through);
        invoke(23,headers[0]);
        const streamStart=now();
        const merged=await ingest("/",checkpoint,heights[0]+1,invoke,()=>{});
        if (!merged?.files) throw Error("Could not ingest the attested stream");
        const streamEnd=now(), afterIngest=stats();
        const first=await advanceTail("/",checkpoint.through,heights[0],headers);
        const firstEnd=now(), afterFirst=stats();
        const continuation=await batch("/more/headers.bin",heights[1]+1-heights[0]);
        const last=await advanceTail("/more/",heights[0],heights[1],continuation,first.anchor);
        const beforeFlush=stats(), followEnd=now();
        const afterSync=stats(true), synced=now(), fileBytes=info.scratchBytes;
        const timings={proofMs:streamStart-started,ingestMs:streamEnd-streamStart,
            firstTailMs:firstEnd-streamEnd,followMs:followEnd-firstEnd,
            flushMs:synced-followEnd,syncMs:synced-started};

        // These readbacks are deliberately outside syncMs. A scan exercises
        // state roots + canonical row hashing, an export walks the checkpoint
        // format and retains only its streaming digest.
        const scans=[];
        for (let i=0;canScan && i<2;i++) {
            const begin=now();
            const row=invoke(38);
            const ms=now()-begin;
            if (row.number!==last.height) throw Error("Changed height on reread");
            for (const key of ["id","serviceRoot","nativeRoot","rowHash","rowCount"])
                if (row[key]!==last[key]) throw Error("Changed on reread: "+key);
            scans.push({ms,rowHash:row.rowHash,...stats()});
        }
        const saving=now(), next=savePages(invoke);
        let digest, bytes=0, parts=0;
        do {
            const {part,hash}=next();
            bytes+=part.length;
            parts++;
            digest=hash;
        } while (!digest);
        const snapshot={ms:now()-saving,bytes,parts,digest,...stats()};
        if (file?.error) throw file.error;
        return {backend:info.backend,pageBytes,cacheBytes,checkpoint,merged,first,last,timings,fileBytes,
            initial,afterIngest,afterFirst,beforeFlush,afterSync,scans,snapshot,
            wasmHighWaterBytes:info.memoryBytes};
    } catch (e) {
        if (fault && observed && !(e instanceof WebAssembly.RuntimeError)) {
            let headError;
            try { invoke(5); ++verified; }
            catch (err) {
                if (err instanceof WebAssembly.RuntimeError) throw err;
                headError=err.message;
            }
            return {fault,pageBytes,cacheBytes,verified,headError,error:e.message,hostError:file.error?.message};
        }
        throw file?.error || e;
    } finally { validator.close(); }
}

const json=async name=>JSON.parse(await readFile(join(dir,name)));
const pin=await json("pin.json"), {attested,sizes:fileSizes}=await json("files.json");
const native=[await json("native.json"),await json("more/native.json")];
const heights=native.map(x=>x.height);
assert(heights[1]>heights[0] && heights[0]>attested.through);
async function sha256(path) {
    const hash=createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest("hex");
}
const routes=new Map();
const binary="application/octet-stream", script="text/javascript";
const inputs={};
for (const name of ["proof.bin","headers.bin","delta.bin","more/headers.bin","more/delta.bin","stream.bin"]) {
    const path=join(dir,name);
    const bytes=(await stat(path)).size;
    const stream=name==="stream.bin";
    routes.set(stream?"/stream/"+attested.through:"/"+name,{path,type:binary,bytes:stream?null:bytes});
    inputs[name]={bytes,sha256:await sha256(path)};
}
const source=path=>readFile(new URL(path,import.meta.url),"utf8");
// Keep the validator fixed across trials, even during a local rebuild.
const validator=await readFile(wasm), pagerSource=await source("../opfs.mjs");
// Operation 38 arrived with the pager. Run it on both backends with a
// matching validator, but skip it for a pre-pager heap control.
const canScan=!heap || WebAssembly.Module.imports(await WebAssembly.compile(validator))
    .some(i=>i.module==="pager");
const hash=bytes=>createHash("sha256").update(bytes).digest("hex");
const worker=[
    'import { openPager, noPager } from "/opfs.mjs";',
    await source("../store.mjs"),await source("../worker.js"),await source("./worker.js"),
    trial.toString(),
    `self.onmessage=async({data})=>{
        try { postMessage({result:await trial(data)}); }
        catch (e) { postMessage({error:String(e)+"\\n"+e.stack}); }
    };`
].join("\n");
routes.set("/",{body:"<!doctype html><title>OPFS benchmark</title>",type:"text/html"});
routes.set("/validator.wasm",{body:validator,type:"application/wasm"});
routes.set("/worker.mjs",{body:worker,type:script});
routes.set("/opfs.mjs",{body:pagerSource,type:script});
const server=createServer(async (req,res)=>{
    const file=routes.get(req.url);
    if (req.method!=="GET" || !file) return res.writeHead(404).end();
    res.setHeader("Cache-Control","no-store");
    res.setHeader("Content-Type",file.type);
    if (file.body) return res.end(file.body);
    if (file.bytes) res.setHeader("Content-Length",file.bytes);
    try { await pipeline(createReadStream(file.path),res); }
    catch (e) { res.destroy(e); }
});

const results=[];
function checkCache({cache:c,scratchBytes},pageBytes,phase) {
    assert.equal(c.cacheBytes,cacheBytes);
    assert.equal(c.pageBytes,pageBytes);
    assert(c.peakResidentBytes<=cacheBytes);
    assert.equal(c.fileBytes,scratchBytes);
    assert.equal(c.readBytes,pageBytes*c.reads);
    assert.equal(c.writeBytes,pageBytes*c.writes);
    // A full cache can still hold every page. No scratch I/O is justified
    // until a new page actually displaces a resident one.
    if (c.peakResidentBytes<cacheBytes || c.evictions===0) {
        for (const key of ["evictions","writes","reads","writeBytes","readBytes","fileBytes","flushes"])
            assert.equal(c[key],0,`${phase}: unexpected ${key} without cache pressure`);
    }
}
function check(r,pageBytes) {
    assert.equal(r.pageBytes,pageBytes);
    assert.equal(r.cacheBytes,cacheBytes);
    assert.equal(r.checkpoint.id,attested.id);
    assert.equal(r.checkpoint.through,attested.through);
    assert.equal(r.merged.files,fileSizes.length);
    assert.equal(r.merged.bytes,inputs["stream.bin"].bytes);
    for (const [i,head] of [r.first,r.last].entries()) {
        for (const key of ["height","id","serviceRoot","nativeRoot"])
            assert.equal(head[key],native[i][key],"Native "+key+" at "+heights[i]);
        assert.match(head.rowHash,/^[0-9a-f]{64}$/);
    }
    if (!heap) {
        for (const phase of ["initial","afterIngest","afterFirst","beforeFlush","afterSync","snapshot"])
            checkCache(r[phase],pageBytes,phase);
        for (const [index,scan] of r.scans.entries()) checkCache(scan,pageBytes,"scan "+(index+1));
        const cache=r.afterSync.cache;
        assert.equal(cache.writes,r.beforeFlush.cache.writes,"Flush wrote resident pages");
        assert.equal(cache.evictions,r.beforeFlush.cache.evictions,"Flush evicted resident pages");
        if (cache.peakLiveBytes>cacheBytes) {
            assert.equal(cache.peakResidentBytes,cacheBytes);
            assert(cache.writes>0 && cache.reads>0 && cache.evictions>0 && cache.flushes>0);
            assert(r.scans[0].cache.reads>cache.reads);
            assert(r.scans[1].cache.reads>r.scans[0].cache.reads);
        }
    } else assert.equal(r.backend,"memory");
    assert.match(r.snapshot.digest,/^[0-9a-f]{64}$/);
    if (results.length) {
        assert.deepEqual(r.first,results[0].first);
        assert.deepEqual(r.last,results[0].last);
        assert.equal(r.snapshot.digest,results[0].snapshot.digest);
        assert.equal(r.snapshot.bytes,results[0].snapshot.bytes);
    }
}
const playwright=await import(process.env.PW || "playwright-core");
const profile=await mkdtemp(join(tmpdir(),"psinodew-opfs-"));
let context;
try {
    server.listen(0,"127.0.0.1");
    await once(server,"listening");
    context=await playwright[engine].launchPersistentContext(profile,{serviceWorkers:"block"});
    const page=await context.newPage();
    await page.goto("http://127.0.0.1:"+server.address().port+"/");
    const run=(pageBytes,fault)=>page.evaluate(options=>new Promise((resolve,reject)=>{
        const worker=new Worker("/worker.mjs",{type:"module"});
        const timer=setTimeout(()=>finish("Worker timed out"),180000);
        function finish(error,result) {
            clearTimeout(timer);
            worker.terminate();
            if (error) reject(Error(error)); else resolve(result);
        }
        worker.onmessage=({data})=>finish(data.error,data.result);
        worker.onerror=e=>finish(e.message || "Worker failed");
        worker.postMessage(options);
    }),{...pin,heights,pageBytes,cacheBytes:fault?8<<20:cacheBytes,fault,canScan,consensus});
    for (let round=1;round<=rounds;round++) {
        // Reverse each pair, then rotate. Four rounds give all four page
        // sizes one turn at each position, including the cold first slot.
        const start=Math.floor((round-1)/2)*2%sizes.length;
        const order=[...sizes.slice(start),...sizes.slice(0,start)];
        for (const kib of round%2?order:order.reverse()) {
            const pageBytes=kib<<10;
            const result=await run(pageBytes);
            check(result,pageBytes);
            results.push({round,...result});
            console.error(engine,"round",round,heap?"heap":kib+" KiB",result.timings.syncMs.toFixed(1)+" ms sync");
        }
    }
    const rejected=[];
    if (faults) for (const fault of ["write","read","digest"]) {
        const r=await run(sizes[0]<<10,fault);
        assert.equal(r.fault,fault);
        assert.equal(r.cacheBytes,8<<20);
        assert.equal(r.verified,0);
        assert.equal(r.headError,r.error);
        assert(r.error.includes(fault==="digest"?"OPFS page digest mismatch":"Short OPFS page "+fault),r.error);
        if (fault!=="digest") assert.equal(r.hostError,"Incomplete OPFS "+fault);
        rejected.push(r);
    }
    console.log(JSON.stringify({engine,version:context.browser().version(),wasmSha256:hash(validator),
        workerSha256:hash(worker),pagerSha256:hash(pagerSource),inputs,pin,native,results,rejected},null,2));
} finally {
    try { await context?.close(); }
    finally {
        server.close();
        await rm(profile,{recursive:true,force:true,maxRetries:3});
    }
}
