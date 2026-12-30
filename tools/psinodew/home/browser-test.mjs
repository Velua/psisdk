// End-to-end regression. A disposable file server is stopped before any write.
// Playwright only drives visible controls and records replies, never intercepts them.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
const browser=process.env.PSINODEW_BROWSER || "chromium";
if(!["chromium","webkit"].includes(browser)) throw Error("Choose chromium or webkit");
const engine=(await import(process.env.PW || "playwright-core"))[browser];
if(process.argv.length!==4) throw Error("Expected static export and output directories");
const folder=resolve(process.argv[2]), dest=resolve(process.argv[3]);
const profile=await mkdtemp(join(tmpdir(),"psinodew-browser-"));
await mkdir(dest,{recursive:true});
const server=spawn("python3",["-B",fileURLToPath(new URL("test-static.py",import.meta.url)),
    "--root",folder,"--port","0"],{stdio:["ignore","pipe","inherit"]});
const observations={browser,base:null,runs:[],writes:[],errors:[],subscriptions:[],sockets:0,outsideRequests:0};
let context,page,stats,host;
const installedScripts=new Set();
const wallet=()=>page.frameLocator('iframe[data-app="tokens"]');
const actor=name=>page.getByText("@"+name,{exact:true}).first();
const button=(parent,name)=>parent.getByRole("button",{name,exact:true}).first();
async function snap(name) {
    await page.screenshot({path:join(dest,name+".png")});
}
function attach(p) {
    p.on("websocket",()=>observations.sockets++);
    p.on("pageerror",e=>observations.errors.push(e.message.slice(0,160)));
    p.on("response",async r=>{
        const url=new URL(r.url());
        if(url.protocol!=="http:")return;
        if (r.fromServiceWorker() && r.status()===200 && r.request().resourceType()==="script")
            installedScripts.add(r.url());
        if (!r.fromServiceWorker()) {
            // WebKit reports reused ES modules as non-worker responses. Accept
            // only known local static scripts after the server process exits.
            if (stats.offline && browser==="webkit" && r.status()===200 &&
                r.request().method()==="GET" && r.request().resourceType()==="script" &&
                url.pathname.startsWith("/assets/") && installedScripts.has(r.url()) && server.killed)
                stats.reusedScripts.push(url.pathname);
            else stats.nonWorker++;
        }
        if(url.pathname.startsWith("/sync/cid/"))stats.leaves++;
        if(url.pathname==="/pql" && r.status()===200 && r.fromServiceWorker())stats.localPql++;
        if(url.pathname==="/sandbox/events" && r.status()===200 && r.fromServiceWorker()) {
            const {height,blockId,eventServices,events}=await r.json();
            observations.subscriptions.push({height,blockId,eventServices,events:events.length});
        }
        if(url.pathname==="/sandbox/submit") {
            assert.equal(r.status(),200);
            assert(r.fromServiceWorker());
            const {height,blockId}=await r.json();
            observations.writes.push({height,blockId});
        }
        if(r.status()>=400 && !(url.hostname.startsWith("branding.")&&url.pathname==="/pql-schema"&&r.status()===404))
            observations.errors.push(url.hostname+url.pathname+" "+r.status());
    });
}
async function launch(offline,path) {
    if(context) await context.close();
    stats={offline,nonWorker:0,leaves:0,localPql:0,reusedScripts:[]};
    observations.runs.push(stats);
    context=await engine.launchPersistentContext(profile,{
        offline,headless:true,args:browser==="chromium"?["--no-proxy-server","--use-mock-keychain"]:[],
        viewport:{width:1240,height:830}
    });
    context.setDefaultTimeout(18000);
    const root=new URL(host);
    const suffix=root.host.slice(root.host.indexOf("."));
    context.on("request",req=>{
        const u=new URL(req.url());
        if (["http:","https:"].includes(u.protocol) &&
            (u.protocol!==root.protocol || !u.host.endsWith(suffix))) observations.outsideRequests++;
    });
    page=context.pages()[0];
    attach(page);
    context.on("page",attach);
    const r=await page.goto(host+path,{waitUntil:"domcontentloaded"});
    assert.equal(r.status(),200);
    if(offline) assert(r.fromServiceWorker());
    assert.equal(r.headers()["permissions-policy"],"publickey-credentials-get=(), publickey-credentials-create=()");
    if(browser==="chromium") {
        const policy=await page.evaluate(()=>["publickey-credentials-get","publickey-credentials-create"].map(
            key=>document.featurePolicy.allowsFeature(key)));
        assert.deepEqual(policy,[false,false]);
    }
}
async function verify(name,balance) {
    await actor(name).waitFor();
    await wallet().getByText(balance,{exact:true}).first().waitFor();
    await wallet().getByRole("link",{name:"Send",exact:true}).first().waitFor();
    stats.lastBalance={name,balance};
    console.log("Wallet",name,balance);
}
async function send(name,amount) {
    assert.equal(await page.evaluate(()=>navigator.onLine),false);
    const app=wallet();
    await app.getByRole("link",{name:"Send",exact:true}).first().click();
    await app.locator("#send-to").fill(name);
    await app.locator("#send-amount").fill(amount);
    const accepted=page.waitForResponse(r=>new URL(r.url()).pathname==="/sandbox/submit");
    await button(app,"Send").click();
    assert.equal((await accepted).status(),200);
    await app.getByText("Sent to "+name,{exact:true}).first().waitFor();
}
async function change(from,to) {
    // WebKit can partition the popup from the installed frame's worker.
    // Exercise the launcher's independent account selection there.
    if (browser==="webkit") {
        await page.goto(host+"_node/install",{waitUntil:"domcontentloaded"});
        await page.locator("#user").waitFor();
        assert.equal(await page.locator("#user").inputValue(),from);
        await page.locator("#user").selectOption(to);
        await button(page,"Open Home").click();
        await page.locator('button[data-key="tokens"]').first().click();
        return;
    }
    await actor(from).click();
    const popup=page.waitForEvent("popup");
    await actor(to).click();
    const chooser=await popup;
    await chooser.waitForURL(url=>url.hostname.startsWith("supervisor.") && url.pathname==="/switch.html");
    await button(chooser,"Switch to @"+to).click();
    await actor(to).waitFor();
}
async function catalog(ledger) {
    const app=page.frameLocator('iframe[data-app="appstore"]');
    const title=app.getByText("Wallet",{exact:true}).first();
    await title.waitFor();
    await actor("alicebob").waitFor();
    const logo=app.locator('img[src^="/listing/tokens/icon"]').first();
    await logo.evaluate(img=>img.decode());
    assert(await logo.evaluate(img=>img.naturalWidth>0));
    await snap("05-appstore");
    await title.click();
    await app.getByText("@tokens",{exact:true}).first().waitFor();
    await app.getByText("What you can do",{exact:true}).first().waitFor();
    await page.waitForURL(url=>url.pathname==="/@appstore/app/tokens");
    await snap("06-listing");
    observations.listing=await logo.evaluate(async img=>{
        const banner=new URL(img.src);
        banner.pathname="/listing/tokens/banner";
        const r=await fetch(banner);
        const data=await r.arrayBuffer();
        return {status:r.status,bytes:data.byteLength,type:r.headers.get("content-type"),
            origin:r.headers.get("X-Psinodew"),height:Number(r.headers.get("Psibase-Block"))};
    });
    assert.equal(observations.listing.status,200);
    assert.equal(observations.listing.origin,"local");
    assert(observations.listing.bytes>0);
    assert.match(observations.listing.type,/^image\//);
    assert.equal(observations.listing.height,ledger.at(-1).number);
    assert.deepEqual(await saved(),ledger);
    console.log("Offline App Store listing at",observations.listing.height);
}
async function saved() {
    return page.evaluate(async()=>{
        const db=(await indexedDB.databases()).find(d=>d.name.startsWith("psinodew-test-v1-"));
        return new Promise((ok,reject)=>{
            const h=indexedDB.open(db.name);
            h.onsuccess=()=>{
                const req=h.result.transaction("blocks").objectStore("blocks").getAll();
                req.onsuccess=()=>{h.result.close();ok(req.result.map(({number,id})=>({number,id})));};
                req.onerror=()=>reject(req.error);
            };
        });
    });
}
try {
    host=(await Promise.race([once(server.stdout,"data").then(([bytes])=>bytes.toString().trim()),
        once(server,"exit").then(()=>{if(!host)throw Error("Static server stopped early");})]));
    await launch(false,"");
    await button(page,"Open Home").waitFor();
    observations.base=await page.locator("#checkpoint").innerText();
    await snap("01-ready");
    await button(page,"Open Home").click();
    await page.locator('button[data-key="tokens"]').first().click();
    await verify("alicebob","100.0000");
    const stopped=once(server,"exit");
    server.kill();
    await stopped;
    observations.serverStoppedBeforeFirstWrite=true;
    await context.setOffline(true);
    await send("carolbob","4.125");
    await verify("alicebob","95.8750");
    await snap("02-sent");
    await change("alicebob","carolbob");
    await verify("carolbob","4.1250");
    await snap("03-received");
    const first=await saved();
    assert.equal(first.length,2);
    await launch(true,"@tokens/");
    await verify("carolbob","4.1250");
    assert.deepEqual(await saved(),first);
    await send("alicebob","0.125");
    await verify("carolbob","4.0000");
    const second=await saved();
    assert.equal(second.length,3);
    assert.deepEqual(second.slice(0,2),first);
    await launch(true,"");
    await page.locator('button[data-key="tokens"]').first().click();
    await verify("carolbob","4.0000");
    await change("carolbob","alicebob");
    await verify("alicebob","96.0000");
    await snap("04-reopened");
    assert.deepEqual(await saved(),second);
    await launch(true,"@appstore/");
    await catalog(second);
    assert.equal(observations.sockets,0);
    assert.equal(observations.outsideRequests,0);
    for(const {height,blockId} of observations.writes) {
        const received=observations.subscriptions.filter(row=>row.blockId===blockId);
        assert(received.length>0,"Missing event push at "+height);
        for(const row of received) {
            assert.equal(row.height,height);
            assert.equal(row.events,3);
            assert.deepEqual(row.eventServices.slice().sort(),["tokens","transact"]);
        }
    }
    assert.equal(observations.writes.length,2);
    assert.deepEqual(observations.writes.map(({blockId})=>blockId),second.slice(1).map(b=>b.id));
    for(const run of observations.runs) {
        assert(run.localPql>0);
        if(run.offline) assert.equal(run.nonWorker+run.leaves,0);
    }
    assert.deepEqual(observations.errors,[]);
    observations.passed=true;
} catch(e) {
    if(page) await snap("failure").catch(()=>{});
    throw e;
} finally {
    if(context) await context.close();
    if(!server.killed) server.kill();
    await rm(profile,{recursive:true,force:true});
    await writeFile(join(dest,"result.json"),JSON.stringify(observations,null,2)+"\n");
}
