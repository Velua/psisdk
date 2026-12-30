// Test a real installed app offline or against a continuously producing local node.
import {spawn, execFile} from "node:child_process";
import {once} from "node:events";
import {promisify} from "node:util";
import {readFile, writeFile, rename} from "node:fs/promises";
import {resolve,join} from "node:path";
import {tmpdir} from "node:os";
import {fileURLToPath} from "node:url";
import {createHash} from "node:crypto";
import assert from "node:assert/strict";
import {sampleReplayRSS} from "./rss.mjs";

if (process.platform === "darwin") {
    const root = process.cwd();
    assert(/^\/private\/tmp\/psinodew-check-[a-zA-Z0-9]+$/.test(root),"Use verify.mjs");
    for (const item of [import.meta.filename,process.env.PW,process.env.CHROME,tmpdir(),process.env.HOME,process.env.CFFIXED_USER_HOME]) {
        assert(resolve(item).startsWith(root+"/"),"Test files must use the private staging directory");
    }
}
const {chromium} = await import(process.env.PW);
const [bundle, output, option, input] = process.argv.slice(2);
assert(bundle && output && [undefined,"--launch-only","--real","--live"].includes(option),
    "node verify.mjs <packaged-directory> <report.json> [--launch-only | --real <native-directory> | --live http://127.0.0.1:PORT/]");
const site = resolve(bundle);
const real = option==="--real" ? JSON.parse(await readFile(join(input,"index.json"),"utf8")) : undefined;
const hash = async name=>createHash("sha256").update(await readFile(join(site,name))).digest("hex");
const result = {htmlSha256:await hash("index.html"), workerSha256:await hash("sw.js"), unexpectedRequests:[]};
const dir = join(process.cwd(),"home");
const profile = join(dir,"chrome");
const live=option==="--live";
const guard=live ? await (await import("./local-network.mjs")).localNetwork(input) : null;
const server = live ? null : spawn(process.env.PYTHON || "python3",[
    fileURLToPath(new URL("./serve.py",import.meta.url)),site,"--port","0"
],{stdio:["ignore","pipe","inherit"]});
let manifestId, browser, cdp, installed=false, stopped=false;
const exec = promisify(execFile);
const timeout = 330_000;
const stopAt = 4;
if (real) {
    assert(real.blocks.at(-1).number>stopAt+1,"Expected a native corpus extending past the crash and next header");
    result.nativeReference={chain:real.chainId,tip:real.blocks.at(-1).id,
        sha256:createHash("sha256").update(await readFile(join(input,"index.json"))).digest("hex")};
}

async function stopServer() {
    if (!server || stopped || server.exitCode !== null || server.signalCode !== null) return;
    const done = once(server,"exit");
    server.kill("SIGTERM");
    await done;
    stopped = true;
}

