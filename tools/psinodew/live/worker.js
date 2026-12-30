// Live sessions use only this origin's read-only, length-framed PSSZ feed.
// Transport errors are retryable. Any validation error stops the session.
class Unavailable extends Error {}
async function receive(url, limit) {
    let response;
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),20000);
    try {
        try {
            response=await fetch(url,{credentials:"omit",cache:"no-store",redirect:"error",
                mode:"same-origin",signal:controller.signal});
        } catch { throw new Unavailable("Waiting for a connection"); }
        if (!response.ok) throw new Unavailable("Node unavailable ("+response.status+")");
        const length=Number(response.headers.get("content-length"));
        if (!Number.isSafeInteger(length) || length<1 || length>limit) throw Error("Invalid live frame size");
        const reader=response.body.getReader();
        const bytes=new Uint8Array(length);
        let offset=0;
        for (;;) {
            let part;
            try { part=await reader.read(); }
            catch { throw new Unavailable("Interrupted download"); }
            if (part.done) break;
            if (offset+part.value.length>length) throw Error("Oversize live response");
            bytes.set(part.value,offset);
            offset+=part.value.length;
        }
        if (offset!==length) throw Error("Truncated live response");
        return bytes;
    } finally { clearTimeout(timer); controller.abort(); }
}

async function* frames(base,kind,first,end) {
    while (first<=end) {
        const count=Math.min(end-first+1,256);
        const bytes=await receive(base+kind+"/"+first+"/"+count,32<<20);
        const view=new DataView(bytes.buffer);
        let i=0;
        for (let pos=0;pos<bytes.length;) {
            if (pos+4>bytes.length || ++i>count) throw Error("Invalid live batch");
            const len=view.getUint32(pos,true);
            pos+=4;
            if (!len || len>bytes.length-pos) throw Error("Invalid "+kind+" frame");
            yield [first++,bytes.slice(pos,pos+len)];
            pos+=len;
        }
    }
}

async function advance(config,store,invoke,hint,report) {
    const {chain,policy,mode,base}=config;
    const deltaOnly=mode==="delta", transition=mode==="transition";
    const previous=store.state.head;
    const after=previous?.row.number ?? 1;
    const anchor=previous?.task.proof.id ?? chain;
    const oldFinal=previous?.task.proof.height ?? 1;
    if (hint<oldFinal) throw Error("Provider is behind the verified head. Saved state retained.");
    if (hint<=oldFinal || hint<3) return false;

    // Finalize the prefix first. Only the signed CFT witness decides the
    // execution target. For a delta checkpoint, recheck its successor too.
    const target=Math.min(hint,after+320);
    const trust=new Uint8Array(96);
    trust.set(idBytes(chain)); trust.set(idBytes(policy),32); trust.set(idBytes(anchor),64);
    invoke(10,trust);
    const headers=new Map();
    let bytes=0;
    for await (const [n,signed] of frames(base,"headers",after+1,target)) {
        const stripped=invoke(11,signed);
        if (deltaOnly && n>after+1) headers.set(n,stripped);
        bytes+=signed.length;
        if ((n-after)%32===0) report("checking",{phase:"headers",at:n,hint});
    }
    const proof=invoke(12);
    if (proof.witnessHeight!==target || proof.chainId!==chain || proof.policy!==policy ||
        proof.height>target || proof.height<oldFinal) throw Error("Unexpected finality witness");
    if (proof.height===oldFinal || proof.height<3) return false;
    const tip=proof.id, through=deltaOnly?proof.height-1:1;
    const end=deltaOnly?through:proof.height;
    const task={chain,tip,through,deltaOnly,transition,proof};
    if (!previous) invoke(transition?14:0,pins(chain,tip,through));
    else invoke(8,pins(null,tip,through,previous.successor));
    if (deltaOnly) {
        for (let n=after+2;n<=proof.height;n++) invoke(1,headers.get(n));
    }
    let compact=!previous || end-previous.base.height>=32;
    let journalBytes=previous?.journalBytes ?? 0;
    const journal=[], rows=[];
    for await (const [n,data] of frames(base,deltaOnly?"delta":"blocks",after+1,end)) {
        // Keep all rows for small batches. Long batches execute and validate
        // identically but compute state-wide diagnostic hashes only at the end.
        const inspect=end-after<=16 || n===end;
        const row=invoke(deltaOnly?(inspect?2:15):(inspect?3:16),data);
        if (row) rows.push(row);
        bytes+=data.length;
        if (!compact) {
            journalBytes+=data.length+(deltaOnly?headers.get(n+1).length:0);
            compact=journalBytes>=(8<<20);
            if (!compact) {
                if (deltaOnly) journal.push([1,n+1,headers.get(n+1)]);
                journal.push([deltaOnly?2:3,n,data]);
            }
        }
        if ((n-after)%16===0) report("checking",{phase:"state",at:n,hint});
    }
    const head=invoke(deltaOnly?5:4), row=rows.at(-1);
    if (head.anchor!==tip || head.id!==row.id || head.height!==end || row.number!==end)
        throw Error("Unconfirmed state transition");
    const snapshot=compact?invoke(6):null;
    task.verifiedAt=Date.now();
    await store.commit(task,row,deltaOnly?tip:null,snapshot,null,null,true,0,journal);
    report(target===hint?"synced":"checking",
        {rows,bytes,hint,applied:end-after});
    return target<hint;
}

