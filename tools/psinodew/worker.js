"use strict";
// One worker per replay. Only explicit live sessions can request same-origin frames.
const decode = new TextDecoder("utf-8", { fatal: true });
// Ask for one frame at a time. File handles cannot reliably be read in a
// blob worker on WebKit. Only the page can choose the inputs.
function frame(op, index) {
    return new Promise((resolve,reject)=>{
        self.onmessage=({data})=>{
            self.onmessage=null;
            if (data instanceof Uint8Array) resolve(data);
            else reject(Error("Expected binary input"));
        };
        postMessage({op,index});
    });
}

// A committed delta can survive a browser kill even if the page never saw
// this notification. Backpressure also permits a clean pause at any boundary.
function committed(store) {
    return new Promise((resolve,reject)=>{
        self.onmessage=({data})=>{
            self.onmessage=null;
            if (data==="continue") resolve(); else reject(Error("Missing commit acknowledgement"));
        };
        const saved=store.status();
        postMessage({progress:"commit",number:saved.height,...saved});
    });
}

const empty = new Uint8Array();
function pins(chain, tip, through, successor) {
    const parts = new Uint8Array(chain || successor ? 68 : 36);
    if (chain) parts.set(idBytes(chain));
    parts.set(idBytes(tip), chain ? 32 : 0);
    new DataView(parts.buffer).setUint32(chain ? 64 : 32, through, true);
    if (successor) parts.set(idBytes(successor),36);
    return parts;
}

function validatorAPI(api) {
    return (op, input=empty) => {
        const ptr = api.reserve(input.length);
        new Uint8Array(api.memory.buffer,ptr,input.length).set(input);
        let len = api.step(op);
        if (op===6 || op===11 || op===30 || op===39 || op===42 || op===43 || op===51) {
            if (len) return new Uint8Array(api.memory.buffer,api.result(),len).slice();
            len=api.step(9);
        }
        const result = JSON.parse(decode.decode(new Uint8Array(api.memory.buffer,api.result(),len)));
        if (result?.error) throw Error(result.error);
        return result;
    };
}

function savePages(invoke) {
    invoke(29);
    return ()=>({part:invoke(30),hash:invoke(31)});
}

// Rebuild only the small committed tail. Each journal entry is checked again
// by the same header and delta verifier, ending at the saved successor ID.
async function recover(store, invoke, task) {
    const head = store.state.head;
    if (!head) return 0;
    const {base,row,successor} = head;
    const count = row.number-base.height;
    if (count<0 || count>=32 || (count && (!!base.successor !== !!successor)))
        throw Error("Inconsistent checkpoint journal");
    invoke(32,idBytes(base.hash));
    for await (const part of store.pages()) invoke(33,part);
    invoke(34);
    if (count && !successor) {
        for (let n=base.height+1;n<=row.number;n++)
            invoke(16,await store.read("journal",3,n));
        invoke(4);
    } else if (count) {
        const restored=invoke(8,pins(null,successor,row.number,base.successor));
        if (restored.id!==base.id) throw Error("Wrong checkpoint base");
        for (let n=base.height+1;n<=row.number;n++)
            invoke(1,await store.read("journal",1,n+1));
        for (let n=base.height+1;n<=row.number;n++)
            invoke(n===row.number?2:15,await store.read("journal",2,n));
        invoke(5);
    }
    const result=invoke(8,pins(null,task.tip,task.through,successor));
    if (result.height!==row.number || result.id!==row.id) throw Error("Checkpoint head mismatch");
    postMessage({progress:"restored",number:result.height,replayed:count});
    return count;
}

