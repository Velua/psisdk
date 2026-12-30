// Installed PWA lifecycle with a real signed loopback node and a second,
// out-of-browser read of the node's database and canonical block headers.
import {once} from "node:events";
import {setTimeout as pause} from "node:timers/promises";
import assert from "node:assert/strict";

let seq=0;
async function inspect(height=null) {
    const answer=once(process,"message",{signal:AbortSignal.timeout(20_000)});
    process.send({type:"inspect",seq:++seq,height});
    const [response]=await answer;
    assert.equal(response.seq,seq);
    assert(!response.error,response.error);
    return response.value;
}

async function head(origin,minimum=2) {
    const start=Date.now();
    do {
        const response=await fetch(origin+"sync/status",{redirect:"error",signal:AbortSignal.timeout(12_000)});
        assert.equal(response.status,200);
        const {height}=await response.json();
        assert(Number.isSafeInteger(height) && height>=2);
        if (height>=minimum) return height;
        await pause(250);
    } while (Date.now()-start<45_000);
    throw Error("Timed out waiting for native height "+minimum);
}

async function capture(page,state,minimum) {
    try {
        await page.waitForFunction(({state,minimum})=>{
            const progress=window.__observed?.at(-1);
            return progress?.state==="error" || (progress?.state===state && progress.height>=minimum);
        },{state,minimum},{timeout:180_000});
        return await page.evaluate(async ({state,minimum})=>{
            const ui=window.__observed.at(-1);
            const panel=document.getElementById("live-panel");
            if (ui.state!==state || ui.height<minimum) throw Error(panel.innerText.slice(0,500));
            const dom={
                state:panel.dataset.state,
                height:Number(document.getElementById("live-height").innerText.replace(/[^0-9]/g,"")),
                finalized:Number(document.getElementById("live-finalized").innerText.replace(/[^0-9]/g,"")),
                online:navigator.onLine,
            };
            if (panel.hidden || document.getElementById("live-mode").value!==ui.mode)
                throw Error("Hidden or incorrect live panel");
            for (const key of ["chain","policy","serviceRoot","nativeRoot","id","finalId","witness","producer"]) {
                if (document.getElementById("live-"+key).textContent!==String(ui[key]))
                    throw Error("Displayed "+key+" differs from verified data");
            }
            const open=indexedDB.open("psinodew-7bcb9f23");
            const db=await new Promise((resolve,reject)=>{
                open.onupgradeneeded=()=>open.transaction.abort();
                open.onsuccess=()=>resolve(open.result);
                open.onerror=()=>reject(open.error);
            });
            try {
                const key=[ui.chain.toLowerCase(),"live",ui.policy.toLowerCase(),ui.mode].join("/");
                const record=await new Promise((resolve,reject)=>{
                    const read=db.transaction("nodes","readonly").objectStore("nodes").get(key);
                    read.onsuccess=()=>resolve(read.result);
                    read.onerror=()=>reject(read.error);
                });
                const {row,successor,task,base,journalBytes}=record.head;
                const stored={height:row.number,id:row.id,finalId:successor,
                    finalized:task.proof.height,proofId:task.proof.id,witness:task.proof.witnessHeight,
                    base:base.height,checkpointBytes:base.bytes,checkpointHash:base.hash,journalBytes,
                    nativeRoot:row.nativeRoot,serviceRoot:row.serviceRoot};
                // In the offline phase no write races are possible. Independently
                // read the checkpoint data, including all chunks, without invoking
                // the app's restore, snapshot or validation code.
                if (state==="offline") {
                    if (!Number.isSafeInteger(base.bytes) || base.bytes<1 || base.bytes>(1<<30))
                        throw Error("Invalid saved snapshot size");
                    const bytes=new Uint8Array(base.bytes);
                    let offset=0;
                    await new Promise((resolve,reject)=>{
                        const span=IDBKeyRange.bound([key,"snapshot",0],[key,"snapshot",0,[]]);
                        const read=db.transaction("data","readonly").objectStore("data").openCursor(span);
                        read.onerror=()=>reject(read.error);
                        read.onsuccess=()=>{
                            const cursor=read.result;
                            if (!cursor) return resolve();
                            const block=cursor.value;
                            if (cursor.key[3]!==offset || !(block instanceof Uint8Array) ||
                                !block.length || block.length>bytes.length-offset) {
                                reject(Error("Noncontiguous checkpoint"));
                                return;
                            }
                            bytes.set(block,offset);
                            offset+=block.length;
                            cursor.continue();
                        };
                    });
                    if (offset!==bytes.length) throw Error("Incomplete checkpoint");
                    const checksum=new Uint8Array(await crypto.subtle.digest("SHA-256",bytes));
                    stored.readbackHash=Array.from(checksum,x=>x.toString(16).padStart(2,"0")).join("");
                }
                return {ui,dom,stored};
            } finally {db.close();}
        },{state,minimum});
    } catch (error) {
        console.error("Last visible live state",await page.evaluate(()=>({
            timeline:window.__observed?.slice(-3),panel:document.getElementById("live-panel")?.innerText.slice(0,500),
        })).catch(()=>undefined));
        throw error;
    }
}

