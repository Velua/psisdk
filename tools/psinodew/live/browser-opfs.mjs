// node live/browser-opfs.mjs BUILD/psinodew.html [chromium|webkit]
// A real packaged live page, its unmodified worker and the signed proofs
// corpus. The loopback fixture controls the tip and availability only.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {once} from "node:events";
import {mkdtemp,readFile,rm,writeFile} from "node:fs/promises";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {signedHeader} from "./corpus-header.mjs";

const [html,engine="chromium"]=process.argv.slice(2);
const browser=(await import(process.env.PW||"playwright-core"))[engine];
const app=fileURLToPath(new URL("../",import.meta.url));
const read=name=>readFile(join(app,"corpus","proofs",name));
const {chainId,blocks}=JSON.parse(await read("index.json"));
const policy="51581206ec6382ecca39c54512d9623b19e072b125d975ca095089fffb7aea43";
const pin={chainId,policy};
const temp=await mkdtemp(join(tmpdir(),"psinodew-opfs-"));
let hint=9, offline=false, context;
const records=[],requests=[];
const stream={headers:[],delta:[],blocks:[]};
for (const {number,block,header,delta} of blocks) {
    const signed=await read(block);
    stream.headers[number]=signedHeader(signed,await read(header));
    if (delta) stream.delta[number]=await read(delta);
    stream.blocks[number]=signed;
}

