// Test on a disposable, signed dev chain with two real native
// state-checksum samples. Only the height hint and negative cases are mocked.
import {strict as assert} from "node:assert";
import {readFile,writeFile} from "node:fs/promises";
import {createServer} from "node:http";
import {createHash} from "node:crypto";
const {chromium,webkit}=await import(process.env.PW || "playwright-core");
const [site,before,after,output,engineName="chromium"]=process.argv.slice(2);
const samples=await Promise.all([before,after].map(async file=>JSON.parse(await readFile(file))));
const [a,b]=samples;
assert(b.height>a.height && b.height-a.height<=16);
assert.equal(new URL(site).hostname,"127.0.0.1");
let hint,damage="",requests=[];
const server=createServer(async (req,res)=>{
    try {
        const path=req.url;
        if (!/^\/(|sync\/(status|(proof|stream)\/\d+|(blocks|headers|delta)\/\d+\/\d+)|icon-192.png|manifest.webmanifest)$/.test(path)) {
            res.writeHead(404).end();return;
        }
        if (path==="/sync/status") {
            const text=JSON.stringify({height:hint});
            res.writeHead(200,{"Content-Length":text.length,"Content-Type":"application/json"}).end(text);
            return;
        }
        const actual=await fetch(new URL(path,site),{redirect:"error"});
        if ((actual.status===410 && path.startsWith("/sync/delta/")) ||
            ([404,410,413].includes(actual.status) && /^\/sync\/(proof|stream)\//.test(path))) {
            requests.push({path,status:actual.status});
            res.writeHead(actual.status).end();
            return;
        }
        assert(actual.ok);
        const data=Buffer.from(await actual.arrayBuffer());
        if (path.startsWith("/sync/")) requests.push({path,bytes:data.length});
        if (damage==="signature" && path.startsWith("/sync/headers/")) data[data.length-1]^=1;
        if (damage==="frame" && path.startsWith("/sync/headers/")) data.writeUInt32LE(0);
        if (damage==="delta" && (path.startsWith("/sync/delta/") || path.startsWith("/sync/blocks/"))) data[data.length-1]^=1;
        res.writeHead(200,{"Content-Type":actual.headers.get("content-type"),"Content-Length":data.length});
        res.end(data);
    } catch(e) { console.error(e);res.writeHead(502).end(); }
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const origin="http://127.0.0.1:"+server.address().port+"/";
const browser=await ({chromium,webkit})[engineName].launch();
const ctx=await browser.newContext({serviceWorkers:"block"});
const report={engineName,version:browser.version(),siteHash:createHash("sha256").update(
    Buffer.from(await (await fetch(site)).arrayBuffer())).digest("hex"),samples,modes:{},rejections:[]};
async function open(mode) {
    const p=await ctx.newPage();
    p.on("pageerror",e=>console.error(e));
    await p.addInitScript(mode=>{
        if (mode && location.protocol==="http:") {
            window.addEventListener("live-progress",({detail:d})=>{
                if (d.state==="error") console.error(d.message);
                if (d.state==="synced"||d.state==="error"||d.state==="offline") window.finished=d;
            });
            window.addEventListener("live-rows",({detail})=>{
                window.recent=detail.rows.filter(row=>row.traces?.length).map(row=>({
                    number:row.number,tx:row.traces.map(t=>t.id),claimsChecked:row.claimsChecked,proofs:row.proofTraces.length
                }));
            });
        }
    },mode);
    await p.goto(origin);
    if (await p.locator("#live-mode").inputValue()!==mode) {
        await p.evaluate(mode=>{
            window.finished=null;
            const select=document.querySelector("#live-mode");
            select.value=mode;
            select.dispatchEvent(new Event("change"));
        },mode);
    }
    return p;
}
async function result(p) {
    await p.waitForFunction(()=>window.finished,null,{timeout:240000});
    return await p.evaluate(()=>window.finished);
}
async function verify(p,mode,sample) {
    const d=await result(p);
    assert.equal(d.state,"synced",JSON.stringify(d));
    assert.equal(d.mode,mode);
    assert.equal(d.finalized,sample.height+(mode==="delta"?1:0));
    for (const key of ["height","id","serviceRoot","nativeRoot"]) assert.equal(d[key],sample[key],key);
    console.log(engineName,mode,d.height,"verified",d.stored);
    if (process.env.PSINODEW_EXPECT_BFT) {
        assert.equal(d.consensus,"bft");
        assert(d.required===Math.floor(2*d.producers.length/3)+1);
        assert(new Set(d.signers).size>=d.required);
        assert(d.signers.every(v=>d.producers.includes(v)));
    }
    const {consensus,producers,signers,required,handoff,serviceRoot,nativeRoot,finalized,finalId}=d;
    return {height:d.height,id:d.id,restored:d.restored,stored:d.stored,consensus,producers,
        signers,required,handoff,serviceRoot,nativeRoot,finalized,finalId,transactions:await p.evaluate(()=>window.recent)};
}
try {
    for (const mode of ["delta","transition","full"]) {
        const offset=mode==="delta"?1:0;
        hint=a.height+offset;
        const info=report.modes[mode]={};
        const start=performance.now();
        let p=await open(mode);
        info.fresh=await verify(p,mode,a);
        info.ms=Math.round(performance.now()-start);
        await p.close();
        hint=b.height+offset;
        p=await open(mode);
        info.reopened=await verify(p,mode,b);
        assert.equal(info.reopened.restored,a.height);
        if (mode!=="delta") {
            for (const row of info.reopened.transactions) {
                assert.equal(row.claimsChecked,mode==="full");
                if (mode==="transition") assert.equal(row.proofs,0);
            }
        }
        await p.close();
        p=await open(mode);
        info.journal=await verify(p,mode,b);
        assert.equal(info.journal.restored,b.height);
        if (process.env.PSINODEW_EXPECT_ROTATION || process.env.PSINODEW_EXPECT_JOINT) {
            const {handoff}=info.reopened;
            if (process.env.PSINODEW_EXPECT_JOINT) {
                assert(handoff.start<=a.height && a.height+offset<handoff.end);
            } else assert(handoff.start>a.height);
            assert(handoff.end<=b.height);
            assert.deepEqual(handoff.outgoing,info.fresh.producers);
            assert.deepEqual(handoff.incoming,info.reopened.producers);
            assert.notDeepEqual(handoff.outgoing,handoff.incoming);
            assert.deepEqual(info.journal.handoff,handoff);
            for (const group of ["outgoing","incoming"]) {
                const votes=new Set(handoff[group+"Voters"]);
                const threshold=Math.floor(2*handoff[group].length/3)+1;
                assert.equal(handoff[group+"Required"],threshold);
                assert(votes.size>=threshold && Array.from(votes).every(name=>handoff[group].includes(name)));
            }
        }
        await p.close();
        await writeFile(output,JSON.stringify(report,null,2));
    }
    const strict=report.modes.full.reopened.transactions;
    const skipped=report.modes.transition.reopened.transactions;
    assert.deepEqual(strict.map(r=>r.tx),skipped.map(r=>r.tx));
    if (process.env.PSINODEW_EXPECT_TX) {
        const row=strict.find(r=>r.tx.includes(process.env.PSINODEW_EXPECT_TX));
        assert(row && row.proofs>0,"Expected a real signed transaction");
    }
    for (const fault of ["signature","frame","delta","rollback"]) {
        damage=fault;
        hint=b.height+(fault==="rollback"?0:4);
        requests=[];
        const p=await open("delta");
        const d=await result(p);
        assert.equal(d.state,"error",JSON.stringify(d));
        assert.equal(d.id,b.id);
        if (fault!=="delta") assert(!requests.some(r=>r.path.startsWith("/sync/delta/")));
        if (fault==="rollback") assert.equal(requests.length,0);
        report.rejections.push({fault,reason:d.message,requests});
        await p.close();
    }
    damage="";
    hint=b.height+1;
    const p=await open("delta");
    assert.equal((await verify(p,"delta",b)).restored,b.height);
    await p.close();
    await writeFile(output,JSON.stringify(report,null,2)+"\n");
    console.log("Unchanged after",report.rejections.length,"rejections");
} finally { await browser.close();server.close(); }
