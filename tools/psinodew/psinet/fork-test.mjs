// Use two signed native histories with a shared genesis, and a later fork.
// Exercise the packaged ES modules independently of the inline demonstration.
const {chromium,webkit}=await import(process.env.PW || "playwright-core");
import {createServer} from "node:http";
import {readFile,mkdtemp,rm,copyFile} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import assert from "node:assert/strict";

const [kit,first,second]=process.argv.slice(2);
const reference=async dir=>JSON.parse(await readFile(join(dir,"index.json")));
const [a,b]=await Promise.all([reference(first),reference(second)]);
assert.equal(a.chainId,b.chainId);
const different=a.blocks.findIndex((r,i)=>r.id!==b.blocks[i]?.id);
assert(different>0 && different<a.blocks.length-2);
const height=a.blocks[different].number;
const scratch=await mkdtemp(join(process.platform==="darwin"?"/private/tmp":tmpdir(),"psinodew-fork-"));
async function prepare(input,chain,label) {
    const paths=[];
    for (const block of chain.blocks) {
        for (const name of [block.header,block.delta]) {
            if (!name) continue;
            assert(/^\d{8,10}\.(header|delta)$/.test(name));
            const path=join(scratch,label+"-"+name);
            await copyFile(join(input,name),path);
            paths.push(path);
        }
    }
    return paths;
}
const paths=[...await prepare(first,a,"a"),...await prepare(second,b,"b")];
const assets=new Map();
for (const name of ["psinodew.mjs","store.mjs","worker.js","psinodew.wasm"])
    assets.set("/"+name,await readFile(join(kit,name)));
const server=createServer((req,res)=>{
    if (req.url==="/") {
        res.setHeader("Content-Type","text/html");
        res.end("<input type=file multiple>");
    } else if (assets.has(req.url)) {
        res.setHeader("Content-Type",req.url.endsWith("wasm")?"application/wasm":"text/javascript");
        res.end(assets.get(req.url));
    } else {res.statusCode=404;res.end();}
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const results=[];
try {
    for (const engine of [chromium,webkit]) {
        const browser=await engine.launch();
        try {
            const page=await browser.newPage();
            await page.goto("http://127.0.0.1:"+server.address().port);
            await page.setInputFiles("input",paths);
            await page.evaluate(async()=>{
                const {createReplayer,plan}=await import("./psinodew.mjs");
                const wasm=await (await fetch("psinodew.wasm")).arrayBuffer();
                window.run=createReplayer(new Uint8Array(wasm),await (await fetch("worker.js")).text());
                window.plan=plan;
            });
            await page.context().setOffline(true);
            const result=await page.evaluate(async({a,b,height})=>{
                const chain=a.chainId;
                const files=new Map([...document.querySelector("input").files].map(f=>[f.name,f]));
                async function extend(prefix,tip) {
                    const saved=await run.status(chain,"delta");
                    const input=plan(chain,tip,"delta",name=>files.get(prefix+"-"+name),undefined,saved);
                    return run(input,{storage:"durable"});
                }
                const start=await extend("a",a.blocks.find(r=>r.number===height+1).id);
                const before=(await run.resume(chain,"delta")).head;
                let refusal;
                try { await extend("b",b.blocks.at(-1).id); } catch(e) {refusal=e.message;}
                const after=await run.status(chain,"delta");
                const original=await extend("a",a.blocks.at(-1).id);
                const final=await run.resume(chain,"delta");
                return {start:start.head.id,refusal,before:before.id,after:after.id,
                    continued:original.head.id,reopened:final.head.id,rowHash:final.lastRow.rowHash};
            },{a,b,height});
            const prior=a.blocks[different].id;
            assert.equal(result.start,prior);
            assert.equal(result.before,prior);
            assert.equal(result.after,prior);
            assert.match(result.refusal,/Broken header chain/);
            assert.equal(result.continued,a.blocks.at(-2).id);
            assert.equal(result.reopened,result.continued);
            assert.equal(result.rowHash,a.blocks.at(-2).rowHash);
            results.push({engine:engine.name(),version:browser.version(),height,...result});
        } finally {await browser.close();}
    }
    console.log(JSON.stringify(results,null,2));
} finally {
    server.close();
    await rm(scratch,{recursive:true,force:true});
}
