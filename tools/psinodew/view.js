const element = id => document.getElementById(id);
const label = (id,value) => { element(id).textContent = value; };
if (self !== top) document.querySelector("header").hidden = true;

function showState(name, text, kind="") {
    label("status",name);
    label("message",text);
    element("status").className="badge "+kind;
}

function chooseSource() {
    const source=element("source").value;
    const persistent=durable();
    element("local").hidden=!persistent;
    element("forget").hidden=true;
    label("run","Run replay");
    label("hint",persistent?"Save verified progress and queued files on this device.":"Discard state when the worker closes.");
    label("recovery","Local chain");
    label("usage","A saved head will be checked before continuing.");
    element("results").hidden=true;
    element("custom").hidden=source!=="custom";
    label("description", {
        proofs:"9 blocks · Deploy and upgrade a service, then rotate a producer’s signing key.",
        signed:"4 blocks · Two producers create subaccounts and read their records.",
        vectors:"6 blocks · Insert, replace and remove rows across multiple transactions.",
        custom:"Choose a set of native files from one chain.",
    }[source]);
    showState("Ready","Run the selected history to inspect each block.");
}

function fromLocalFiles(mode,saved) {
    const files=new Map();
    for (const file of element("files").files) {
        if (!/^\d{8,10}\.(pssz|header|delta)$/.test(file.name)) continue;
        if (files.has(file.name)) throw Error("Duplicate input " + file.name);
        files.set(file.name,file);
    }
    return plan(element("chain").value.trim(),element("tip").value.trim(),mode,key=>files.get(key),undefined,saved);
}

function inspectBlock(row, button) {
    for (const tile of element("line").children) tile.setAttribute("aria-pressed",String(tile===button));
    label("block","Block "+row.number);
    const count = row.traces?.length;
    label("operation",row.kind==="delta" ? "Changes authenticated by header "+(row.number+1)+" · No transactions executed"
        : "Executed "+count+" transaction"+(count===1?"":"s")+" · "+row.rowCount+" state rows"+
            (row.signatureBytes?" · Producer signature checked":"")+(row.claimsChecked===false?" · Claim proofs skipped":""));
    const list=element("details");
    list.replaceChildren();
    const field=(name,value)=>{
        const term=document.createElement("dt"),entry=document.createElement("dd");
        term.textContent=name; entry.textContent=value;
        list.append(term,entry);
    };
    field("Block ID",row.id);
    field("Service root",row.serviceRoot);
    field("Native root",row.nativeRoot);
    field("Row digest",row.rowHash);
    field("Delta ID",row.deltaId);
    if (row.proofTraces?.length) field("Proof traces",row.proofTraces.join(" "));
}

function showResult(result,mode,hasReference) {
    const {head,elapsedMs,bytes}=result;
    const rows=result.rows.length ? result.rows : [result.lastRow];
    showState(hasReference ? "Native match" : "Anchor checked",
        !result.rows.length ? "Loaded the saved head and verified its checkpoint. No new files required." :
        mode==="delta" ? "Applied "+rows.length+" deltas. Header "+(head.height+1)+" authenticates the last change." :
        hasReference ? rows.length+" blocks match the native reference." : "Reached the trusted head. No native reference supplied.",
        "good");
    element("results").hidden=false;
    label("height",head.height);
    label("txs",result.rows.reduce((n,row)=>n+(row.traces?.length||0),0));
    label("data",bytes>=1048576?(bytes/1048576).toFixed(1)+" MiB":(bytes/1024).toFixed(1)+" KiB");
    label("time",Math.round(elapsedMs)+" ms");
    const line=element("line");
    line.replaceChildren();
    for (const row of rows) {
        const tile=document.createElement("button");
        tile.className="tile "+row.kind;
        tile.textContent=row.number;
        tile.setAttribute("aria-label","Block "+row.number+", "+row.kind);
        tile.addEventListener("click",()=>inspectBlock(row,tile));
        line.append(tile);
    }
    inspectBlock(rows.at(-1),line.lastChild);
    line.scrollLeft=line.scrollWidth;
}

