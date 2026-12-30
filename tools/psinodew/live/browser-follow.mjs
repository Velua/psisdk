// Exercise the installed live worker on real data across two journal
// boundaries. Only the height hint is controlled. Keep the original native
// samples outside the page and fail on any attempt to bootstrap again.
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createServer} from "node:http";
import {once} from "node:events";
import {pipeline} from "node:stream/promises";
const [engine,source,...files]=process.argv.slice(2);
const site=new URL(source);
assert(site.origin==="http://127.0.0.1:"+site.port);
const samples=await Promise.all(files.map(async f=>JSON.parse(await readFile(f))));
assert(samples.length>=2 && samples.at(-1).height-samples[0].height>=32);
const browser=await (await import(process.env.PW||"playwright-core"))[engine].launch();
const requests=[],results=[];
let hint=samples[0].height+1,joined=false,unexpected;
const server=createServer(async (req,res)=>{
    const path=req.url;
    if (req.method!=="GET" || !/^\/(|sync\/(status|(proof|stream)\/\d+|(headers|delta|blocks)\/\d+\/\d+))$/.test(path))
        return res.writeHead(404).end();
    if (path==="/sync/status") {
        const reply=JSON.stringify({height:hint});
        return res.writeHead(200,{"Content-Type":"application/json","Content-Length":reply.length}).end(reply);
    }
    if (path!=="/") {
        requests.push(path);
        if (path.startsWith("/sync/blocks/") || (joined && !/^\/sync\/(delta|headers)\//.test(path))) {
            unexpected=path;
            return res.writeHead(400).end();
        }
    }
    try {
        const response=await fetch(new URL(path,site),{redirect:"error"});
        const headers={"Content-Type":response.headers.get("content-type"),"Cache-Control":"no-store"};
        const length=response.headers.get("content-length");
        if (length) headers["Content-Length"]=length;
        res.writeHead(response.status,headers);
        await pipeline(response.body,res);
    } catch {res.destroy();}
});
server.listen(0,"127.0.0.1");
await once(server,"listening");
try {
    const ctx=await browser.newContext({serviceWorkers:"block"});
    const page=await ctx.newPage();
    await page.addInitScript(()=>{
        window.progress=[];
        window.addEventListener("live-progress",({detail})=>{
            if (["error","synced","offline"].includes(detail.state)) window.progress.push(detail);
        });
    });
    const check=async expected=>{
        const result=await (await page.waitForFunction(h=>window.progress.find(x=>
            x.state!=="synced" || x.height===h),expected.height,{timeout:60000})).jsonValue();
        assert(!unexpected,unexpected);
        assert.equal(result.state,"synced",result.message);
        assert.equal(result.mode,"delta");
        assert.equal(result.finalized,expected.height+1);
        assert(!result.rebuilt);
        for (const key of ["id","serviceRoot","nativeRoot"]) assert.equal(result[key],expected[key]);
        results.push({height:result.height,id:result.id,serviceRoot:result.serviceRoot,
            nativeRoot:result.nativeRoot,restored:result.restored,finalized:result.finalized});
        return result;
    };
    await page.goto("http://127.0.0.1:"+server.address().port+"/");
    const initial=await check(samples[0]);
    assert(initial.merged.files>0);
    joined=true;
    const boundary=requests.length;
    for (const sample of samples.slice(1)) {
        assert(sample.height>=hint);
        hint=sample.height+1;
        await page.evaluate(()=>window.dispatchEvent(new Event("online")));
        await check(sample);
    }
    await page.reload();
    const restored=await check(samples.at(-1));
    assert.equal(restored.restored,samples.at(-1).height);
    assert(requests.slice(boundary).some(path=>path.startsWith("/sync/delta/")));
    console.log(JSON.stringify({engine,version:browser.version(),initial:requests.slice(0,boundary),
        follow:requests.slice(boundary),merged:initial.merged,results},null,2));
} finally {
    await browser.close();
    server.close();
}
