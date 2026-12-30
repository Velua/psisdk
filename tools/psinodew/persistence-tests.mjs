// Usage: node persistence-tests.mjs psinodew.html report.json
import assert from "node:assert/strict";
import {readFile,writeFile} from "node:fs/promises";
import {createServer} from "node:http";
import {createHash} from "node:crypto";
const {chromium,webkit}=await import(process.env.PW || "playwright-core");
const html=await readFile(process.argv[2]);
const report={sha256:createHash("sha256").update(html).digest("hex"),engines:{}};
const server=createServer((req,res)=>{
    res.setHeader("Content-Type","text/html");
    res.end(html);
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
try {
    for (const engine of [chromium,webkit]) {
        const browser=await engine.launch();
        try {
            const page=await browser.newPage();
            page.on("pageerror",e=>console.error(String(e)));
            await page.goto("http://127.0.0.1:"+server.address().port);
            await page.waitForSelector("#config:enabled");
            assert.equal(await page.locator("#status").innerText(),"Native match");
            await page.context().setOffline(true);
            const result=await page.evaluate(async()=>{
                const checks=[];
                const check=(bool,name)=>{ if (!bool) throw Error(name); checks.push(name); };
                const reject=async (name,fn,pattern)=>{
                    try { await fn(); } catch(e) {
                        if (pattern.test(e.message)) {checks.push(name);return;}
                        throw Error(name+" unexpectedly failed with "+e.message);
                    }
                    throw Error("Accepted "+name);
                };
                const {reference:ref,files}=bundle.samples.proofs;
                const chain=ref.chainId, tip=ref.blocks.at(-1).id;
                const durable={storage:"durable"};
                const input=()=>samplePlan("proofs","delta");
                const status=()=>replay.status(chain,"delta");
                const reset=()=>replay.clear(chain,"delta");
                const open=()=>NodeStore.open(chain,false);
                if (indexedDB.databases) check(!(await indexedDB.databases()).length,"memory session opens no database");
                // Drop the worker at a real commit, restart with no input.
                const abort=new AbortController();
                await reject("worker terminated after commit",()=>replay(input(),{
                    ...durable,signal:abort.signal,progress(e){if (e.progress==="commit" && e.height===4) abort.abort();}
                }),/cancelled/);
                const stopped=await status();
                check(stopped.height===4 && stopped.checkpoint===2 && stopped.journalBytes>0 && stopped.pendingBytes>0,"checkpoint plus durable tail");
                check((await replay.status(chain,"full")).height===1,"full validation isolated from joins");
                check((await replay.status(bundle.samples.vectors.reference.chainId,"delta")).height===1,"chains isolated");
                // Fail after two replacement pages succeeded. Recovery needs
                // the old checkpoint, journal AND pending input to survive.
                const replacing=await open();
                const {task,row,successor}=replacing.state.head;
                let writes=0;
                await reject("failed third checkpoint page",()=>replacing.commit(task,row,successor,()=>{
                    if (++writes===3) throw Error("page producer failed");
                    return {part:new Uint8Array(512),hash:null};
                },null,null,true),/page producer failed/);
                replacing.close();
                const recovered=await status();
                check(writes===3 && recovered.revision===stopped.revision &&
                    recovered.journalBytes===stopped.journalBytes &&
                    recovered.pendingBytes===stopped.pendingBytes,"atomic paged checkpoint replacement");
                const rest=await replay.resume(chain,"delta");
                compare(rest,ref,"delta");
                check(rest.replayed===2 && rest.restored===4 && rest.rows[0].number===5,"restart rechecks only committed journal");
                check(!rest.saved.journalBytes && !rest.saved.pendingBytes && rest.saved.checkpoint===9,"compaction removed inbox and journal");
                const reopen=await replay.resume(chain,"delta");
                compare(reopen,ref,"delta");
                check(!reopen.rows.length && !reopen.bytes && !reopen.replayed,"clean restart needs no frames");
                const older=plan(chain,ref.blocks[3].id,"delta",name=>unbase64(files[name]));
                await reject("rollback",()=>replay(older,durable),/predates/);
                const fork=input();
                fork.tip=tip.slice(0,-1)+(tip.endsWith("a")?"b":"a");
                await reject("sibling anchor",()=>replay(fork,durable),/successor/);
                const reader=key=>unbase64(files[key]);
                const toTip=plan(chain,tip,"hybrid",reader,undefined,await status());
                check(!toTip.headers.length && !toTip.deltas.length && toTip.blocks.length===1,"only signed tip required");
                const last=await replay(toTip,durable);
                compare(last,ref,"hybrid");
                check(last.head.id===tip,"execute after recovered join");
                await reset();

                // Abort after the write requests are enqueued but before commit.
                // Instrument only the worker loaded by this test.
                const injected=bundle.worker.replace("nodes.put(next,this.key);",
                    "nodes.put(next,this.key); if (next.head?.row.number===5) tx.abort();");
                check(injected!==bundle.worker,"abort injection installed");
                const fault=createReplayer(validator,injected);
                await reject("interrupted IDB commit",()=>fault(input(),durable),/abort/i);
                check((await status()).height===4,"transaction rollback kept predecessor");
                compare(await replay.resume(chain,"delta"),ref,"delta");
                checks.push("atomic rollback resumed successfully");
                // Corruption during an offline interval.
                const change=async(kind,op,n)=>{
                    const store=await open();
                    const bytes=await store.read(kind,op,n);
                    bytes[Math.floor(bytes.length/2)]^=1;
                    await store.mutate({...store.state},(d,k)=>d.put(bytes,[k,kind,op,n]));
                    store.close();
                };
                await change("snapshot",0,0);
                await reject("changed checkpoint",()=>replay.resume(chain,"delta"),/digest/);
                await reset();
                await reject("interrupted IDB commit again",()=>fault(input(),durable),/abort/i);
                await change("journal",2,4);
                await reject("changed journal",()=>replay.resume(chain,"delta"),/not the bytes/);
                await reset();

                // A real stale writer must fail even if the head height is unchanged.
                const stale=await open();
                const partial=await replay(older,durable);
                await reject("stale writer",()=>stale.clear(),/Another window/);
                stale.close();
                const requested=[];
                const more=plan(chain,tip,"delta",key=>{requested.push(key);return reader(key);},undefined,await status());
                check(requested.length===10 && requested.every(x=>parseInt(x,10)>4),"extension reads only new headers and deltas");
                const altered=structuredClone(more);
                altered.deltas[0][45]^=1;
                await reject("corrupt extension",()=>replay(altered,durable),/not the bytes/);
                check((await status()).id===partial.head.id,"invalid extension cannot overwrite saved head");
                compare(await replay(more,durable),ref,"delta");
                checks.push("replaced invalid batch and extended native head");
                await reset();
                const full=await replay(plan(chain,ref.blocks[3].id,"full",reader),durable);
                const previous=await replay.status(chain,"full");
                const failed=plan(chain,tip,"full",reader,undefined,previous);
                failed.blocks.at(-1)[3]^=1;
                await reject("bad signed suffix",()=>replay(failed,durable),/block 10/);
                check((await replay.status(chain,"full")).id===full.head.id,"partial signed suffix remains uncommitted");
                compare(await replay(plan(chain,tip,"full",reader,undefined,previous),durable),ref,"full");
                compare(await replay.resume(chain,"full"),ref,"full");
                checks.push("executed suffix and restored native state");
                await replay.clear(chain,"full");
                const db=await open();
                const count=await requestValue(db.db.transaction("data").objectStore("data").count());
                check(!count,"forget cleaned all binary data");
                db.close();
                return {checks,stopped};
            });
            report.engines[engine.name()]={...result,version:browser.version()};
            console.log(engine.name(),result.checks.length,"checks");
        } finally { await browser.close(); }
    }
    await writeFile(process.argv[3],JSON.stringify(report,null,2)+"\n");
} finally {server.close();}
