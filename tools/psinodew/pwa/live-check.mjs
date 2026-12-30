// Installed PWA lifecycle with a real signed loopback node and a second,
// out-of-browser read of the node's database and canonical block headers.
import {once} from "node:events";
import {setTimeout as pause} from "node:timers/promises";
import assert from "node:assert/strict";
import {checkCommittee,sameNames,checkHandoff} from "./committee.mjs";

let seq=0;
async function request(message,timeout) {
    const answer=once(process,"message",{signal:AbortSignal.timeout(timeout)});
    process.send({...message,seq:++seq});
    const [response]=await answer;
    assert.equal(response.seq,seq);
    assert(!response.error,response.error);
    return response.value;
}

async function inspect(height=null) {
    return request({type:"inspect",height},20_000);
}

async function head(origin,minimum=2) {
    const start=Date.now();
    do {
        const response=await fetch(origin+"sync/status",{redirect:"error",signal:AbortSignal.timeout(12_000)});
        if (response.status===502 || response.status===503) {
            await pause(500);
            continue;
        }
        assert.equal(response.status,200);
        const {height}=await response.json();
        assert(Number.isSafeInteger(height) && height>=2);
        if (height>=minimum) return height;
        await pause(250);
    } while (Date.now()-start<90_000);
    throw Error("Timed out waiting for native height "+minimum);
}

// A status number is a scheduling hint. The checksum is sampled by a
// separate controller that has direct read access to the native database.
async function sample(origin,minimum) {
    await head(origin,minimum);
    const deadline=Date.now()+45_000;
    while (Date.now()<deadline) {
        const snapshot=await inspect();
        if (snapshot.height>=minimum) {
            for (const key of ["nativeRoot","serviceRoot"]) assert.match(snapshot[key],digest);
            return snapshot;
        }
        await pause(500);
    }
    throw Error("Native state remained behind the requested sample");
}