async function start(offline) {
    browser = await chromium.launchPersistentContext(profile, {
        channel:"chromium", headless:true, viewport:null, offline,
        ...(process.env.CHROME ? {executablePath:process.env.CHROME} : {}),
        env:{...process.env, HOME:dir,CFFIXED_USER_HOME:dir,XDG_CONFIG_HOME:dir,XDG_CACHE_HOME:dir},
        args:["--use-mock-keychain","--password-store=basic","--disable-background-networking",
            "--disable-sync","--no-default-browser-check","--disable-crash-reporter","--disable-component-update",
            "--hide-crash-restore-bubble",...(guard?.args||[])]
    });
    browser.setDefaultTimeout(timeout);
    // Register before PWA.launch so automatic recovery is observed too. The
    // reference index is supplied only after the UI has accepted the result.
    if (live) await browser.addInitScript(()=>{
        window.__observed=[];
        window.__liveRows=[];
        addEventListener("live-rows",({detail})=>{
            for (const {number,id,serviceRoot,nativeRoot} of detail.rows || []) {
                window.__liveRows.push({height:number,id,serviceRoot,nativeRoot});
            }
            if (window.__liveRows.length>4096) window.__liveRows.splice(0,window.__liveRows.length-4096);
        });
        addEventListener("live-progress",event=>{
            const {state,id,height,finalized,finalId,serviceRoot,nativeRoot,chain,mode,restored,
                policy,producer,witness,witnessId,consensus,producers,signers,required,
                nextProducers,nextSigners,nextRequired,nextConsensus,handoff,backend,durable,generation,databaseBytes,pager,prefetched}=event.detail;
            window.__observed.push({state,id,height,finalized,finalId,serviceRoot,nativeRoot,chain,
                mode,restored,policy,producer,witness,witnessId,consensus,producers,signers,required,
                nextProducers,nextSigners,nextRequired,nextConsensus,handoff,backend,durable,generation,databaseBytes,pager,prefetched});
            if (window.__observed.length>80) window.__observed.shift();
        });
    });
    else if (offline) await browser.addInitScript(()=>{
        window.addEventListener("replay-complete",event=>{window.__checkedReplay=event.detail;});
    });
    browser.on("request",request=>{
        const url = new URL(request.url());
        if (!["data:","blob:","about:"].includes(url.protocol) && url.origin !== new URL(manifestId).origin) {
            result.unexpectedRequests.push(url.origin);
        }
    });
    cdp=await browser.browser().newBrowserCDPSession();
    result.version=(await cdp.send("Browser.getVersion")).product;
}

async function close() {
    await browser?.close();
    browser=undefined;
}

async function install() {
    const page = browser.pages()[0] || await browser.newPage();
    await page.goto(manifestId);
    await page.waitForSelector("#offline-ready[data-state=ready]",{timeout:30000});
    if (live) {
        assert.equal(guard.delivered.get("/"),result.htmlSha256);
        assert.equal(guard.delivered.get("/sw.js"),result.workerSha256);
    }
    const session = await browser.newCDPSession(page);
    result.installability = (await session.send("Page.getInstallabilityErrors")).installabilityErrors;
    assert.deepEqual(result.installability,[]);
    await session.send("PWA.install",{manifestId});
    installed=true;
    await cdp.send("PWA.changeAppUserSettings",{manifestId,displayMode:"standalone"});
    await cdp.send("PWA.getOsAppState",{manifestId});
    result.chromeInstalled=true;
    await close();
}

async function openInstalled(offline=true) {
    assert(live || stopped);
    await start(offline);
    await cdp.send("PWA.getOsAppState",{manifestId});
    const pending = browser.waitForEvent("page");
    const {targetId} = await cdp.send("PWA.launch",{manifestId});
    const page = await pending;
    const session = await browser.newCDPSession(page);
    const pageId = (await session.send("Target.getTargetInfo")).targetInfo.targetId;
    const win = async id => (await cdp.send("Browser.getWindowForTarget",{targetId:id})).windowId;
    // Chrome can return a tab target while Playwright attaches to its nested page.
    assert.equal(await win(pageId), await win(targetId));
    await page.waitForSelector("#offline-ready[data-state=ready]",{timeout:30000});
    const launch = await page.evaluate(()=>({
        standalone:matchMedia("(display-mode: standalone)").matches,
        online:navigator.onLine,
        serviceWorker:navigator.serviceWorker.controller !== null,
    }));
    assert.deepEqual(launch,{standalone:true,online:!offline,serviceWorker:true});
    return {page,launch};
}

async function choose(page,mode,durable=false) {
    await page.waitForSelector("#config:enabled");
    await page.selectOption("#source",real?"custom":"proofs");
    if (real) {
        await page.fill("#chain",real.chainId);
        await page.fill("#tip",real.blocks.at(-1).id);
        const files = real.blocks.flatMap(block=>[block.header,block.delta,block.block]).filter(Boolean);
        await page.setInputFiles("#files",files.map(name=>{
            assert(/^\d{8,10}\.(header|delta|pssz)$/.test(name));
            return join(input,name);
        }));
    }
    if (await page.locator("#storage").count()) {
        await page.selectOption("#storage",durable?"durable":"memory");
    } else assert(!durable,"Missing durable option");
    await page.locator('input[name=mode][value="'+mode+'"]').check();
}