async function run({wasm,chain,tip,through,deltaOnly,transition=false,storage,session,starts,counts,resume,maxFrameBytes},store) {
    if (typeof transition!=="boolean" || (transition && (through!==1 || deltaOnly)))
        throw Error("Invalid claim validation mode");
    if (typeof deltaOnly !== "boolean") throw Error("Invalid delta-only setting");
    if (!Number.isInteger(through) || through < 1 || through > 0xffffffff) throw Error("Invalid delta boundary");
    const started = performance.now();
    const {instance} = await WebAssembly.instantiate(wasm, {
        pager: noPager,
        clock: { monotonic_ms: () => performance.now(), unix_ms: () => Date.now() }
    });
    const api = instance.exports;
    const invoke = validatorAPI(api);
    const rows = [];
    const task = {chain,tip,through,deltaOnly,transition};
    invoke(transition?14:0,pins(chain,tip,through));
    const saved = store?.status();
    if (!starts && !resume) starts=[3,2,through+1];
    const after = saved?.height ?? 1;
    const last = parseInt(tip.slice(0,8),16);
    if (resume && saved?.revision!==resume) throw Error("Saved progress changed. Reopen this chain.");
    if (after > (deltaOnly ? through : last)) throw Error("This target predates the saved head.");
    // A partial import may have authenticated a longer path than the
    // committed head. An extension must retain that known anchor too.
    const oldTip = saved?.target?.tip;
    const oldLast = oldTip && parseInt(oldTip.slice(0,8),16);
    if (oldLast>after+1 && (oldLast>last || (oldLast===last && oldTip!==tip)))
        throw Error("Target conflicts with the previously trusted head.");
    const replayed = store ? await recover(store,invoke,task) : 0;
    const restoreMs = after>1 ? performance.now()-started : 0;
    const ranges = store ? [
        [1,Math.max(3,after+(saved.successor?2:1)),through>1 && after<last ? last : 0],
        [2,after+1,through],
        [3,Math.max(through,after)+1,deltaOnly?0:last],
    ] : counts.map((count,i)=>[i+1,starts[i],starts[i]+count-1]);
    let importedBytes = 0;
    if (store && !resume && ranges.some(([,first,end])=>first<=end)) {
        await store.stage(task,ranges,async(op,n)=>{
            const offset = n-starts[op-1];
            if (offset<0 || offset>=counts[op-1]) throw Error("Incomplete saved-head continuation");
            const data=await frame(op,offset);
            importedBytes+=data.length;
            postMessage({progress:"saving",number:n});
            return data;
        },session);
        postMessage({progress:"staged",number:last});
    } else if (store && session && !resume) {
        await store.mutate({...store.state},()=>{},session);
    }
    const load = async (op,n) => {
        const data=store ? await store.read("inbox",op,n) : await frame(op,n-starts[op-1]);
        if (!data.length || data.length>maxFrameBytes) throw Error("Invalid frame size");
        return data;
    };
    let bytes=0, consumed=0;
    const successors=new Map();
    for (const [op,first,end] of ranges) {
        const name=["","header","delta","block"][op];
        for (let n=first; n<=end; n++) {
            const data=await load(op,n);
            bytes+=data.length;
            let row;
            try { row=invoke(op,data); }
            catch (err) { throw Error(name+" "+n+" — "+err.message); }
            if (op===1) {
                if (store) {
                    if (n===oldLast && row!==oldTip)
                        throw Error("Header chain omits the previously trusted head.");
                    successors.set(n,{id:row,size:data.length});
                    if (n===after+1) consumed+=data.length;
                }
            } else {
                rows.push(row);
                if (store && op===2) {
                    const next=successors.get(n+1);
                    // The first and last delta get a full snapshot. Bound
                    // catch-up work after a crash by both count and bytes.
                    const old=store.state.head;
                    const compact=!old?.successor || n===through || n-old.base.height>=32 ||
                        old.journalBytes+data.length+next.size>=8*1024*1024;
                    const final=deltaOnly && n===through;
                    if (final) invoke(5);
                    await store.commit(task,row,next.id,compact ? invoke(6) : null,
                        data,compact ? null : await load(1,n+1),final,consumed+data.length+next.size);
                    consumed=0;
                    await committed(store);
                }
            }
            postMessage({progress:name,number:n});
        }
    }
    const head=invoke(deltaOnly ? 5 : 4);
    // A signed suffix becomes durable only after execution has reached
    // the pinned tip. Until then the previous checkpoint remains current.
    if (store && rows.at(-1)?.kind==="executed") {
        await store.commit(task,rows.at(-1),null,invoke(6),null,null,true,0);
        await committed(store);
    }
    postMessage({head,rows,bytes,storage,importedBytes,restoreMs,replayed,
        restored:after>1?after:null,lastRow:store?.state.head?.row,saved:store?.status(),
        elapsedMs:performance.now()-started,memory:api.memory.buffer.byteLength});
}
self.onmessage = async ({data}) => {
    self.onmessage=null;
    let store;
    try {
        if (data.live) return await follow(data);
        if (data.storage==="durable") store=await NodeStore.open(data.chain,data.through===1,data.transition?"transition":"");
        await run(data,store);
    } catch (err) { postMessage({error:err.message}); }
    finally {
        store?.close();
        if (data.live) postMessage({stopped:true});
        self.close();
    }
};