const server=createServer(async (req,res)=>{
    const send=(data,type="application/octet-stream")=>res.writeHead(200,{
        "Content-Type":type,"Content-Length":data.length,"Cache-Control":"no-store"
    }).end(data);
    if (req.url==="/") return send(await readFile(join(temp,"site","index.html")),"text/html");
    if (offline) return res.writeHead(503).end();
    if (req.url==="/sync/status") return send(Buffer.from(JSON.stringify({height:hint})),"application/json");
    const parts=/^\/sync\/(headers|blocks|delta)\/(\d+)\/(\d+)$/.exec(req.url);
    if (!parts) return res.writeHead(404).end();
    const [,kind,first,count]=parts;
    requests.push(req.url);
    const frames=[];
    for (let n=+first;n<+first+Number(count);n++) {
        const data=stream[kind][n];
        if (!data || n>hint) return res.writeHead(410).end();
        const length=Buffer.alloc(4);
        length.writeUInt32LE(data.length);
        frames.push(length,data);
    }
    send(Buffer.concat(frames));
});
try {
    await writeFile(join(temp,"pin.json"),JSON.stringify(pin));
    execFileSync("python3",["-B",join(app,"pwa","package.py"),html,join(temp,"site"),
        "--network",join(temp,"pin.json")]);
    server.listen(0,"127.0.0.1");
    await once(server,"listening");
    const origin="http://127.0.0.1:"+server.address().port+"/";
    context=await browser.launchPersistentContext(join(temp,"profile"),{
        headless:true,serviceWorkers:"block",viewport:{width:375,height:812}
    });
    const page=await context.newPage();
    const errors=[];
    page.on("pageerror",e=>errors.push(e.message));
    await page.addInitScript(()=>{
        addEventListener("live-progress",({detail})=>{
            if (["error","synced","offline","waiting"].includes(detail.state)) window.outcome??=detail;
        });
    });
    async function verify(backend,height,restored,mode="delta") {
        const result=await (await page.waitForFunction(()=>window.outcome)).jsonValue();
        assert.equal(result.state,offline?"offline":restored===height?"waiting":"synced",result.message);
        assert.equal(result.backend,backend);
        assert.equal(result.mode,mode);
        assert.equal(result.height,height);
        assert.equal(result.restored,restored);
        if (backend==="opfs") {
            const {pager}=result;
            assert(result.durable && result.generation>0 && result.databaseBytes>0 && result.manifestBytes>0);
            assert(result.stored>0 && pager.peakResidentBytes>0 && pager.peakResidentBytes<=pager.cacheBytes);
            assert.equal(pager.evictions,0);
            if (height===restored && !result.migrated) {
                assert.equal(pager.writes,0);
                assert.equal(pager.flushes,0);
                assert(pager.reads>0);
            } else assert(pager.writes>0 && pager.flushes>0);
        }
        for (const key of ["id","serviceRoot","nativeRoot"]) assert.equal(result[key],blocks[height-2][key]);
        records.push({backend,height,restored,mode,state:result.state,id:result.id,pager:result.pager,
            generation:result.generation,migrated:result.migrated,databaseBytes:result.databaseBytes,memoryBytes:result.memoryBytes});
        assert((await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)),"Layout overflows");
        return result;
    }
    async function apply(backend,pageKiB=64,cacheMiB=32) {
        await page.evaluate(({backend,pageKiB,cacheMiB})=>{
            window.outcome=null;
            const select=(id,value)=>{
                const field=document.getElementById(id);
                field.value=String(value);
                field.dispatchEvent(new Event("change"));
            };
            select("live-backend",backend);
            select("live-page",pageKiB);
            select("live-cache",cacheMiB);
            document.getElementById("live-apply").click();
        },{backend,pageKiB,cacheMiB});
    }

    // Run a disposable worker against the same durable history. Only the
    // OPFS API is perturbed. No app asset or committed record is edited.
    async function withoutOPFS(backend) {
        return page.evaluate(backend=>new Promise((resolve,reject)=>{
            const timer=setTimeout(()=>reject(Error("Storage probe timed out")),10000);
            const absent='Object.defineProperty(navigator,"storage",{value:{}});\n';
            const client=createReplayer(validator,absent+bundle.worker);
            const op=client.follow(network,{backend,progress:async d=>{
                if (!["checking","restored"].includes(d.state)) {
                    await op.stop();
                    clearTimeout(timer);
                    resolve(d);
                }
            }});
        }),backend);
    }

    await page.addInitScript(key=>{
        if (!localStorage.getItem(key)) localStorage.setItem(key,JSON.stringify({backend:"indexeddb"}));
    },"psinodew.mode."+chainId+"."+policy+".storage");
    await page.goto(origin);
    // Simulate a verified IndexedDB checkpoint from a previous version.
    await verify("indexeddb",7,null);
    await page.locator("#live-toggle").click();
    const required=await withoutOPFS("opfs");
    assert.equal(required.state,"error");
    assert.match(required.message,/Cannot open OPFS/);
    hint=10; offline=true;
    const fallback=await withoutOPFS("auto");
    assert.equal(fallback.state,"offline",fallback.message);
    assert(fallback.fallback && fallback.backend==="indexeddb" && fallback.restored===7);
    await apply("indexeddb");
    await verify("indexeddb",7,7);
    await apply("opfs",16,8);
    const small=await verify("opfs",7,7);
    assert(small.migrated);
    assert.match(await page.locator("#live-storage").innerText(),/OPFS database.*Imported IndexedDB/);
    assert.equal(small.pager.pageBytes,16<<10);
    assert.equal(small.pager.cacheBytes,8<<20);

    // New cache budget applies immediately. The saved geometry wins.
    await apply("opfs",64,32);
    const same=await verify("opfs",7,7);
    assert.equal(same.pager.pageBytes,16<<10);
    assert.equal(same.pager.cacheBytes,32<<20);
    assert.equal(same.generation,small.generation);

    // A temporary worker cannot overwrite the saved head. On reload the
    // durable session must extend via one delta and reopen the new head.
    offline=false;
    await apply("memory");
    await verify("memory",8,null);
    const prior=requests.length;
    await page.reload();
    const extended=await verify("opfs",8,7);
    assert.equal(extended.pager.pageBytes,16<<10);
    assert.deepEqual(requests.slice(prior).filter(p=>p.includes("/delta/")),["/sync/delta/8/1"]);
    hint=10; offline=true;
    await page.reload();
    await verify("opfs",8,8);

    offline=false;
    for (const mode of ["transition","full"]) {
        await page.evaluate(()=>{ window.outcome=null; });
        await page.locator("#live-mode").selectOption(mode);
        await verify("opfs",9,null,mode);
        await page.reload();
        await verify("opfs",9,9,mode);
    }
    assert.deepEqual(errors,[]);
    console.log(JSON.stringify({engine,version:context.browser().version(),records,
        failures:[required.message],fallback:fallback.backend,requests},null,2));
} finally {
    await context?.close();
    server.close();
    await rm(temp,{recursive:true,force:true});
}