const durable=()=>element("storage").value==="durable";
const currentMode=()=>document.querySelector('input[name=mode]:checked').value;
const formatBytes=n=>n<1024*1024 ? (n/1024).toFixed(1)+" KiB" : (n/1048576).toFixed(2)+" MiB";
function selected() {
    const source=element("source").value;
    const ref=bundle.samples[source]?.reference;
    return {source,mode:currentMode(),chain:ref?.chainId || element("chain").value.trim(),
        tip:ref?.blocks.at(-1).id || element("tip").value.trim()};
}
let active;
let persistent=false;
function showSaved(saved,extra="") {
    const used=saved.checkpointBytes+saved.journalBytes;
    const summary=[saved.id ? formatBytes(used)+" state" : "No saved head"];
    if (saved.pendingBytes) summary.push(formatBytes(saved.pendingBytes)+" queued");
    if (extra) summary.push(extra);
    summary.push(persistent?"Persistent storage granted":"Browser-managed storage");
    label("usage",summary.join(" · "));
    element("forget").hidden=!saved.revision;
}
async function start(reopen=false) {
    if (active) {active.abort();return;}
    const settings=selected();
    const {source,mode,chain,tip}=settings;
    active=new AbortController();
    element("config").disabled=true;
    element("forget").disabled=true;
    element("results").hidden=true;
    label("run",durable()?"Pause":"Cancel replay");
    showState("Running",reopen?"Checking saved state…":"Starting validation…");
    let saved;
    try {
        if (durable()) {
            const storage=navigator.storage;
            persistent=!!await (reopen ? storage?.persisted?.() : storage?.persist?.())?.catch(()=>false);
            saved=await replay.status(chain,mode);
            showSaved(saved);
            if (reopen && saved.staging) {
                showState("Import incomplete","Reopen your selected files to finish importing. Any previously saved head is intact.");
                return;
            }
        } else if (element("storage").dataset.changed) await NodeStore.session(true);
        const sample=bundle.samples[source];
        const task=saved?.pending || saved?.target;
        const savedMode=task?.deltaOnly ? "delta" : task?.transition ? "transition" : task?.through===1 ? "full" : "hybrid";
        const useSaved=durable() && (reopen || (!sample && !element("files").files.length &&
            task?.tip===tip.toLowerCase() && mode===savedMode));
        const options={session:settings,signal:active.signal,storage:element("storage").value,progress:e=>{
            if (e.progress==="commit") {
                showSaved(e);
                label("message","Saved block "+e.height+". You can close the app.");
                window.dispatchEvent(new CustomEvent("durable-head",{detail:e}));
            } else if (e.progress==="restored") {
                label("recovery","Resumed at block "+e.number);
            } else if (e.progress==="saving") label("message","Saving input for block "+e.number+"… Keep this window open.");
            else if (e.progress==="staged") label("message","Import saved. You can close the app.");
            else label("message","Checked "+e.progress+" "+e.number);
        }};
        let result;
        if (useSaved) result=await replay.resume(chain,mode,options);
        else {
            const input=sample ? samplePlan(source,mode,undefined,saved) : fromLocalFiles(mode,saved);
            result=await replay(input,options);
        }
        if (sample) compare(result,sample.reference,mode);
        if (result.saved) {
            const suffix=result.replayed ? " · Rechecked "+result.replayed+" saved delta"+(result.replayed===1?"":"s") : "";
            label("recovery",(result.restored ? "Resumed at block "+result.restored : "Saved on this device")+suffix);
            showSaved(result.saved,formatBytes(result.memory)+" Wasm memory");
        }
        showResult(result,mode,!!sample);
        window.dispatchEvent(new CustomEvent("replay-complete",{detail:result}));
    } catch (err) {
        if (active.signal.aborted) showState("Stopped",durable()?"Paused. Committed blocks are safe.":"Discarded this replay.");
        else showState("Rejected",err.message,"bad");
        if (durable() && saved) {
            const now=await replay.status(chain,mode).catch(()=>null);
            if (now) {
                showSaved(now);
                label("recovery",now.id ? "Last saved block "+now.height : "Local chain");
            }
        }
    } finally {
        active=null;
        element("config").disabled=false;
        element("forget").disabled=false;
        label("run",durable() && element("status").textContent==="Stopped" ? "Resume" : "Run replay");
    }
}
element("config").addEventListener("input",chooseSource);
element("storage").addEventListener("change",()=>{
    element("storage").dataset.changed="true";
});
element("run").addEventListener("click",()=>start());
element("forget").addEventListener("click",async()=>{
    const {chain,mode}=selected();
    if (active || !confirm("Remove this chain’s "+(mode==="full"?"execution":"delta")+" checkpoint and queued input from this device?")) return;
    try {
        await replay.clear(chain,mode);
        chooseSource();
        showState("Removed","Saved state and queued files removed for this mode.");
    } catch (e) {showState("Error",e.message,"bad");}
});
async function launch() {
    let previous;
    element("config").disabled=true;
    element("run").disabled=true;
    try {
        if (location.protocol!=="file:") previous=await NodeStore.session();
    } catch (err) {
        showState("Storage unavailable",err.message,"bad");
        return;
    } finally {
        element("run").disabled=false;
        element("config").disabled=false;
    }
    if (location.protocol==="file:") {
        const opt=element("storage").options[1];
        opt.disabled=true;
        opt.textContent="Install the PWA to save progress";
        previous=null;
    }
    if (previous && ["custom","proofs","signed","vectors"].includes(previous.source) &&
            ["delta","hybrid","full","transition"].includes(previous.mode)) {
        element("storage").value="durable";
        element("source").value=previous.source;
        element("chain").value=previous.chain;
        element("tip").value=previous.tip;
        document.querySelector('input[name=mode][value="'+previous.mode+'"]').checked=true;
        chooseSource();
        return start(true);
    }
    chooseSource();
    return start();
}