async function capture(page,state,minimum,producers) {
    try {
        await page.waitForFunction(({state,minimum,producers})=>{
            const progress=window.__observed?.at(-1);
            if (progress?.state==="error") return true;
            const ready=progress?.state===state || (state==="synced" && progress?.state==="waiting");
            return ready && progress.height>=minimum &&
                (!producers || (progress.producers?.length===producers.length &&
                    producers.every(n=>progress.producers.includes(n)) && !progress.nextProducers?.length));
        },{state,minimum,producers},{timeout:180_000});
        return await page.evaluate(async ({state,minimum})=>{
            const ui=window.__observed.at(-1);
            const panel=document.getElementById("live-panel");
            const ready=ui.state===state || (state==="synced" && ui.state==="waiting");
            if (!ready || ui.height<minimum) throw Error(panel.innerText.slice(0,500));
            const dom={
                state:panel.dataset.state,
                height:Number(document.getElementById("live-height").innerText.replace(/[^0-9]/g,"")),
                finalized:Number(document.getElementById("live-finalized").innerText.replace(/[^0-9]/g,"")),
                consensus:document.getElementById("live-consensus").innerText,
                signers:document.getElementById("live-signers").innerText,
                online:navigator.onLine,
            };
            if (panel.hidden || document.getElementById("live-mode").value!==ui.mode)
                throw Error("Hidden or incorrect live panel");
            for (const key of ["chain","policy","serviceRoot","nativeRoot","id","finalId","witness","witnessId","producer"]) {
                if (document.getElementById("live-"+key).textContent!==String(ui[key]))
                    throw Error("Displayed "+key+" differs from verified data");
            }
            function committee(id,producers,signers) {
                const members=[...document.getElementById(id).children];
                if (members.length!==producers.length) throw Error("Incorrect producer list");
                for (const [i,name] of producers.entries()) {
                    const signed=signers.includes(name);
                    if (members[i].textContent.trim()!==(signed?"✓ ":"")+name ||
                        !members[i].classList.contains(signed?"good":"absent"))
                        throw Error("Incorrect badge for producer "+name);
                }
            }
            if (document.getElementById("members").hidden) throw Error("Committee hidden");
            committee("live-members",ui.producers,ui.signers);
            if (ui.nextProducers?.length) committee("live-incoming",ui.nextProducers,ui.nextSigners);
            if (ui.consensus==="bft" && document.getElementById("live-required").textContent!==ui.required+" required")
                throw Error("Incorrect quorum shown");
            if (ui.handoff) {
                const proof=ui.handoff;
                if (document.getElementById("handoff").hidden ||
                    !document.getElementById("live-change").textContent.includes("block "+proof.end) ||
                    !document.getElementById("change-height").textContent.includes("block "+proof.commit+"."))
                    throw Error("Verified handoff missing from the UI");
                for (const [id,key] of [["change-out","outgoing"],["change-in","incoming"]]) {
                    const voters=proof[key+"Voters"];
                    const summary=document.getElementById(id).textContent;
                    if (!summary.includes(voters.length+" of "+proof[key].length+" signed") ||
                        !summary.includes(proof[key+"Required"]+" required") || !summary.endsWith(voters.join(", ")))
                        throw Error("Incorrect "+key+" quorum shown");
                }
            }
            if (ui.durable) {
                // Independent reader for the OPFS format. Check the exact
                // generation displayed, even if another batch just started.
                const root=await navigator.storage.getDirectory();
                const key=["v1",ui.chain,ui.policy,ui.mode].join("-");
                const dir=await (await root.getDirectoryHandle("psinodew-durable")).getDirectoryHandle(key);
                const file=async name=>(await dir.getFileHandle(name)).getFile();
                const manifest=await file("head"+(ui.generation%2));
                const data=new Uint8Array(await manifest.arrayBuffer());
                const hex=bytes=>Array.from(bytes,x=>x.toString(16).padStart(2,"0")).join("");
                const hash=async bytes=>hex(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)));
                const view=new DataView(data.buffer);
                const int=i=>view.getUint32(i,true);
                const digest=hex(data.subarray(-32));
                const readbackHash=await hash(data.subarray(0,-32));
                const decode=bytes=>new TextDecoder("utf-8",{fatal:true}).decode(bytes);
                const width=int(4), nameEnd=28+int(16), count=int(24), meta=nameEnd+8*count;
                if (readbackHash!==digest || int(0)!==0x31574750 || Number(view.getBigUint64(8,true))!==ui.generation ||
                    decode(data.subarray(28,nameEnd))!==key || meta+int(20)+32!==data.length)
                    throw Error("Invalid OPFS manifest readback");
                const directory=meta+4+int(meta);
                const {row,task,successor}=JSON.parse(decode(data.subarray(meta+4,directory)));
                if (decode(data.subarray(directory,directory+6))!=="PSNWDB" || data[directory+6]!==1 ||
                    hex(data.subarray(directory+8,directory+40))!==ui.chain ||
                    hex(data.subarray(directory+76,directory+108))!==row.id ||
                    int(directory+108)!==row.number || task.proof.policy!==ui.policy ||
                    int(directory+117)!==width || int(directory+121)!==count)
                    throw Error("OPFS tree header mismatch");
                // Offline only, so none of the physical slots can be reused
                // during the full check of the durable database.
                if (state==="offline") {
                    const chunks=await file("pages");
                    for (let i=0;i<count;i++) {
                        const entry=nameEnd+8*i, tag=directory+129+36*i, at=width*int(entry+4);
                        const page=await chunks.slice(at,at+width).arrayBuffer();
                        if (int(entry)!==int(tag) || page.byteLength!==width ||
                            await hash(page)!==hex(data.subarray(tag+4,tag+36)))
                            throw Error("Invalid persistent page "+i);
                    }
                }
                const {proof}=task;
                const stored={height:row.number,id:row.id,finalId:successor,finalized:proof.height,
                    proofId:proof.id,witness:proof.witnessHeight,witnessId:proof.witnessId,consensus:proof.consensus,
                    producers:proof.producers,signers:proof.signers,required:proof.required,
                    nextProducers:proof.nextProducers,nextSigners:proof.nextSigners,nextRequired:proof.nextRequired,
                    nextConsensus:proof.nextConsensus,handoff:task.handoff,base:row.number,
                    generation:ui.generation,checkpointBytes:manifest.size+count*width,checkpointHash:digest,
                    readbackHash,pagesChecked:state==="offline"?count:0,journalBytes:0,
                    nativeRoot:row.nativeRoot,serviceRoot:row.serviceRoot};
                return {ui,dom,stored};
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
                    witnessId:task.proof.witnessId,consensus:task.proof.consensus,
                    producers:task.proof.producers,signers:task.proof.signers,required:task.proof.required,
                    nextProducers:task.proof.nextProducers,nextSigners:task.proof.nextSigners,
                    nextRequired:task.proof.nextRequired,nextConsensus:task.proof.nextConsensus,handoff:task.handoff,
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
    assert.equal(dom.online,ui.state==="synced" || ui.state==="waiting");
    assert.equal(dom.height,ui.height);
    assert.equal(dom.finalized,ui.finalized);
    assert.match(ui.chain,digest);
    assert.match(ui.serviceRoot,digest);
    assert.match(ui.nativeRoot,digest);
    assert.equal(ui.finalized,ui.height+1);
    assert(stored.height>=ui.height && stored.base>=2 && stored.base<=stored.height);
    assert.equal(stored.finalized,stored.height+1);
    assert.equal(stored.proofId,stored.finalId);
    checkCommittee(ui);
    checkCommittee(stored);
    assert.equal(dom.consensus,ui.consensus.toUpperCase());
    assert(dom.signers.includes(ui.signers.length+" of "+ui.producers.length),"Displayed signer count");
    assert.match(stored.checkpointHash,digest);
    if (ui.state==="offline") assert.equal(stored.readbackHash,stored.checkpointHash);
    if (stored.height===ui.height) {
        for (const name of ["serviceRoot","nativeRoot","finalId","id","witness","witnessId","consensus",
            "producers","signers","required","nextProducers","nextSigners","nextRequired"])
            assert.deepEqual(stored[name],ui[name],name);
    }
    // Compare finalized history only. A higher, unfinalized witness can be
    // replaced on a fork and need not match the operator's current head.
    const canonical={};
    for (const {height,id,finalized,finalId} of [ui,stored]) {
        for (const [n,want] of [[height,id],[finalized,finalId]]) {
            canonical[n]??=(await inspect(n)).id;
            assert.equal(canonical[n],want,"Native block "+n);
        }
    }
    entry.nativeHeaders=canonical;
    console.error(ui.state,"verified",ui.height,"finalized",ui.finalized,"witness",ui.witness,
        ui.consensus,ui.producers.join(","),dom.signers);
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
    // Optional operator fixture changes producers only after the offline
    // snapshot was checked. This controller cannot run a fixture command.
    const change=await request({type:"offline",state:live.offline.ui},920_000);
    if (change) {
        live.change=change;
        assert.equal(live.offline.ui.consensus,"bft");
        assert(!sameNames(live.offline.ui.producers,change.producers),"No committee change");
    }
    const minimum=Math.max(live.offline.ui.height+1,change?.height||0);
    live.witness=await sample(origin,minimum);
    live.advancedOffline=await head(origin,live.witness.height+3);
    assert.equal(guard.phases.at(-1).forwarded,0);

    // Change connectivity, without pressing any button or invoking any app method.
    guard.begin("reconnected",true);
    await setOffline(false);
    let witness=live.witness;
    let last;
    live.samples=[];
    for (let i=0;i<5;i++) {
        const entry=await capture(offline.page,"synced",witness.height,change?.producers);
        if (!i) live.reconnected=entry;
        await confirm(entry);
        after(entry,last || live.offline);
        if (change) {
            assert.equal(entry.ui.consensus,"bft");
            assert(sameNames(entry.ui.producers,change.producers),"Unexpected activated BFT committee");
            checkHandoff(entry.ui.handoff,live.offline.ui,entry.ui,change.proposalBlock);
            assert.deepEqual(entry.stored.handoff,entry.ui.handoff,"Receipt differs from the persisted handoff");
        }
        last=entry;
        const match=await offline.page.evaluate(height=>window.__liveRows.find(r=>r.height===height),witness.height);
        const canonical=(await inspect(witness.height)).id;
        // The sampled head might have been on a fork. Only a row now in
        // verified, finalized history is eligible for a root comparison.
        if (match) assert.equal(match.id,canonical,"Verified row is not on the canonical branch");
        if (canonical===witness.id && match) {
            assert.deepEqual(match,witness,"Native row differs from independently sampled producer state");
            live.nativeSample=witness;
            live.matched=match;
            live.samples.push({height:witness.height,result:"matched",finalized:entry.ui.finalized});
            break;
        }
        // A large batch may legitimately emit only the final diagnostic row.
        // Never retry a root mismatch for a known canonical block.
        live.samples.push({height:witness.height,result:canonical!==witness.id?"fork":"no diagnostics"});
        witness=await sample(origin,entry.ui.height+1);
    }
    assert(live.matched,"No independently matched finalized sample");
    if (change) {
        const receipt=live.reconnected.ui.handoff;
        live.certifiedCommit=await inspect(receipt.commit);
        assert.equal(live.certifiedCommit.id,receipt.id,"Joint certificate does not name the canonical block");
    }
    if (change?.proposalBlock) {
        assert(last.ui.finalized>=change.height && change.height>=change.proposalBlock);
        live.proposal=await inspect(change.proposalBlock);
        assert.equal(live.proposal.id,change.proposalId,"Producer change proposal left the canonical branch");
    }
    if (last!==live.reconnected) live.follow=last;
    await close();
    assert(guard.phases.at(-1).sync>0);

    const secondStop=await head(origin);
    live.secondClosed={from:secondStop,to:await head(origin,secondStop+3)};
    guard.begin("reopened",true);
    const reopened=await openInstalled(false);
    live.onlineLaunch=reopened.launch;
    const minimumReopen=Math.max(last.stored.height+1,live.secondClosed.from);
    live.reopened=await capture(reopened.page,"synced",minimumReopen,change?.producers);
    await confirm(live.reopened);
    if (change) {
        assert.equal(live.reopened.ui.consensus,"bft");
        assert(sameNames(live.reopened.ui.producers,change.producers));
        assert.deepEqual(live.reopened.stored.handoff,live.reconnected.ui.handoff);
        assert.deepEqual(live.reopened.ui.handoff,live.reconnected.ui.handoff);
    }
    after(live.reopened,last);
    assert(live.reopened.ui.restored>=last.stored.height);
    assert(live.reopened.ui.height>live.reopened.ui.restored);
    assert(guard.phases.at(-1).sync>0);
}
