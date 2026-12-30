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
    element("results").hidden=true;
    element("custom").hidden=source!=="custom";
    label("description", {
        proofs:"9 blocks · Deploy and upgrade a service, then change the producer set and signing key.",
        signed:"4 blocks · Two producers create subaccounts and read their records.",
        vectors:"6 blocks · Insert, replace and remove rows across multiple transactions.",
        custom:"Choose a set of native files from one chain.",
    }[source]);
    showState("Ready","Run the selected history to inspect each block.");
}

function fromLocalFiles(mode) {
    const files=new Map();
    for (const file of element("files").files) {
        if (!/^\d{8,10}\.(pssz|header|delta)$/.test(file.name)) continue;
        if (files.has(file.name)) throw Error("Duplicate input " + file.name);
        files.set(file.name,file);
    }
    return plan(element("chain").value.trim(),element("tip").value.trim(),mode,key=>files.get(key));
}

function inspectBlock(row, button) {
    for (const tile of element("line").children) tile.setAttribute("aria-pressed",String(tile===button));
    label("block","Block "+row.number);
    const count = row.traces?.length;
    label("operation",row.kind==="delta" ? "Changes authenticated by header "+(row.number+1)+" · No transactions executed"
        : "Executed "+count+" transaction"+(count===1?"":"s")+" · "+row.rowCount+" state rows"+
            (row.signatureBytes?" · Producer signature checked":""));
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
    const {head,rows,elapsedMs,bytes}=result;
    showState(hasReference ? "Native match" : "Anchor checked",
        mode==="delta" ? "Applied "+rows.length+" deltas. Header "+(head.height+1)+" authenticates the last change." :
        hasReference ? "All "+rows.length+" blocks match the native reference." : "Reached the trusted head. No native reference supplied.",
        "good");
    element("results").hidden=false;
    label("height",head.height);
    label("txs",rows.reduce((n,row)=>n+(row.traces?.length||0),0));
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

let active;
async function start() {
    if (active) {active.abort();return;}
    const source=element("source").value;
    const mode=document.querySelector('input[name=mode]:checked').value;
    active=new AbortController();
    element("config").disabled=true;
    element("results").hidden=true;
    label("run","Cancel replay");
    showState("Running","Starting a fresh validation worker…");
    try {
        const sample=bundle.samples[source];
        const input=sample ? samplePlan(source,mode) : fromLocalFiles(mode);
        const result=await replay(input,{signal:active.signal,progress:e=>{
            label("message","Checked "+e.progress+" "+e.number);
        }});
        if (sample) compare(result,sample.reference,mode);
        showResult(result,mode,!!sample);
    } catch (err) {
        if (active.signal.aborted) showState("Stopped","Discarded this replay.");
        else showState("Rejected",err.message,"bad");
    } finally {
        active=null;
        element("config").disabled=false;
        label("run","Run replay");
    }
}
element("config").addEventListener("input",chooseSource);
element("run").addEventListener("click",start);
chooseSource();
start();
