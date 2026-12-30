// Abort a multi-record snapshot swap, then kill the worker after a successful
// compaction. Recover both times using only stored data. Requires 67+ blocks.
import assert from "node:assert/strict";
import {readFile,writeFile,mkdtemp,rm,copyFile} from "node:fs/promises";
import {createServer} from "node:http";
import {join} from "node:path";
import {tmpdir} from "node:os";
const {chromium,webkit}=await import(process.env.PW || "playwright-core");
const [file,corpus,output]=process.argv.slice(2);
const html=await readFile(file);
const ref=JSON.parse(await readFile(join(corpus,"index.json")));
assert(ref.blocks.length>=67);
const names=ref.blocks.flatMap(r=>[r.header,r.delta]).filter(Boolean);
const scratch=await mkdtemp(join(process.platform==="darwin"?"/private/tmp":tmpdir(),"psinodew-log-"));
const files=[];
for (const name of names) {
    assert(/^\d{8,10}\.(header|delta)$/.test(name));
    await copyFile(join(corpus,name),join(scratch,name));
    files.push(join(scratch,name));
}
const server=createServer((_,res)=>{res.setHeader("Content-Type","text/html");res.end(html);});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const results=[];
try {
    for (const engine of [chromium,webkit]) {
        const browser=await engine.launch();
        try {
            const page=await browser.newPage();
            await page.goto("http://127.0.0.1:"+server.address().port);
            await page.waitForSelector("#config:enabled");
            await page.context().setOffline(true);
            await page.setInputFiles("#files",files);
            const result=await page.evaluate(async ref=>{
                const {chainId:chain,blocks}=ref;
                const input=new Map(Array.from(element("files").files,f=>[f.name,f]));
                const batch=plan(chain,blocks.at(-1).id,"delta",name=>input.get(name));
                const record=[];
                const options={storage:"durable",progress(e){if(e.progress==="commit") record.push(e.height);}};
                const changed=bundle.worker.replace("nodes.put(next,this.key);",
                    "nodes.put(next,this.key); if (next.head?.base.height===34) tx.abort();");
                let failure;
                try { await createReplayer(validator,changed)(batch,options); } catch(err) {failure=err.message;}
                if (!/abort/i.test(failure)) throw Error("Expected a rolled-back snapshot transaction");
                const original=await replay.status(chain,"delta");
                const abort=new AbortController();
                const onCommit=e=>{
                    options.progress(e);
                    if (e.progress==="commit" && e.height===65) abort.abort();
                };
                try {
                    await replay.resume(chain,"delta",{signal:abort.signal,progress:onCommit});
                    throw Error("Expected a terminated worker");
                } catch(err) { if (!/cancelled/.test(err.message)) throw err; }
                const compact=await replay.status(chain,"delta");
                const end=await replay.resume(chain,"delta",options);
                compare(end,ref,"delta");
                return {original,compact,final:end.saved,replayed:end.replayed,committed:record};
            },ref);
            assert.equal(result.original.height,33);
            assert.equal(result.original.checkpoint,2);
            assert.equal(result.compact.height,65);
            assert.equal(result.compact.checkpoint,34);
            assert.equal(result.replayed,31);
            assert.equal(result.final.journalBytes,0);
            assert.equal(result.final.pendingBytes,0);
            assert.deepEqual(result.committed,ref.blocks.slice(0,-1).map(b=>b.number));
            console.log(engine.name(),result.committed.length,"distinct committed deltas");
            results.push({engine:engine.name(),...result});
        } finally {await browser.close();}
    }
    await writeFile(output,JSON.stringify(results,null,2)+"\n");
} finally {server.close();await rm(scratch,{recursive:true,force:true});}
