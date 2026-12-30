// node live/opfs-resume.mjs BUILD/live CAPTURE [chromium|webkit|firefox] [--quota] [--cache-mib=N]
// Run the packaged application unchanged. The server has only signed checkpoint
// and delta inputs. Never send the native checksum samples to the browser.
import assert from "node:assert/strict";
import {once} from "node:events";
import {createServer} from "node:http";
import {createReadStream} from "node:fs";
import {readFile,mkdtemp,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {pipeline} from "node:stream/promises";
import {parseArgs} from "node:util";
const {positionals:[site,capture,engine="chromium"], values}=parseArgs({
    allowPositionals:true, options:{quota:{type:"boolean"},"cache-mib":{type:"string",default:"8"}}
});
assert(["8","32","64","128"].includes(values["cache-mib"]));
const cacheBytes=Number(values["cache-mib"])<<20;
let quotaFailure;
const playwright=await import(process.env.PW || "playwright-core");
const read=path=>readFile(join(capture,path));
const json=async path=>JSON.parse(await read(path));
const samples=await Promise.all(["native.json","more/native.json"].map(json));
const pin=await json("pin.json");
const {through}=(await json("files.json")).attested;
const frames={headers:new Map(),delta:new Map()};
for (const [index,dir] of ["","more/"].entries()) {
    for (const [name,map] of Object.entries(frames)) {
        const data=await read(dir+name+".bin");
        let height=(index?samples[0].height:through)+1;
        for (let i=0;i<data.length;height++) {
            const n=data.readUInt32LE(i)+4;
            assert(n>4 && i+n<=data.length);
            const frame=data.subarray(i,i+n);
            if (map.has(height)) assert(frame.equals(map.get(height)));
            map.set(height,frame);
            i+=n;
        }
        assert.equal(height-1,samples[index].height+Number(name==="headers"));
    }
}
const type={"index.html":"text/html","manifest.webmanifest":"application/manifest+json",
    "icon-192.png":"image/png","icon-512.png":"image/png","sw.js":"text/javascript"};
const events=[], requests=[];
let hint=samples[0].height+1, offline=false, context;
const server=createServer(async(req,res)=>{
    try {
        const path=req.url;
        const send=(data,mime="application/octet-stream")=>res.writeHead(200,{
            "Content-Type":mime,"Content-Length":data.length,"Cache-Control":"no-store"
        }).end(data);
        const file=path==="/"?"index.html":path.slice(1);
        if (offline) return res.writeHead(503).end();
        if (Object.hasOwn(type,file)) return send(await readFile(join(site,file)),type[file]);
        if (path==="/sync/status") return send(JSON.stringify({height:hint}),"application/json");
        requests.push(path);
        if (path==="/sync/proof/"+hint) return send(await read("proof.bin"));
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
        return send(Buffer.concat(body));
    } catch (e) { res.destroy(e); }
});
const profile=await mkdtemp(join(tmpdir(),"psinodew-paged-"));
try {
    server.listen(0,"127.0.0.1");
    await once(server,"listening");
    const origin="http://127.0.0.1:"+server.address().port+"/";
    async function launch(disconnected) {
        offline=disconnected;
        context=await playwright[engine].launchPersistentContext(profile,{offline,headless:true});
        const page=await context.newPage();
        await page.addInitScript(({key,first,cacheBytes})=>{
            if (first) localStorage.setItem(key, JSON.stringify({
                backend:"opfs",pageBytes:65536,cacheBytes
            }));
            window.events=[];
            addEventListener("live-progress",e=>window.events.push(e.detail));
        },{key:"psinodew.mode."+pin.chainId+"."+pin.policy+".storage",first:!disconnected,cacheBytes});
        await page.goto(origin);
        await page.waitForFunction(()=>navigator.serviceWorker.controller!==null);
        return page;
    }
    async function check(page,sample,restored) {
        const r=await (await page.waitForFunction(({n,state})=>window.events.find(e=>
            e.state==="error" || (e.state===state && e.height>=n)),
            {n:sample.height,state:offline?"offline":"synced"},{timeout:60000})).jsonValue();
        assert.notEqual(r.state,"error",r.message);
        for (const key of ["height","id","serviceRoot","nativeRoot"]) assert.equal(r[key],sample[key],key);
        assert.equal(r.backend,"opfs");
        assert.equal(r.pager.pageBytes,65536);
        assert.equal(r.pager.cacheBytes,cacheBytes);
        assert(r.pager.peakResidentBytes<=cacheBytes);
        assert(r.durable && r.databaseBytes>0 && r.manifestBytes>0);
        if (offline) {
            assert.equal(r.pager.writes,0);
            assert.equal(r.pager.evictions,0);
            assert(r.pager.readBytes<r.pager.liveBytes);
        } else {
            assert(r.pager.writes>0 && r.pager.flushes>0);
            if (cacheBytes===8<<20 && !restored) assert(r.pager.evictions>0);
        }
        assert(r.signers.length>=r.required && r.merged.through===through);
        if (restored) assert.equal(r.restored,restored);
        events.push(r);
    }
    const first=await launch(false);
    await check(first,samples[0]);
    const version=context.browser().version();
    const start=requests.length;
    if (values.quota) {
        // Use the same committed checkpoint but a disposable worker. Fail the
        // next persistence barrier after replaying the signed continuation.
        await first.locator("#live-toggle").click();
        await first.waitForFunction(()=>document.querySelector("#live-toggle").textContent.includes("Resume"));
        hint=samples[1].height+1;
        quotaFailure=await first.evaluate(()=>new Promise((resolve,reject)=>{
            const timer=setTimeout(()=>reject(Error("Failed to reach the OPFS barrier")),60000);
            const failure='FileSystemSyncAccessHandle.prototype.flush=function(){throw new DOMException("Simulated disk full","QuotaExceededError");};\n';
            const probe=createReplayer(validator,failure+bundle.worker);
            const run=probe.follow(network,{backend:"opfs",pageBytes:65536,cacheBytes:8<<20,progress:async e=>{
                if (e.state==="checking" || e.state==="restored") return;
                clearTimeout(timer);
                await run.stop();
                resolve({state:e.state,message:e.message});
            }});
        }));
        assert.equal(quotaFailure.state,"error");
        assert.match(quotaFailure.message,/Simulated disk full/);
    }
    await context.close();
    const beforeOffline=requests.length;
    const second=await launch(true);
    await check(second,samples[0],samples[0].height);
    assert.equal(requests.length,beforeOffline);
    hint=samples[1].height+1;
    offline=false;
    await context.setOffline(false);
    await check(second,samples[1],samples[0].height);
    await context.close();
    await check(await launch(true),samples[1],samples[1].height);
    assert(requests.slice(beforeOffline).some(p=>p.startsWith("/sync/delta/")));
    assert(requests.slice(start).every(p=>/^\/sync\/(headers|delta)\//.test(p)));
    console.log(JSON.stringify({engine,version,cacheBytes,quotaFailure,samples,requests,events},null,2));
} finally {
    await context?.close();
    server.close();
    await rm(profile,{recursive:true,force:true,maxRetries:3});
}