async function run(page) {
    await page.click("#run");
    await page.waitForFunction(()=>!document.getElementById("config").disabled &&
        ["Rejected","Native match","Anchor checked"].includes(document.getElementById("status").innerText));
    const state = await page.evaluate(()=>({
        status:document.getElementById("status").innerText,
        height:Number(document.getElementById("height").innerText),
        message:document.getElementById("message").innerText,
    }));
    assert.equal(state.status,real?"Anchor checked":"Native match",state.message);
    return state;
}

async function checkNative(page,mode,after) {
    const match = await page.evaluate(({mode,reference})=>{
        const data=window.__checkedReplay;
        if (!data) throw Error("Missing replay-complete event");
        const expected=reference || bundle.samples.proofs.reference;
        compare(data,expected,mode);
        const row=data.rows.at(-1) || data.lastRow;
        return {
            matched:data.rows.length, restored:data.restored, journalReplayed:data.replayed,
            transactions:data.rows.reduce((n,row)=>n+(row.traces?.length||0),0),
            height:data.head.height, id:data.head.id, anchor:data.head.anchor,
            serviceRoot:row.serviceRoot, nativeRoot:row.nativeRoot, rowHash:row.rowHash,
            rowCount:row.rowCount, inputBytes:data.bytes, importedBytes:data.importedBytes,
            elapsedMs:data.elapsedMs, wasmBytes:data.memory, queuedBytes:data.saved?.pendingBytes,
        };
    }, {mode,reference:real});
    assert.equal(match.restored,after);
    assert.equal(match.matched,match.height-(after||1));
    if (after) {
        assert.equal(match.transactions,0);
        assert.equal(match.importedBytes,0);
        assert.equal(match.queuedBytes,0);
    }
    return match;
}

async function recoveredState(page,from) {
    await page.waitForFunction(()=>{
        const done=!document.getElementById("config").disabled;
        return done && ["Native match","Rejected","Anchor checked"].includes(document.getElementById("status").innerText);
    });
    const state=await page.evaluate(()=>({
        status:document.getElementById("status").innerText,
        recovery:document.getElementById("recovery").innerText,
        height:Number(document.getElementById("height").innerText),
        storage:document.getElementById("storage").value,
        mode:document.querySelector('input[name=mode]:checked').value,
        transactions:Number(document.getElementById("txs").innerText),
        files:document.getElementById("files").files.length,
        source:document.getElementById("source").value,
        message:document.getElementById("message").innerText,
    }));
    console.error("Recovered state",state);
    assert.equal(state.storage,"durable");
    assert.equal(state.mode,"delta");
    assert.equal(state.transactions,0);
    assert.equal(state.files,0);
    assert.equal(state.source,real?"custom":"proofs");
    assert.equal(state.status,real?"Anchor checked":"Native match",state.message);
    assert.equal(state.height,result.full.height-1);
    assert.equal(state.recovery.split(" · ")[0],"Resumed at block "+from);
    state.native=await checkNative(page,"delta",from);
    assert.equal(state.native.height,state.height);
    return state;
}