async function follow(config) {
    const {chain,mode,policy,base,wasm}=config;
    if (!["full","transition","delta"].includes(mode) || !/^[0-9a-f]{64}$/.test(policy) ||
        new URL(base).origin!==self.location.origin) throw Error("Invalid live configuration");
    let store,invoke,restored=null,delay=2000,wake,validated=false;
    self.onmessage=({data})=>{ if (data==="wake") wake?.(); };
    function report(state,extra={}) {
        const head=validated?store?.state.head:null;
        const row=head?.row, proof=head?.task.proof;
        postMessage({state,chain,policy,mode,restored,height:row?.number??1,id:row?.id,
            serviceRoot:row?.serviceRoot,nativeRoot:row?.nativeRoot,
            finalized:proof?.height,finalId:proof?.id,witness:proof?.witnessHeight,
            verifiedAt:head?.task.verifiedAt,producer:proof?.producer,stored:(head?.base.bytes??0)+(head?.journalBytes??0),...extra});
    }
    try {
        for (;;) {
            let applying=false;
            try {
                if (!invoke) {
                    validated=false;
                    store?.close();
                    store=await NodeStore.open(chain,mode!=="delta","live/"+policy+"/"+mode);
                    const {instance}=await WebAssembly.instantiate(wasm,{
                        clock:{monotonic_ms:()=>performance.now(),unix_ms:()=>Date.now()}
                    });
                    invoke=validatorAPI(instance.exports);
                    const head=store.state.head;
                    if (head) {
                        const {task,row,successor}=head, proof=task.proof;
                        if (!proof || proof.id!==task.tip || proof.chainId!==chain || proof.policy!==policy ||
                            task.chain!==chain || task.transition!==(mode==="transition") ||
                            task.deltaOnly!==(mode==="delta") || proof.height!==row.number+(task.deltaOnly?1:0) ||
                            proof.id!==(task.deltaOnly?successor:row.id)) throw Error("Inconsistent saved finality");
                        invoke(task.transition?14:0,pins(chain,task.tip,task.through));
                        await recover(store,invoke,task);
                        invoke(task.deltaOnly?5:4);
                        validated=true;
                        restored??=row.number;
                        report("restored");
                    } else { validated=true; report("checking"); }
                }
                const {height}=JSON.parse(decode.decode(await receive(base+"status",4096)));
                if (!Number.isSafeInteger(height) || height<2 || height>0xffffffff) throw Error("Invalid height hint");
                const previous=store.state.rev;
                applying=true;
                const more=await advance(config,store,invoke,height,report);
                delay=2000;
                if (more) continue;
                if (previous===store.state.rev) report(store.state.head?"synced":"checking",{hint:height,unchanged:true});
            } catch (error) {
                if (!(error instanceof Unavailable)) {
                    report("error",{message:error.message});
                    return;
                }
                // A network interruption may have occurred midway through
                // applying a batch. Never resume that speculative instance.
                report("offline",{message:error.message});
                if (applying) invoke=null;
                delay=Math.min(15000,Math.round(delay*1.5));
            }
            await new Promise(resolve=>{
                const timer=setTimeout(resolve,delay);
                wake=()=>{ clearTimeout(timer); resolve(); };
            });
            wake=null;
        }
    } finally { store?.close(); }
}
