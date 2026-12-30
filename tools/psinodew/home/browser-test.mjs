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
const observations={browser,base:null,runs:[],writes:[],errors:[],subscriptions:[],sockets:0,outsideRequests:0,settings:[],avatars:[]};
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
        if(url.pathname==="/avatar/carolbob" && url.hostname.startsWith("profiles.")) {
            const h=r.headers();
            observations.avatars.push({local:r.fromServiceWorker(),mime:h["content-type"],
                etag:h.etag,csp:h["content-security-policy"],nosniff:h["x-content-type-options"]});
        }
        if(url.pathname.startsWith("/sync/cid/"))stats.leaves++;
        if(url.pathname==="/pql" && r.status()===200 && r.fromServiceWorker())stats.localPql++;
        if(url.pathname==="/sandbox/events" && r.status()===200 && r.fromServiceWorker()) {
            const {height,blockId,eventServices,events}=await r.json();
            observations.subscriptions.push({height,blockId,eventServices,events:events.length});
        }
        if(url.pathname==="/sandbox/seal") {
            const {op,app}=r.request().postDataJSON();
            const {ok}=await r.json();
            observations.settings.push({op,app,ok});
        }
        if(url.pathname==="/sandbox/submit") {
            assert.equal(r.status(),200);
            assert(r.fromServiceWorker());
            const {height,blockId,answers}=await r.json();
            observations.writes.push({height,blockId,actions:answers.length});
        }
        if(r.status()>=400 && !(url.hostname.startsWith("branding.")&&url.pathname==="/pql-schema"&&r.status()===404))
            observations.errors.push(url.hostname+url.pathname+" "+r.status()+
                (r.status()===502 ? " "+(await r.text().catch(()=>"")).slice(0,180) : ""));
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
async function useAppStore() {
    const app=()=>page.frameLocator('iframe[data-app="appstore"]');
    const multi=()=>page.frameLocator('iframe[data-app="auth-multi"]');
    const detail="@appstore/app/auth-multi", create="@auth-multi/new.html";
    const review="Local test review";
    const onPage=async path=>{
        const reply=await page.goto(host+path,{waitUntil:"domcontentloaded"});
        assert(reply.fromServiceWorker());
        assert.equal(await page.evaluate(()=>navigator.onLine),false);
    };
    await app().getByTestId("back").click();
    await app().getByText("Shared accounts",{exact:true}).first().click();
    await app().getByTestId("add-app").click();
    await app().getByTestId("in-dock").waitFor();
    console.log("App Store added Shared accounts");
    await app().getByTestId("star-5").click();
    await app().getByTestId("review-box").fill(review);
    await app().getByTestId("review-post").click();
    await app().getByTestId("my-review").waitFor();
    await app().getByText(review,{exact:true}).first().waitFor();
    await snap("07-reviewed");
    await app().getByTestId("open-app").click();
    await multi().getByText("Which account?",{exact:true}).waitFor();
    // A new account has no active role yet. Use the app's creation page.
    await onPage(create);
    await multi().locator("#handle").fill("sharedlab");
    await multi().locator("#add-person").fill("carolbob");
    await multi().locator("#add").click();
    await multi().getByText("@carolbob",{exact:true}).first().waitFor();
    await multi().locator("#create").click();
    await multi().getByText("Shared account created",{exact:true}).waitFor();
    await multi().getByText("@sharedlab",{exact:true}).first().waitFor();
    await snap("08-created");
    console.log("Created sharedlab with invitation to carolbob");
    // Home keeps its own private grid. Choose a second app which the
    // starting grid does not include, approve it in Home, wait for Files.
    const showFuel=()=>page.frameLocator('iframe[data-app="fuel"]')
        .getByText("Get resources",{exact:true}).first().waitFor();
    await onPage("@appstore/app/fuel");
    await app().getByTestId("add-app").click();
    await app().getByTestId("open-app").click();
    await page.locator("#carried-add").waitFor();
    await snap("12-add-to-home");
    const write=page.waitForResponse(r=>new URL(r.url()).pathname==="/sandbox/submit");
    // Wait for the asynchronous Files event before terminating the process.
    // A transaction receipt by itself does not establish event delivery.
    const pushed=page.waitForResponse(async r=>new URL(r.url()).pathname==="/sandbox/events" &&
        r.ok() && (await r.json()).eventServices.includes("ipfs"));
    await page.locator("#carried-add").click();
    await showFuel();
    const settings=await (await write).json();
    assert.equal(settings.answers.length,2);
    assert.equal((await (await pushed).json()).blockId,settings.blockId);
    const committed=await saved();
    assert.equal(committed.at(-1).id,settings.blockId);
    console.log("Home saved the private app list through Files");
    // This test owns a disposable profile. Evict only its Home settings
    // copy so the next offline boot has to read and open the Files record.
    const prior=observations.settings.length;
    const evicted=await page.evaluate(()=>{
        const matches=Object.keys(localStorage).filter(name=>name.startsWith("home.settings.v1.alicebob@"));
        if(matches.length!==1)return false;
        const key=matches[0];
        const held=localStorage.getItem(key);
        if(!held?.includes('"fuel"'))return false;
        localStorage.removeItem(key);
        return true;
    });
    assert(evicted,"Expected a device copy of the changed grid");
    await launch(true,"");
    const tile=page.locator('button[data-key="fuel"]');
    await tile.waitFor({state:"attached"});
    await tile.first().click();
    await showFuel();
    await snap("13-resources");
    console.log("Opened installed Resources from Home after restart");
    await onPage(detail);
    await app().getByTestId("in-dock").waitFor();
    await app().getByText(review,{exact:true}).first().waitFor();
    await snap("09-installed");
    await onPage(create);
    await multi().getByText("@sharedlab",{exact:true}).first().waitFor();
    await multi().getByText("Invited",{exact:true}).first().waitFor();
    await snap("10-shared");
    await onPage("@tokens/");
    await verify("alicebob","96.0000");
    await change("alicebob","carolbob");
    await verify("carolbob","4.0000");
    await onPage("");
    await page.locator('button[data-key="tokens"]').first().waitFor();
    assert.equal(await page.locator('button[data-key="fuel"]').count(),0);
    await onPage(detail);
    await actor("carolbob").waitFor();
    await app().getByTestId("add-app").waitFor();
    await app().getByText(review,{exact:true}).first().waitFor();
    await snap("11-other-user");
    assert.deepEqual(await saved(),committed);
    console.log("After offline restart, Alice has the app and Carol sees Add app");
    observations.install={app:"auth-multi",account:"alicebob",review,created:"sharedlab",
        invited:"carolbob",persisted:true,accountSpecific:true};
    observations.grid={app:"fuel",reopened:true,accountSpecific:true,restoredFromFiles:true,block:settings.height};
    assert(observations.settings.some(r=>r.app==="home" && r.op==="ks/seal" && r.ok));
    assert(observations.settings.slice(prior).some(r=>r.app==="home" && r.op==="ks/open" && r.ok));
    // The chain must identify both the deployed Profile directory and its
    // entry document. No host route or preloaded copy for this app.
    const profile=()=>page.frameLocator('iframe[data-app="profiles"]');
    const entry=page.waitForResponse(r=>new URL(r.url()).hostname.startsWith("profiles.") &&
        r.request().resourceType()==="document" && !!r.headers()["x-psinodew-site"]);
    await onPage("@profiles/");
    const document=await entry;
    assert(document.fromServiceWorker());
    const site=document.headers()["x-psinodew-site"];
    assert.match(site,/^b[a-z2-7]+$/);
    assert.match(document.headers()["x-psinodew-cid"],/^b[a-z2-7]+$/);
    const name="Offline Carol",bio="Checking my profile on this device";
    await profile().locator("#display-name").fill(name);
    await profile().locator("#bio").fill(bio);
    const tx=page.waitForResponse(r=>new URL(r.url()).pathname==="/sandbox/submit");
    const delivery=page.waitForResponse(async r=>new URL(r.url()).pathname==="/sandbox/events" &&
        r.ok() && (await r.json()).eventServices.includes("profiles"));
    await button(profile(),"Save").click();
    const [receipt,update]=await Promise.all([tx,delivery]);
    const {blockId,height,answers}=await receipt.json();
    assert.equal(answers.length,2);
    assert.equal((await update.json()).blockId,blockId);
    const final=await saved();
    assert.equal(final.at(-1).id,blockId);
    assert.deepEqual(final.slice(0,-1),committed);
    await launch(true,"@profiles/");
    await actor("carolbob").waitFor();
    await profile().getByText(name,{exact:true}).first().waitFor();
    assert.equal(await profile().locator("#display-name").inputValue(),name);
    assert.equal(await profile().locator("#bio").inputValue(),bio);
    await snap("14-profile");
    // The application stores its mutable pictures in Files. Exercise that
    // separate path through the query service, including a cold offline read.
    async function changePicture(click) {
        const submit=page.waitForResponse(r=>new URL(r.url()).pathname==="/sandbox/submit");
        const event=page.waitForResponse(async r=>new URL(r.url()).pathname==="/sandbox/events" &&
            r.ok() && (await r.json()).eventServices.includes("profiles"));
        await click();
        const result=await (await submit).json();
        assert.equal((await (await event).json()).blockId,result.blockId);
        assert.equal(result.answers.length,1);
        return result.blockId;
    }
    async function picture(reopened=false) {
        const image=profile().locator("#face img");
        await image.waitFor();
        // The live update carries a block number. A fresh PQL snapshot
        // supplies only the canonical path, validated by the same Files ETag.
        assert.match(await image.getAttribute("src"),reopened
            ? /^\/avatar\/carolbob(?:\?v=\d+)?$/ : /^\/avatar\/carolbob\?v=\d+$/);
        assert.deepEqual(await image.evaluate(async img=>{
            await img.decode();
            return [img.naturalWidth,img.naturalHeight];
        }),[256,256]);
        const response=observations.avatars.at(-1);
        assert(response?.local);
        assert.equal(response.mime,"image/jpeg");
        assert.match(response.etag,/^"b[a-z2-7]+"$/);
        assert.match(response.csp,/^sandbox; default-src 'none'/);
        assert.equal(response.nosniff,"nosniff");
        return response.etag;
    }
    const upload=await changePicture(async()=>{
        const picker=page.waitForEvent("filechooser");
        await profile().locator("#choose-picture").click();
        await (await picker).setFiles(join(folder,"home/_node/icon-192.png"));
    });
    const etag=await picture();
    await snap("15-picture");
    const requests=observations.avatars.length;
    await launch(true,"@profiles/");
    await actor("carolbob").waitFor();
    assert.equal(await picture(true),etag);
    assert(observations.avatars.length>requests);
    const remove=await changePicture(()=>profile().locator("#remove-picture").click());
    await profile().locator("#letter").waitFor();
    await launch(true,"@profiles/");
    await actor("carolbob").waitFor();
    await profile().getByText(name,{exact:true}).first().waitFor();
    await profile().locator("#letter").waitFor();
    assert.equal(await profile().locator("#remove-picture").isVisible(),false);
    const ledger=await saved();
    assert.deepEqual(ledger.slice(0,-2),final);
    assert.deepEqual(ledger.slice(-2).map(block=>block.id),[upload,remove]);
    observations.profile={app:"profiles",account:"carolbob",height,site,reopened:true,upload,etag,remove};
    console.log("Profile saved, picture uploaded, restored and removed offline");
    return ledger;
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
    observations.origin=new URL(host).origin;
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
    const finalLedger=await useAppStore();
    assert.equal(observations.sockets,0);
    assert.equal(observations.outsideRequests,0);
    for(const {height,blockId} of observations.writes) {
        const received=observations.subscriptions.filter(row=>row.blockId===blockId);
        assert(received.length>0,"Missing event push at "+height);
        for(const row of received) {
            assert.equal(row.height,height);
            assert(row.events>0);
            assert(row.eventServices.includes("transact"));
            if(height<=second.at(-1).number) {
                assert.equal(row.events,3);
                assert.deepEqual(row.eventServices.slice().sort(),["tokens","transact"]);
            }
        }
    }
    assert.equal(observations.writes.length,10);
    assert.deepEqual(observations.writes.map(({blockId})=>blockId),finalLedger.slice(1).map(b=>b.id));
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
