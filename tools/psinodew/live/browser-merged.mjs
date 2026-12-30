// Exercise real bridge responses with a fixed, independently sampled native
// height. Require two available sets for the explicit retention-gap case.
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createServer} from "node:http";
import {once} from "node:events";
import {pipeline} from "node:stream/promises";

const [source,sample,engine="chromium"]=process.argv.slice(2);
const expected=JSON.parse(await readFile(sample));
const origin=new URL(source);
assert(origin.origin==="http://127.0.0.1:"+origin.port);
const browser=await (await import(process.env.PW || "playwright-core"))[engine].launch();
const results=[];
const streamed=p=>p.startsWith("/sync/stream/");
let fault,paths,proxyError;

// Fragment real responses without buffering a set. Read just the wire header
// of each frame, then pass its payload through in bounded pieces.
async function* perturb(body,scenario) {
    const reader=body.getReader();
    let pending=Buffer.alloc(0);
    async function read(n) {
        const result=Buffer.allocUnsafe(n);
        for (let i=0;i<n;) {
            if (!pending.length) {
                const {done,value}=await reader.read();
                assert(!done,"Unexpected EOF from bridge");
                pending=Buffer.from(value.buffer,value.byteOffset,value.byteLength);
            }
            const take=pending.copy(result,i);
            pending=pending.subarray(take);
            i+=take;
        }
        return result;
    }
    try {
        for (;;) {
            const header=await read(5);
            const tag=header[4];
            let size=header.readUInt32LE()-1;
            assert([1,3,4].includes(tag) && size>=0);
            yield header.subarray(0,2);
            yield header.subarray(2);
            if (tag===4) {
                assert(size>=8);
                const indices=await read(8);
                size-=8;
                if (scenario==="order") indices.writeUInt32LE(1,4);
                yield indices;
            }
            while (size) {
                const part=await read(Math.min(size,65536));
                size-=part.length;
                if (tag===4 && scenario==="disconnect") {
                    yield part;
                    throw Error("disconnect");
                }
                if (tag===4 && scenario==="mid-file") {
                    yield part.subarray(0,Math.ceil(part.length/2));
                    return;
                }
                if (tag===4 && scenario==="file") {
                    part[0]^=1;
                    scenario=null;
                }
                if (tag===1 && !size) {
                    if (scenario==="truncated") {
                        yield part.subarray(0,-1);
                        return;
                    }
                    if (scenario==="own-delta") part[part.length-1]^=1;
                }
                yield part;
            }
            if (tag===1) {
                assert(!pending.length && (await reader.read()).done,"Bridge sent trailing bytes");
                if (scenario==="trailing") yield Buffer.of(0);
                return;
            }
        }
    } finally { await reader.cancel(); }
}

const proxy=createServer(async(req,res)=>{
    const scenario=fault;
    try {
        const path=req.url;
        if (req.method!=="GET" ||
            !/^\/(|sync\/(status|(proof|stream)\/\d+|(delta|headers|blocks)\/\d+\/\d+))$/.test(path)) {
            res.writeHead(404).end();
            return;
        }
        const send=(data,type)=>res.writeHead(200,{"Content-Type":type,"Content-Length":data.length,
            "Cache-Control":"no-store"}).end(data);
        paths.push(path);
        if (path==="/sync/status")
            return send(Buffer.from(JSON.stringify({height:expected.height+1})),"application/json");
        if (scenario==="pruned" && streamed(path) &&
            paths.filter(streamed).length===1) return res.writeHead(410).end();
        const upstream=await fetch(new URL(path,origin),{redirect:"error"});
        if (!upstream.ok) {
            await upstream.body?.cancel();
            return res.writeHead(upstream.status).end();
        }
        if (streamed(path)) {
            assert.equal(upstream.headers.get("content-length"),null);
            res.writeHead(200,{"Content-Type":"application/octet-stream","Cache-Control":"no-store"});
            await pipeline(perturb(upstream.body,scenario),res);
            return;
        }
        const bytes=Buffer.from(await upstream.arrayBuffer());
        if (scenario==="proof" && path.startsWith("/sync/proof/")) bytes[bytes.length-1]^=1;
        send(bytes,upstream.headers.get("content-type"));
    } catch (e) {
        if (e.code!=="ERR_STREAM_PREMATURE_CLOSE" && e.code!=="ECONNRESET" &&
            !(scenario==="disconnect" && e.message==="disconnect")) proxyError=e;
        if (res.headersSent) res.destroy();
        else res.writeHead(502).end();
    }
});
proxy.listen(0,"127.0.0.1");
await once(proxy,"listening");
const local="http://127.0.0.1:"+proxy.address().port+"/";

