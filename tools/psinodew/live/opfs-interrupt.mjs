// node live/opfs-interrupt.mjs BUILD/live BFT_CAPTURE [chromium|webkit]
// Run the packaged page against a signed BFT checkpoint and its continuation.
// Only the workers that are about to be killed receive an OPFS barrier.
// Native state samples stay in this test process.
import assert from "node:assert/strict";
import {once} from "node:events";
import {createReadStream} from "node:fs";
import {readFile,mkdtemp,rm} from "node:fs/promises";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {pipeline} from "node:stream/promises";

const [site,capture,engine="chromium"]=process.argv.slice(2);
const browser=(await import(process.env.PW||"playwright-core"))[engine];
const read=path=>readFile(join(capture,path));
const json=async path=>JSON.parse(await read(path));
const [first,last,pin,{attested:{through}}]=await Promise.all(
    ["native.json","more/native.json","pin.json","files.json"].map(json));
const frames={headers:new Map(),delta:new Map()};
for (const [dir,start,end] of [["",through,first.height],["more/",first.height,last.height]]) {
    for (const [name,map] of Object.entries(frames)) {
        const bytes=await read(dir+name+".bin");
        let height=start;
        for (let i=0;i<bytes.length;) {
            const n=bytes.readUInt32LE(i)+4;
            assert(n>4 && i+n<=bytes.length);
            const frame=bytes.subarray(i,i+n);
            if (map.has(++height)) assert(frame.equals(map.get(height)));
            map.set(height,frame);
            i+=n;
        }
        assert.equal(height,end+Number(name==="headers"));
    }
}
const requests=[],events=[],interruptions=[];
let hint=first.height+1,offline=false,context;
const server=createServer(async(req,res)=>{
    try {
        const path=req.url;
        const send=(data,type="application/octet-stream")=>res.writeHead(200,{
            // Enable a blocking test barrier without spinning the worker.
            "Cross-Origin-Opener-Policy":"same-origin","Cross-Origin-Embedder-Policy":"require-corp",
            "Content-Type":type,"Content-Length":data.length,"Cache-Control":"no-store"
        }).end(data);
        if (path==="/") return send(await readFile(join(site,"index.html")),"text/html");
        if (!path.startsWith("/sync/")) return res.writeHead(404).end();
        if (offline) return res.writeHead(503).end();
        if (path==="/sync/status") return send(JSON.stringify({height:hint}),"application/json");
        requests.push(path);
        if (path==="/sync/proof/"+(first.height+1)) return send(await read("proof.bin"));
        if (path==="/sync/stream/"+through) {
            res.writeHead(200,{"Content-Type":"application/octet-stream","Cache-Control":"no-store"});
            await pipeline(createReadStream(join(capture,"stream.bin")),res);
            return;
        }
        const m=/^\/sync\/(headers|delta)\/(\d+)\/(\d+)$/.exec(path);
        if (!m || +m[3]>256) return res.writeHead(404).end();
        const body=[];
        for (let i=0;i<+m[3];i++) {
            const n=+m[2]+i,frame=frames[m[1]].get(n);
            if (n>hint || !frame) return res.writeHead(410).end();
            body.push(frame);
        }
        send(Buffer.concat(body));
    } catch (error) { res.destroy(error); }
});

// Inject into the disposable worker only. A synchronous barrier keeps the
// validator from returning, handling an error or cleaning up before terminate().
function intercept(point) {
    const names=new WeakMap();
    const acquire=FileSystemFileHandle.prototype.createSyncAccessHandle;
    FileSystemFileHandle.prototype.createSyncAccessHandle=async function(...args) {
        const handle=await acquire.apply(this,args);
        names.set(handle,this.name);
        return handle;
    };
    let armed=false, writes=0;
    const receive=self.fetch;
    self.fetch=async function(...args) {
        const reply=await receive.apply(this,args);
        if (reply.ok && reply.url.includes("/sync/delta/")) armed=true;
        return reply;
    };
    function barrier(detail) {
        const lock=new Int32Array(new SharedArrayBuffer(4));
        self.postMessage({interruption:{point,writes,...detail}});
        // The page kills this worker. Timeout only if the controller exits.
        Atomics.wait(lock,0,0,10000);
        throw Error("Worker was not terminated");
    }
    const write=FileSystemSyncAccessHandle.prototype.write;
    FileSystemSyncAccessHandle.prototype.write=function(bytes,options) {
        const name=names.get(this);
        if (armed && name==="pages") {
            const written=write.call(this,bytes,options);
            writes++;
            if (point==="page") barrier({name,at:options.at,written});
            return written;
        }
        if (armed && point==="manifest" && writes && /^head[01]$/.test(name)) {
            const written=write.call(this,bytes.subarray(0,24),options);
            this.flush();
            barrier({name,at:options.at,written,attempted:bytes.length});
        }
        return write.call(this,bytes,options);
    };
}

