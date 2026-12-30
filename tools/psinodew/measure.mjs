// Offline replay and recovery against the independently generated native index.
// Only the page is served on loopback. No chain data is served over HTTP.
import assert from "node:assert/strict";
import {readFile,writeFile,readdir,stat,mkdtemp,rm,cp} from "node:fs/promises";
import {createServer} from "node:http";
import {createHash} from "node:crypto";
import {resolve,join} from "node:path";
import {tmpdir} from "node:os";
import {sampleReplayRSS} from "./pwa/rss.mjs";

const {chromium,webkit}=await import(process.env.PW || "playwright-core");
const [shell,input,output,engine="chromium",only]=process.argv.slice(2);
const browserType={chromium,webkit}[engine];
const html=await readFile(shell);
const ref=JSON.parse(await readFile(join(input,"index.json"),"utf8"));
const report={chain:ref.chainId,tip:ref.blocks.at(-1).id,engine,
    htmlSha256:createHash("sha256").update(html).digest("hex"),runs:[]};
const root=await mkdtemp(join(process.platform==="darwin"?"/private/tmp":tmpdir(),"psinodew-measure-"));
const source=join(root,"source");
await cp(resolve(input),source,{recursive:true});
const server=createServer((req,res)=>{
    res.setHeader("Content-Type","text/html");
    res.end(html);
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));

async function disk(dir) {
    let bytes=0,allocated=0,count=0;
    for (const entry of await readdir(dir,{recursive:true}).catch(()=>[])) {
        const s=await stat(join(dir,entry));
        if (s.isFile()) {bytes+=s.size; allocated+=s.blocks*512; count++;}
    }
    return {bytes,allocated,count};
}
let browser,page,profile;
async function start(name) {
    profile=join(root,name);
    browser=await browserType.launchPersistentContext(profile,{headless:true});
    report.version=browser.browser().version();
    page=browser.pages()[0] || await browser.newPage();
    await page.goto("http://127.0.0.1:"+server.address().port);
    await page.waitForSelector("#config:enabled");
    assert.equal(await page.locator("#status").innerText(),"Native match");
    await browser.setOffline(true);
}
async function stop() {
    await browser.close();
    browser=null;
    if (engine==="chromium") report.runs.at(-1).profileIDB=await disk(join(profile,"Default","IndexedDB"));
}
async function run(mode,storage,end=ref.blocks.at(-1).number,restore=false) {
    const expected={...ref,blocks:ref.blocks.filter(row=>row.number<=end)};
    const files=expected.blocks.flatMap(b=>[b.header,b.delta,b.block]).filter(Boolean);
    assert(files.every(name=>/^\d{8,10}\.(pssz|delta|header)$/.test(name)));
    const before=storage==="memory"?null:await page.evaluate(({chain,mode})=>replay.status(chain,mode),{chain:ref.chainId,mode});
    await page.setInputFiles("#files",restore?[]:files.filter(name=>!before || parseInt(name,10)>before.height).map(name=>join(source,name)));
    const entry={mode,storage,end,restore};
    const exec=async()=>{
        entry.run=await page.evaluate(async({mode,storage,expected,restore})=>{
            if (navigator.onLine) throw Error("Expected an offline browser");
            const chain=expected.chainId;
            const result=await (async()=>{
                if (restore) return replay.resume(chain,mode);
                const saved=storage==="durable"?await replay.status(chain,mode):null;
                const files=new Map(Array.from(document.getElementById("files").files,f=>[f.name,f]));
                const batch=plan(chain,expected.blocks.at(-1).id,mode,key=>files.get(key),undefined,saved);
                return replay(batch,{storage});
            })();
            compare(result,expected,mode);
            const {rows,lastRow,...stats}=result;
            const row=rows.at(-1)||lastRow;
            const estimate=await navigator.storage.estimate();
            return {...stats,matched:rows.length,transactions:rows.reduce((s,r)=>s+(r.traces?.length||0),0),
                    lastRowCount:row.rowCount,lastRowHash:row.rowHash,originBytes:estimate.usage};
        },{mode,storage,expected,restore});
    };
    if (engine==="chromium") entry.renderer=await sampleReplayRSS(await browser.browser().newBrowserCDPSession(),page,exec);
    else await exec();
    console.log(engine,mode,storage,end,restore?"reopen":"apply",entry.run.head.height,
        Math.round(entry.run.elapsedMs)+"ms",entry.run.memory,"wasm bytes",entry.run.saved?.checkpointBytes||0,"IDB payload");
    report.runs.push(entry);
    await writeFile(output,JSON.stringify(report,null,2)+"\n");
}
try {
    if (!only || only==="delta") {
        await start("memory"); await run("delta","memory"); await stop();
        await start("delta"); await run("delta","durable"); await stop();
        await start("delta"); await run("delta","durable",undefined,true);
        await run("hybrid","durable"); await stop();
        await start("delta"); await run("hybrid","durable",undefined,true); await stop();
    }
    if (!only || only==="full") {
        await start("full"); await run("full","memory"); await stop();
        await start("durable"); await run("full","durable"); await stop();
        await start("durable"); await run("full","durable",undefined,true); await stop();
    }
    if (!only || only==="extend") {
        const split=ref.blocks.at(-6).number;
        await start("extend"); await run("delta","durable",split); await stop();
        await start("extend"); await run("delta","durable"); await stop();
    }
    await writeFile(output,JSON.stringify(report,null,2)+"\n");
} finally {
    await browser?.close();
    server.close();
    await rm(root,{recursive:true,force:true});
}