async function interrupt(page,height) {
    const {processInfo} = await cdp.send("SystemInfo.getProcessInfo");
    const pid = processInfo.find(x=>x.type==="browser")?.id;
    assert(Number.isSafeInteger(pid) && pid>1);
    const {stdout} = await exec("ps",["-ww","-p",String(pid),"-o","command="]);
    assert(stdout.includes("--user-data-dir="+profile), "Only this disposable browser may be stopped");
    const reached = page.waitForEvent("dialog");
    console.error("Awaiting durable commit",height);
    await page.evaluate(stop=>{
        const commits=[];
        addEventListener("durable-head", event=>{
            const {height,id,successor}=event.detail;
            commits.push({height,id,successor});
            if (height===stop) alert(JSON.stringify({checkpoint:stop,commits}));
        });
    },height);
    const click = page.click("#run").catch(e=>e.message);
    const dialog = await reached;
    const snapshot=JSON.parse(dialog.message());
    assert.equal(snapshot.checkpoint,height);
    assert.equal(snapshot.commits.length,height-1);
    if (real) assert.deepEqual(snapshot.commits,real.blocks.slice(0,height-1).map(({number,id},i)=>({
        height:number,id,successor:real.blocks[i+1].id
    })));
    result.committedHeads=snapshot.commits;
    const gone = once(browser.browser(),"disconnected");
    console.error("Stopping the disposable installed browser at committed height",height);
    process.kill(pid,"SIGKILL");
    await gone;
    await click;
    browser=undefined;
    result.killedAtCommittedHeight=height;
}

async function offlineTests() {
    const first = await Promise.race([
        once(server.stdout,"data"),
        once(server,"exit").then(()=>{if (!manifestId) throw Error("Loopback server failed to start");})
    ]);
    manifestId=first[0].toString().trim();
    assert(/^http:\/\/127\.0\.0\.1:\d+\/$/.test(manifestId));
    await start(false);
    await install();
    await stopServer();
    console.error("Origin stopped. Launching the installed app offline");
    await assert.rejects(fetch(manifestId));
    result.originStopped=true;
    const firstLaunch=await openInstalled();
    result.coldLaunch=firstLaunch.launch;
    const page=firstLaunch.page;
    page.on("pageerror",error=>console.error("Installed page error",error.message));
    await choose(page,"full");
    result.rss=await sampleReplayRSS(cdp,page,async()=>{result.full=await run(page);});
    result.full.native=await checkNative(page,"full",null);
    assert.equal(result.full.height,result.full.native.height);
    if (option!=="--launch-only") {
        await choose(page,"delta",true);
        await interrupt(page,stopAt);
        // Move only verify.mjs's private staged copy. No selected source
        // files are accessible via their original path on either restart.
        if (real) {
            assert.equal(resolve(input),join(process.cwd(),"input"));
            assert(/^psinodew-check-[a-zA-Z0-9]+$/.test(process.cwd().split("/").at(-1)));
            await rename(input, "withdrawn");
            result.stagedInputWithdrawn=true;
        }
        const resumed=await openInstalled();
        console.error("Checking automatic recovery after Chrome restart");
        result.relaunch=resumed.launch;
        result.recovered=await recoveredState(resumed.page,stopAt);
        await close();
        console.error("Checking clean reopen from the completed checkpoint");
        const clean=await openInstalled();
        result.cleanLaunch=clean.launch;
        result.clean=await recoveredState(clean.page,result.recovered.height);
        assert.equal(result.clean.native.matched,0);
        assert.equal(result.clean.native.inputBytes,0);
        assert.equal(result.clean.native.rowHash,result.recovered.native.rowHash);
    }
}

try {
    if (live) {
        manifestId=input;
        const {checkLive}=await import("./live-check.mjs");
        await start(false);
        await install();
        await checkLive({
            openInstalled,close,guard,result,origin:manifestId,
            setOffline:value=>browser.setOffline(value),
        });
    } else await offlineTests();
    assert.deepEqual(result.unexpectedRequests,[]);
    await cdp.send("PWA.uninstall",{manifestId});
    installed=false;
    result.removed=true;
    await writeFile(output,JSON.stringify(result,null,2)+"\n");
    console.log(JSON.stringify(result));
} finally {
    try {
        await stopServer();
        if (installed && !browser) await start(true);
        if (installed) await cdp?.send("PWA.uninstall",{manifestId}).catch(e=>console.error(e.message));
        await close();
    } finally {
        await guard?.close();
    }
}
