// Exercise real bridge responses with a fixed, independently sampled native
// height. Require two available sets for the explicit retention-gap case.
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createServer} from "node:http";
import {once} from "node:events";

const [source,sample,engine="chromium"]=process.argv.slice(2);
const expected=JSON.parse(await readFile(sample));
const origin=new URL(source);
assert(origin.origin==="http://127.0.0.1:"+origin.port);
const browser=await (await import(process.env.PW || "playwright-core"))[engine].launch();
const results=[];
let fault,paths;
const proxy=createServer(async(req,res)=>{
    try {
        const path=req.url;
        if (req.method!=="GET" ||
            !/^\/(|sync\/(status|(proof|set)\/\d+|(delta|headers|blocks)\/\d+\/\d+))$/.test(path)) {
            res.writeHead(404).end();
            return;
        }
        const send=(data,type)=>res.writeHead(200,{"Content-Type":type,"Content-Length":data.length,
            "Cache-Control":"no-store"}).end(data);
        paths.push(path);
        if (path==="/sync/status")
            return send(Buffer.from(JSON.stringify({height:expected.height+1})),"application/json");
        if (fault==="pruned" && path.startsWith("/sync/set/") &&
            paths.filter(p=>p.startsWith("/sync/set/")).length===1) return res.writeHead(410).end();
        const upstream=await fetch(new URL(path,origin),{redirect:"error"});
        if (!upstream.ok) return res.writeHead(upstream.status).end();
        const bytes=Buffer.from(await upstream.arrayBuffer());
        if (fault && path.startsWith("/sync/"+fault+"/")) bytes[bytes.length-1]^=1;
        send(bytes,upstream.headers.get("content-type"));
    } catch { res.writeHead(502).end(); }
});
proxy.listen(0,"127.0.0.1");
await once(proxy,"listening");
const local="http://127.0.0.1:"+proxy.address().port+"/";
try {
    for (fault of ["proof","set","pruned",null]) {
        const context=await browser.newContext({serviceWorkers:"block"});
        paths=[];
        try {
            const page=await context.newPage();
            await page.addInitScript(()=>{
                window.addEventListener("live-progress",({detail})=>{
                    if (["synced","error","offline"].includes(detail.state)) window.outcome??=detail;
                });
            });
            await page.goto(local);
            const get=async()=>await (await page.waitForFunction(()=>window.outcome)).jsonValue();
            const r=await get();
            if (fault==="proof" || fault==="set") {
                assert.equal(r.state,"error",r.message);
                assert.equal(r.height,1);
                assert(!paths.some(x=>/^\/sync\/(delta|blocks)\//.test(x)));
                if (fault==="proof") assert(!paths.some(x=>x.startsWith("/sync/set/")));
                results.push({fault,message:r.message,paths});
                // A fresh attempt in the same profile must not see any
                // committed speculative head after verification stopped.
                fault=null;
                await page.reload();
                const retry=await get();
                assert.equal(retry.restored,null);
                assert.equal(retry.state,"synced");
                assert.equal(retry.id,expected.id);
                continue;
            }
            assert.equal(r.state,"synced",r.message);
            assert(r.merged && r.merged.files>0);
            for (const k of ["id","height","serviceRoot","nativeRoot"]) assert.equal(r[k],expected[k]);
            assert.equal(paths.filter(x=>x.startsWith("/sync/set/")).length,fault?2:1);
            assert(!paths.some(x=>x.startsWith("/sync/blocks/")));
            results.push({fault,paths,merged:r.merged,height:r.height,id:r.id,
                nativeRoot:r.nativeRoot,serviceRoot:r.serviceRoot});
        } finally { await context.close(); }
    }
    assert(results[2].merged.through<results[3].merged.through);
    console.log(JSON.stringify({engine,version:browser.version(),results},null,2));
} finally { await browser.close();proxy.close(); }
