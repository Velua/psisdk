// Run against the very same offline HTML file that is distributed.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import {resolve} from "node:path";
import assert from "node:assert/strict";

const { chromium, webkit } = await import(process.env.PW || "playwright-core");
const pageURL = pathToFileURL(process.argv[2]);
const report = {
    htmlSha256: createHash("sha256").update(await readFile(pageURL)).digest("hex"),
    browsers: [],
};
for (const engine of [chromium,webkit]) {
    const browser = await engine.launch({headless:true});
    try {
        const ctx = await browser.newContext({ offline:true, serviceWorkers:"block", viewport:{width:1230,height:880} });
        const network = [];
        ctx.on("request", req => { if (!/^(blob|file|data):/.test(req.url())) network.push(req.url()); });
        const page = await ctx.newPage();
        const errors = [];
        page.on("pageerror", err => errors.push(err.message));
        await page.goto(pageURL.href);
        const waitUI = async () => {
            await page.waitForFunction(()=>!document.getElementById("config").disabled);
            const status=await page.locator("#status").innerText();
            if (status==="Rejected") throw Error(await page.locator("#message").innerText());
            return status;
        };
        assert.equal(await waitUI(),"Native match");
        await page.locator("#line button").nth(1).click();
        assert.equal(await page.locator("#block").innerText(),"Block 3");
        const run = await page.evaluate(async () => {
            if (navigator.onLine) throw Error("Browser is online");
            const module = await WebAssembly.compile(validator);
            const imports = WebAssembly.Module.imports(module).map(i=>i.module+"."+i.name).sort();
            if (imports.join() !== "clock.monotonic_ms,clock.unix_ms,pager.flush,pager.read,pager.write")
                throw Error("Unexpected validator imports");
            const runs = [], rejections = [];
            for (const [name,sample] of Object.entries(bundle.samples)) {
                const last = sample.reference.blocks.at(-1).number;
                const modes = [["full"],["transition"],["delta"]];
                for (let n=2; n<last; n++) modes.push(["hybrid",n]);
                for (const [mode,through] of modes) {
                    const plan = samplePlan(name,mode,through);
                    const data = await replay(plan);
                    compare(data,sample.reference,mode);
                    if (data.rows.filter(r=>r.kind==="delta").length!==plan.deltas.length ||
                        data.rows.filter(r=>r.kind==="executed").length!==plan.blocks.length)
                        throw Error("Replay path mismatch");
                    if (mode==="transition" && data.rows.some(row=>row.claimsChecked || row.proofTraces.length))
                        throw Error("Unexpected claim verification");
                    runs.push({name,mode,through:plan.through,...data});
                }
            }
            const {reference,files} = bundle.samples.proofs;
            async function reject(test,mode,edit,expected,through) {
                const input = samplePlan("proofs",mode,through);
                edit(input);
                let error;
                try { await replay(input); } catch (e) {error = e.message;}
                if (!error || !expected.test(error)) throw Error(test+" failed, got "+error);
                rejections.push({test,error});
            }
            for (const b of reference.blocks) {
                for (const key of ["badProof","badSignature","badOldKey"]) {
                    if (!b[key]) continue;
                    const expected = new RegExp("^block "+b.number+" .*signature invalid","i");
                    await reject(key,"full",p=>p.blocks[b.number-2]=unbase64(files[b[key]]),expected);
                    if (key!=="badProof") {
                        await reject(key+" without claims","transition",p=>p.blocks[b.number-2]=unbase64(files[b[key]]),expected);
                    } else {
                        // This fixture is a validly signed alternative block 3.
                        // Skipping its claim proof must reach block 4, where
                        // the original history still references the old ID.
                        await reject("skip claim but enforce successor link","transition",
                            p=>p.blocks[b.number-2]=unbase64(files[b[key]]),/^block 4 .*does not follow/);
                    }
                    await reject(key+" after delta","hybrid",p=>p.blocks[0]=unbase64(files[b[key]]),expected,b.number-1);
                }
            }
            const wrong = id=>id.slice(0,-1)+(id.endsWith("0")?"1":"0");
            await reject("different chain","full",p=>p.chain=wrong(p.chain),/chain ID/);
            await reject("untrusted tip","delta",p=>p.tip=wrong(p.tip),/trusted head/);
            await reject("untrusted full tip","full",p=>p.tip=wrong(p.tip),/trusted head/);
            await reject("broken header link","delta",p=>p.headers.splice(1,1),/header chain/);
            await reject("truncated path","delta",p=>p.headers.pop(),/Unanchored/);
            await reject("altered delta","delta",p=>p.deltas[1][97]^=1,/not the bytes/);
            await reject("repeated delta","hybrid",p=>p.deltas[1]=p.deltas[0],/not the bytes/);
            await reject("missing last delta","delta",p=>p.deltas.pop(),/Incomplete delta/);
            await reject("missing tip","hybrid",p=>p.blocks.pop(),/Incomplete replay/);
            await reject("out of order","full",p=>p.blocks.splice(1,1),/height/);
            await reject("trailing bytes","full",p=>p.blocks[0]=new Uint8Array([...p.blocks[0],0]),/^block 2/);
            await reject("bad claim mode","full",p=>p.transition="false",/Invalid claim validation/);
            await reject("skip claims during delta","delta",p=>p.transition=true,/Invalid claim validation/);
            await reject("bad mode type","hybrid",p=>p.deltaOnly="false",/Invalid delta-only/);
            if (rejections.length < 18) throw Error("Missing negative control");
            return {online:navigator.onLine,imports,wasmBytes:validator.length,runs,rejections};
        });
        run.timings=await page.evaluate(async()=>{
            const results={full:[],delta:[],hybrid:[]};
            for (let i=0;i<5;i++) {
                const modes=["full","delta","hybrid"];
                for (let j=0;j<modes.length;j++) {
                    const mode=modes[(j+i)%modes.length];
                    const data=await replay(samplePlan("proofs",mode));
                    compare(data,bundle.samples.proofs.reference,mode);
                    results[mode].push(data.elapsedMs);
                }
            }
            return results;
        });
        const path=process.argv[4];
        if (path) {
            const expected=JSON.parse(await readFile(resolve(path,"index.json"),"utf8"));
            assert(expected.blocks.some(b=>b.deltaId && b.deltaId!==b.deltaHash));
            const names=expected.blocks.flatMap(b=>[b.block,b.header,b.delta]).filter(Boolean);
            await page.selectOption("#source","custom");
            await page.setInputFiles("#files",names.map(n=>resolve(path,n)));
            await page.fill("#chain",expected.chainId);
            await page.fill("#tip",expected.blocks.at(-1).id);
            run.imported=[];
            for (const mode of ["full","transition","delta","hybrid"]) {
                await page.check('input[value="'+mode+'"]');
                await page.click("#run");
                assert.equal(await waitUI(),"Anchor checked");
                const actual=await page.evaluate(async ({mode,expected})=>{
                    const r=await replay(fromLocalFiles(mode));
                    compare(r,expected,mode);
                    return r;
                },{mode,expected});
                assert.equal(await page.locator("#height").innerText(),String(actual.head.height));
                run.imported.push({mode,...actual});
            }
            run.damagedChunk = await page.evaluate(async()=>{
                const p=fromLocalFiles("delta");
                const bytes=new Uint8Array(await p.deltas[1].arrayBuffer());
                if (bytes.length<=(1<<20)) throw Error("Expected a second chunk");
                bytes[(1<<20)+1]^=1;
                p.deltas[1]=bytes;
                try { await replay(p); } catch (e) {
                    if (/delta 3 .*not the bytes/.test(e.message)) return e.message;
                    throw e;
                }
                throw Error("Altered second chunk accepted");
            });
            await page.setViewportSize({width:390,height:844});
            assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
            await page.reload();
            assert.equal(await waitUI(),"Native match");
        }
        assert.deepEqual(errors,[]);
        assert.deepEqual(network,[]);
        console.log(engine.name(),browser.version(),run.runs.length,"runs",run.rejections.length,"rejections",network.length,"network requests");
        report.browsers.push({engine:engine.name(),version:browser.version(),network,...run});
    } finally {await browser.close();}
}
const results=engine=>[...engine.runs,...engine.imported||[]].map(({rows})=>rows);
assert.deepEqual(results(report.browsers[0]),results(report.browsers[1]));
await writeFile(process.argv[3],JSON.stringify(report,null,2)+"\n");