async function stored(page) {
    return page.evaluate(async()=>{
        const read=req=>new Promise((resolve,reject)=>{
            req.onsuccess=()=>resolve(req.result);
            req.onerror=()=>reject(req.error);
        });
        const open=indexedDB.open("psinodew-7bcb9f23");
        open.onupgradeneeded=()=>open.transaction.abort();
        const db=await read(open);
        try {
            const tx=db.transaction(["nodes","data"]);
            return await Promise.all(["nodes","data"].map(name=>read(tx.objectStore(name).count())));
        } finally { db.close(); }
    });
}

function verified(r) {
    assert.equal(r.state,"synced",r.message);
    assert(r.merged && r.merged.files>0);
    for (const k of ["id","height","serviceRoot","nativeRoot"]) assert.equal(r[k],expected[k],k);
    assert(!paths.some(x=>x.startsWith("/sync/blocks/")));
}

try {
    for (const scenario of ["proof","file","own-delta","order","mid-file","truncated",
                            "trailing","disconnect","pruned",null]) {
        const context=await browser.newContext({serviceWorkers:"block"});
        fault=scenario;
        paths=[];
        try {
            const page=await context.newPage();
            await page.addInitScript(()=>{
                window.addEventListener("live-progress",({detail})=>{
                    if (["synced","error","offline"].includes(detail.state)) window.outcome??=detail;
                });
            });
            await page.goto(local);
            const get=async()=>{
                const outcome=await (await page.waitForFunction(()=>window.outcome)).jsonValue();
                if (proxyError) throw proxyError;
                return outcome;
            };
            const r=await get();
            if (scenario && scenario!=="pruned") {
                assert.equal(r.state,scenario==="disconnect"?"offline":"error",scenario+": "+r.message);
                assert.equal(r.height,1);
                assert(!r.id && !r.finalized);
                assert(!paths.some(x=>/^\/sync\/(delta|blocks)\//.test(x)));
                assert.equal(paths.filter(streamed).length,scenario==="proof"?0:1);
                const counts=await stored(page);
                assert.deepEqual(counts,[0,0],"An incomplete set published state");
                const failed=paths;
                paths=[];
                fault=null;
                // Real interruptions retry in place. On a bad proof or malformed
                // response, explicitly reopen in the same browser profile.
                if (scenario==="disconnect") await page.evaluate(()=>{ window.outcome=null; });
                else await page.reload();
                const retry=await get();
                assert.equal(retry.restored,null);
                verified(retry);
                assert.equal(paths.filter(streamed).length,1);
                results.push({fault:scenario,message:r.message,paths:failed,counts,
                    retry:{height:retry.height,id:retry.id,paths}});
                continue;
            }
            verified(r);
            assert.equal(paths.filter(streamed).length,scenario?2:1);
            results.push({fault:scenario,paths,merged:r.merged,height:r.height,id:r.id,
                nativeRoot:r.nativeRoot,serviceRoot:r.serviceRoot});
        } finally { await context.close(); }
    }
    assert(results.at(-2).merged.through<results.at(-1).merged.through);
    console.log(JSON.stringify({engine,version:browser.version(),results},null,2));
} finally { await browser.close();proxy.close(); }