const digest=/^[0-9a-f]{64}$/;
async function confirm(entry) {
    const {ui,dom,stored}=entry;
    assert.equal(ui.mode,"delta");
    assert.equal(dom.state,ui.state);
    assert.equal(dom.online,ui.state==="synced");
    assert.equal(dom.height,ui.height);
    assert.equal(dom.finalized,ui.finalized);
    assert.match(ui.chain,digest);
    assert.match(ui.serviceRoot,digest);
    assert.match(ui.nativeRoot,digest);
    assert.equal(ui.finalized,ui.height+1);
    assert(stored.height>=ui.height && stored.base>=2 && stored.base<=stored.height);
    assert.equal(stored.finalized,stored.height+1);
    assert.equal(stored.proofId,stored.finalId);
    assert(stored.witness>=stored.finalized);
    assert.match(stored.checkpointHash,digest);
    if (ui.state==="offline") assert.equal(stored.readbackHash,stored.checkpointHash);
    if (stored.height===ui.height) {
        for (const name of ["serviceRoot","nativeRoot","finalId","id"]) assert.equal(stored[name],ui[name],name);
    }
    const canonical={};
    for (const {height,id,finalized,finalId} of [ui,stored]) {
        for (const [n,want] of [[height,id],[finalized,finalId]]) {
            canonical[n]??=(await inspect(n)).id;
            assert.equal(canonical[n],want,"Native block "+n);
        }
    }
    entry.nativeHeaders=canonical;
    console.error(ui.state,"verified",ui.height,"finalized",ui.finalized,"stored",stored.height);
}

function after(entry,previous) {
    for (const key of ["chain","policy","mode"]) assert.equal(entry.ui[key],previous.ui[key]);
    assert(entry.ui.height>=previous.stored.height);
    if (entry.ui.height===previous.stored.height) {
        for (const key of ["id","finalId","serviceRoot","nativeRoot"]) assert.equal(entry.ui[key],previous.stored[key]);
    }
}

export async function checkLive({openInstalled,close,guard,result,origin,setOffline}) {
    const live=result.live={network:guard.phases};
    assert(guard.phases[0].forwarded>0,"Browser did not use its local network guard");
    guard.begin("online",true);
    const initial=await openInstalled(false);
    live.firstLaunch=initial.launch;
    live.initial=await capture(initial.page,"synced",2);
    await close();
    assert(guard.phases.at(-1).sync>0);
    await confirm(live.initial);
    assert.equal((await inspect(2)).id,live.initial.ui.chain);

    // The producer keeps advancing even when no application process exists.
    const stoppedAt=await head(origin);
    live.firstClosed={from:stoppedAt,to:await head(origin,stoppedAt+3)};
    guard.begin("offline",false);
    const offline=await openInstalled(true);
    live.offlineLaunch=offline.launch;
    live.offline=await capture(offline.page,"offline",live.initial.stored.height);
    await confirm(live.offline);
    after(live.offline,live.initial);
    assert.equal(live.offline.stored.height,live.offline.ui.height);
    assert.equal(live.offline.ui.restored,live.offline.ui.height);
    assert(live.offline.ui.height<live.firstClosed.to);
    live.syncDenied=await offline.page.evaluate(async()=>{
        try {
            const probe=await fetch("/sync/status",{cache:"no-store",credentials:"omit",signal:AbortSignal.timeout(3000)});
            return !probe.ok;
        } catch {return true;}
    });
    assert(live.syncDenied,"The offline page could read the live endpoint");
    // Retain one independent state checksum for comparison when the PWA
    // catches up. No block data is provided to the app by this oracle.
    live.witness=await inspect();
    for (const key of ["nativeRoot","serviceRoot"]) assert.match(live.witness[key],digest);
    assert(live.witness.height>live.offline.ui.height);
    live.advancedOffline=await head(origin,live.witness.height+3);
    assert.equal(guard.phases.at(-1).forwarded,0);

    // Change connectivity, without pressing any button or invoking any app method.
    guard.begin("reconnected",true);
    await setOffline(false);
    live.reconnected=await capture(offline.page,"synced",live.witness.height);
    const observed=height=>offline.page.evaluate(n=>window.__liveRows.find(r=>r.height===n),height);
    let witness=live.witness;
    let matched=await observed(witness.height);
    if (!matched) {
        // Large catch-ups can intentionally omit intermediate diagnostic hashes.
        // Sample a fresh head and cross it on a normal polling interval.
        live.followWitness=witness=await inspect();
        assert(witness.height>live.reconnected.ui.height);
        live.follow=await capture(offline.page,"synced",witness.height);
        matched=await observed(witness.height);
    }
    await close();
    assert(guard.phases.at(-1).sync>0);
    await confirm(live.reconnected);
    after(live.reconnected,live.offline);
    if (live.follow) {
        await confirm(live.follow);
        after(live.follow,live.reconnected);
    }
    assert.deepEqual(matched,witness,"Native row differs from independently sampled producer state");
    live.matched=matched;

    const secondStop=await head(origin);
    live.secondClosed={from:secondStop,to:await head(origin,secondStop+3)};
    guard.begin("reopened",true);
    const reopened=await openInstalled(false);
    live.onlineLaunch=reopened.launch;
    live.reopened=await capture(reopened.page,"synced",live.secondClosed.from);
    await confirm(live.reopened);
    const last=live.follow || live.reconnected;
    after(live.reopened,last);
    assert(live.reopened.ui.restored>=last.stored.height);
    assert(live.reopened.ui.height>live.reopened.ui.restored);
    assert(guard.phases.at(-1).sync>0);
}