const profile=await mkdtemp(join(tmpdir(),"psinodew-interrupt-"));
try {
    server.listen(0,"127.0.0.1");
    await once(server,"listening");
    context=await browser.launchPersistentContext(profile,{headless:true,serviceWorkers:"block"});
    const page=await context.newPage();
    await page.addInitScript(key=>{
        localStorage.setItem(key,JSON.stringify({backend:"opfs",pageBytes:65536,cacheBytes:32<<20}));
        window.progressLog=[];
        window.stops=0;
        addEventListener("live-progress",e=>window.progressLog.push(e.detail));
        window.Worker=class extends Worker {
            constructor(...args) {
                super(...args);
                this.addEventListener("message",({data})=>{
                    if (data.stopped) window.stops++;
                    if (data.interruption) {
                        this.terminate();
                        window.interrupted=data.interruption;
                    }
                });
            }
        };
    },"psinodew.mode."+pin.chainId+"."+pin.policy+".storage");
    await page.goto("http://127.0.0.1:"+server.address().port+"/");
    async function check(sample,restored) {
        const e=await (await page.waitForFunction(({state,height})=>window.progressLog.find(r=>
            r.state==="error" || (r.state===state && r.height>=height)),
            {state:offline?"offline":"synced",height:sample.height},{timeout:60000})).jsonValue();
        assert.notEqual(e.state,"error",e.message);
        assert(e.durable && e.backend==="opfs" && e.consensus==="bft" && e.signers.length>=e.required);
        assert.equal(e.merged.through,through);
        assert.equal(e.restored,restored);
        for (const k of ["id","height","serviceRoot","nativeRoot"]) assert.equal(e[k],sample[k],k);
        events.push(e);
        return e;
    }
    async function pause() {
        const stopped=await page.evaluate(()=>window.stops);
        await page.locator("#live-toggle").click();
        await page.waitForFunction(n=>window.stops>n,stopped);
    }
    // Independent readback of both manifest files while no worker is active.
    async function inspect() {
        return page.evaluate(async()=>{
            const root=await (await navigator.storage.getDirectory()).getDirectoryHandle("psinodew-durable");
            const keys=[];
            for await (const name of root.keys()) keys.push(name);
            if (keys.length!==1) throw Error("Expected a single durable database");
            const dir=await root.getDirectoryHandle(keys[0]);
            const info={};
            for (const key of ["head0","head1"]) {
                const file=await (await dir.getFileHandle(key)).getFile();
                const hash=await crypto.subtle.digest("SHA-256",await file.arrayBuffer());
                info[key]={size:file.size,sha256:Array.from(new Uint8Array(hash),v=>v.toString(16).padStart(2,"0")).join("")};
            }
            return info;
        });
    }
    async function resumeOffline(sample,generation) {
        offline=true;
        await context.setOffline(true);
        await page.evaluate(()=>{ window.progressLog=[]; });
        await page.locator("#live-toggle").click();
        const recovered=await check(sample,sample.height);
        assert.equal(recovered.generation,generation);
        assert.equal(await page.evaluate(()=>navigator.onLine),false);
    }

    const original=await check(first,null);
    await pause();
    const manifests=await inspect();
    const head="head"+(original.generation%2);
    const boundary=requests.length;
    hint=last.height+1;
    for (const point of ["page","manifest"]) {
        offline=false;
        await context.setOffline(false);
        const count=requests.length;
        await page.evaluate(script=>{
            window.interrupted=null;
            window.faultError=null;
            const client=createReplayer(validator,script+bundle.worker);
            client.follow(network,{backend:"opfs",pageBytes:65536,cacheBytes:32<<20,progress:e=>{
                if (["synced","offline","error"].includes(e.state)) window.faultError=e.message||e.state;
            }});
        },"("+intercept.toString()+")("+JSON.stringify(point)+");\n");
        const hit=await (await page.waitForFunction(()=>window.interrupted||window.faultError,null,
            {timeout:60000})).jsonValue();
        assert.equal(hit.point,point,JSON.stringify(hit));
        assert(hit.writes>0 && hit.written>0);
        assert(requests.slice(count).some(p=>p.startsWith("/sync/delta/")));
        const after=await inspect();
        assert.deepEqual(after[head],manifests[head]);
        if (point==="page") assert.deepEqual(after,manifests);
        else {
            assert.notEqual(hit.name,head);
            assert(hit.at===0 && hit.written<hit.attempted);
            assert.equal(after[hit.name].size,hit.written);
        }
        interruptions.push({hit,after});
        await resumeOffline(first,original.generation);
        if (point==="page") await pause();
    }

    offline=false;
    await context.setOffline(false);
    await page.evaluate(()=>dispatchEvent(new Event("online")));
    const advanced=await check(last,first.height);
    assert.equal(advanced.generation,original.generation+1);
    assert(requests.slice(boundary).every(path=>/^\/sync\/(delta|headers)\//.test(path)));
    await pause();
    await resumeOffline(last,advanced.generation);
    console.log(JSON.stringify({engine,version:context.browser().version(),first,last,
        manifests,interruptions,requests,events},null,2));
} finally {
    await context?.close();
    server.close();
    await rm(profile,{recursive:true,force:true,maxRetries:3});
}
