// Live sessions use only this origin's read-only, length-framed PSSZ feed.
// Transport errors are retryable. Any validation error stops the session.
class Unavailable extends Error {}
class Pruned extends Unavailable {}
// A worker owns one live session and has at most one request in flight.
let stopping=false, download;
function liveRequest() {
    if (stopping) throw Error("Sync paused");
    return download=new AbortController();
}
async function receive(url, limit, absent=[]) {
    let response;
    const controller=liveRequest();
    const timer=setTimeout(()=>controller.abort(),20000);
    try {
        try {
            response=await fetch(url,{credentials:"omit",cache:"no-store",redirect:"error",
                mode:"same-origin",signal:controller.signal});
        } catch { throw new Unavailable("Waiting for a connection"); }
        if (absent.includes(response.status)) return null;
        if (response.status===410) throw new Pruned("Requested history unavailable");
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

// Only fall back on an explicit retention gap, never on invalid bytes.
// Work in short spans so recent data can return to inexpensive delta sync.
async function* stateFrames(base,deltaOnly,first,end,anchored) {
    if (!deltaOnly) return yield* frames(base,"blocks",first,end);
    let appliedDelta=false;
    while (first<=end) {
        try {
            for await (const [n,data] of frames(base,"delta",first,end)) {
                appliedDelta=true;
                yield [n,data,false];
            }
            return;
        } catch (err) {
            if (!(err instanceof Pruned) || appliedDelta) throw err;
            if (anchored && end-first<32) throw new Unavailable("Waiting for the next delta");
            const last=Math.min(first+31,end);
            for await (const [n,data] of frames(base,"blocks",first,last)) yield [n,data,true];
            first=last+1;
        }
    }
}

// Stream one authenticated directory, its IPFS leaves in file order,
// then the checkpoint block's own delta. HTTP boundaries have no meaning.
// A read can split a frame prefix, combine frames or end mid-record.
async function ingest(base,info,hint,invoke,report) {
    const controller=liveRequest();
    let timer, reader, pending=empty, bytes=0;
    function arm() {
        clearTimeout(timer);
        timer=setTimeout(()=>controller.abort(),20000);
    }
    async function pull() {
        let next;
        arm();
        try { next=await reader.read(); }
        catch { throw new Unavailable("Interrupted checkpoint download"); }
        finally { clearTimeout(timer); }
        if (next.done) return false;
        pending=next.value;
        return true;
    }
    async function fill(dest) {
        for (let offset=0;offset<dest.length;) {
            if (!pending.length && !await pull()) throw Error("Truncated checkpoint stream");
            const n=Math.min(dest.length-offset,pending.length);
            dest.set(pending.subarray(0,n),offset);
            pending=pending.subarray(n);
            offset+=n;
        }
        bytes+=dest.length;
        return dest;
    }
    try {
        arm();
        let response;
        try {
            response=await fetch(base+"stream/"+info.through,{credentials:"omit",cache:"no-store",
                redirect:"error",mode:"same-origin",signal:controller.signal});
        } catch { throw new Unavailable("Waiting for a connection"); }
        clearTimeout(timer);
        if ([410,413].includes(response.status)) return null;
        if (response.status!==200 || !response.body)
            throw new Unavailable("Checkpoint stream unavailable ("+response.status+")");
        reader=response.body.getReader();
        const prefix=new Uint8Array(5), length=new DataView(prefix.buffer);
        const leaf=1<<20, scratch=new Uint8Array(leaf+8);
        let chunks=0;
        await fill(prefix);
        const dir=length.getUint32(0,true)-1;
        if (prefix[4]!==3 || dir<=0 || dir>8<<20) throw Error("Invalid checkpoint directory length");
        invoke(24,await fill(new Uint8Array(dir)));
        for (;;) {
            await fill(prefix);
            let n=length.getUint32(0,true)-1;
            if (prefix[4]===1) {
                if (n<13 || n>1<<30) throw Error("Invalid checkpoint delta length");
                while (n>0) {
                    const count=Math.min(n,leaf);
                    invoke(26,await fill(scratch.subarray(0,count)));
                    n-=count;
                }
                if (pending.length || await pull()) throw Error("Trailing checkpoint bytes");
                return {...invoke(27),bytes,chunks};
            }
            if (prefix[4]!==4 || n<=8 || n>scratch.length) throw Error("Invalid checkpoint chunk");
            invoke(25,await fill(scratch.subarray(0,n)));
            if (++chunks===1 || chunks%8===0)
                report("checking",{phase:"set",at:info.through,hint,received:bytes});
        }
    } finally {
        clearTimeout(timer);
        controller.abort();
        reader?.releaseLock();
    }
}

// Joining a chain is distinct from advancing a saved checkpoint. Never
// deserialize a provider snapshot. The native verifier starts from pinned
// genesis, verifies the set attestation and imports the committed files.
async function bootstrap({chain,policy,base},invoke,hint,report) {
    let before=hint, bytes=0;
    for (let attempt=0;attempt<4 && before>2;attempt++) {
        report("checking",{phase:"proof",hint});
        const raw=await receive(base+"proof/"+before,32<<20,[404,410,413]);
        if (!raw) return null;
        const request=new Uint8Array(68+raw.length);
        request.set(pins(chain,policy,before));
        request.set(raw,68);
        bytes+=raw.length;
        const info=invoke(22,request);
        before=info.through;
        if (info.reveal>=hint || info.proven>hint) {
            invoke(18);
            continue;
        }
        report("checking",{phase:"set",at:before,hint});
        const first=await receive(base+"headers/"+(before+1)+"/1",32<<20);
        if (first.length<5 || new DataView(first.buffer).getUint32(0,true)!==first.length-4)
            throw Error("Expected one checkpoint successor");
        bytes+=first.length-4;
        const successor=first.subarray(4);
        invoke(23,successor);
        const imported=await ingest(base,info,hint,invoke,report);
        if (!imported) {
            invoke(18);
            continue;
        }
        bytes+=imported.bytes;
        if (imported.older) continue;
        return {through:before,first:successor,bytes,handoff:info.handoff,
            merged:{through:before,id:info.id,files:imported.files,chunks:imported.chunks,bytes:imported.bytes,
                reveal:info.reveal,
                revealId:info.revealId,proven:info.proven,changes:info.changes}};
    }
    return null;
}

async function advance(config,store,validator,hint,report) {
    const {invoke}=validator;
    const {chain,policy,mode,base}=config;
    const deltaOnly=mode==="delta", transition=mode==="transition";
    const previous=store.state.head;
    const initial=!previous && deltaOnly ? await bootstrap(config,invoke,hint,report) : null;
    const after=previous?.row.number ?? initial?.through ?? 1;
    const anchor=previous?.task.proof.id ?? chain;
    const oldFinal=previous?.task.proof.height ?? initial?.merged.reveal ?? 1;
    if (hint<oldFinal) throw Error("Provider is behind the verified head. Saved state retained.");
    if (hint<=oldFinal || hint<3) return false;

    // Under BFT the header's commitNum alone proves nothing. Verify the
    // full ancestry and all producer transitions even if the provider has
    // pruned older, nonessential certificates. Only a verified prefix can
    // become the target for the state engine.
    const trust=new Uint8Array(96);
    trust.set(idBytes(chain)); trust.set(idBytes(policy),32); trust.set(idBytes(anchor),64);
    // Range validation still verifies every hash link. Native execution
    // independently checks each block signature in both replay modes.
    const headers=new Map();
    let bytes=initial?.bytes??0,retained=0,target=after;
    if (initial) {
        // The set loader started a verifier bound to the reveal block.
        // Authenticate the same successor used to prove the checkpoint.
        headers.set(++target,invoke(11,initial.first));
    } else invoke(21,trust);
    for (;;) {
        const first=target+1;
        // Amortize finality and checkpoint costs across multiple wire
        // requests. Keep execution batches small for interruption recovery.
        target=Math.min(hint,target+(deltaOnly?2048:320));
        for await (const [n,signed] of frames(base,"headers",first,target)) {
            const stripped=invoke(11,signed);
            if (deltaOnly && n>after+1) {
                retained+=stripped.length;
                if (retained>(32<<20)) throw Error("No usable checkpoint within 32 MiB of retained headers");
                headers.set(n,stripped);
            }
            bytes+=signed.length;
            if ((n-after)%32===0) report("checking",{phase:"headers",at:n,hint});
        }
        if (invoke(17)) break;
        if (target===hint) {
            invoke(18);
            return false;
        }
    }
    const proof=invoke(12);
    if (proof.witnessHeight>target || proof.witnessHeight<proof.height ||
        proof.chainId!==chain || proof.policy!==policy ||
        proof.height>target || proof.height<=oldFinal || proof.height<3) throw Error("Unexpected finality witness");
    const tip=proof.id, through=deltaOnly?proof.height-1:1;
    const end=deltaOnly?through:proof.height;
    const task={chain,tip,through,deltaOnly,transition,proof,
        handoff:proof.handoff??previous?.task.handoff??initial?.handoff,
        merged:previous?.task.merged??initial?.merged};
    if (initial) invoke(8,pins(null,tip,through));
    else if (!previous) invoke(transition?14:0,pins(chain,tip,through));
    else invoke(8,pins(null,tip,through,previous.successor));
    if (deltaOnly) {
        for (let n=after+(initial?1:2);n<=proof.height;n++) invoke(1,headers.get(n));
    }
    let compact=store.durable || !previous || end-previous.base.height>=32;
    let journalBytes=previous?.journalBytes ?? 0;
    const journal=[], rows=[];
    let rebuilt=0;
    for await (const [n,data,rebuild] of stateFrames(base,deltaOnly,after+1,end,!!task.merged)) {
        // Keep all rows for small batches. Long batches execute and validate
        // identically but compute state-wide diagnostic hashes only at the end.
        const inspect=end-after<=16 || n===end;
        // Never persist a signed block as a journaled delta.
        if (rebuild) { compact=true; rebuilt++; }
        const op=rebuild?(inspect?19:20):deltaOnly?(inspect?2:15):(inspect?3:16);
        const row=invoke(op,data);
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
        if ((n-after)%16===0) report("checking",{phase:rebuild?"rebuild":"state",at:n,hint});
    }
    const head=invoke(deltaOnly?5:4), row=rows.at(-1);
    if (head.anchor!==tip || head.id!==row.id || head.height!==end || row.number!==end)
        throw Error("Unconfirmed state transition");
    if (stopping) return false;
    // Detect failed evictions before publishing the next generation.
    validator.inspect(true);
    const snapshot=compact && !store.durable?savePages(invoke):null;
    task.verifiedAt=Date.now();
    await store.commit(task,row,deltaOnly?tip:null,snapshot,null,null,true,0,journal);
    validator.inspect();
    report(target===hint?"synced":"checking",
        {rows,bytes,hint,rebuilt,applied:end-after});
    return target<hint;
}

// File names have no consensus meaning. Reuse a bounded set of slots so a
// killed page cannot leave an ever-growing directory of orphaned scratch data.
async function workingFile() {
    for (let slot=0;slot<8;slot++) {
        try { return await openPager("live-"+slot); }
        catch (e) {
            if (!["NoModificationAllowedError","InvalidStateError"].includes(e.name)) throw e;
        }
    }
    throw Error("All OPFS workers are busy. Close another window or select IndexedDB only.");
}

async function liveValidator({wasm,durableName,backend="auto",pageBytes=64<<10,cacheBytes=32<<20}) {
    if (!["auto","opfs","indexeddb","memory"].includes(backend) ||
        ![16384,32768,65536,131072].includes(pageBytes) || ![8<<20,32<<20,64<<20,128<<20].includes(cacheBytes))
        throw Error("Invalid working storage settings");
    let file;
    const info={backend,fallback:false};
    if (backend==="auto" || backend==="opfs") {
        try {
            file=durableName ? await openDurablePager(durableName,pageBytes) : await workingFile();
            if (durableName) {
                info.durable=true;
                pageBytes=file.pageBytes;
            }
            info.backend="opfs";
        } catch (error) {
            if (backend!=="auto" || !["NotSupportedError","SecurityError","NotAllowedError"].includes(error.name))
                throw Error("Cannot open OPFS. Select IndexedDB only to retry. "+error.message);
            info.backend="indexeddb";
            info.fallback=true;
        }
    }
    try {
        const compiled=await WebAssembly.instantiate(wasm,{
            pager:file?.imports??noPager,
            clock:{monotonic_ms:()=>performance.now(),unix_ms:()=>Date.now()}
        });
        const api=(compiled.instance??compiled).exports;
        const invoke=validatorAPI(api);
        function inspect(flush=false) {
            if (file) {
                info.pager=invoke(flush?37:36);
                if (durableName) {
                    info.databaseBytes=file.totalBytes;
                    info.manifestBytes=file.manifestBytes;
                    info.generation=file.generation;
                } else info.scratchBytes=file.size();
            }
            info.memoryBytes=api.memory.buffer.byteLength;
        }
        if (file) {
            file.bind(api);
            const settings=new DataView(new ArrayBuffer(8));
            settings.setUint32(0,pageBytes,true);
            settings.setUint32(4,cacheBytes,true);
            invoke(35,new Uint8Array(settings.buffer));
        }
        inspect();
        return {info,invoke,inspect,file,api,close:()=>file?.close()};
    } catch (error) {
        file?.close();
        throw error;
    }
}

// Explicit test mode only. Keep a recoverable checkpoint for retries in this
// worker without reading, replacing or advancing the saved device history.
class MemoryStore {
    state={};
    close() {}
    pages() { return this.parts; }
    read(kind,op,n) { return this.entries.get(op+"/"+n); }
    commit(task,row,successor,snapshot,_delta,_header,_final,_consumed,journal) {
        const previous=this.state.head;
        let base=previous?.base, journalBytes=previous?.journalBytes??0;
        if (snapshot) {
            const parts=[];
            base={height:row.number,id:row.id,successor,bytes:0};
            do {
                const {part,hash}=snapshot();
                if (!part.length || base.bytes+part.length>1<<30) throw Error("Invalid snapshot size");
                parts.push(part);
                base.bytes+=part.length;
                base.hash=hash;
            } while (base.hash===null);
            this.parts=parts;
            this.entries=new Map();
            journalBytes=0;
        } else {
            for (const [op,n,bytes] of journal) {
                this.entries.set(op+"/"+n,bytes);
                journalBytes+=bytes.length;
            }
        }
        this.state={rev:row.number,head:{task,row,successor,base,journalBytes}};
    }
}

// The sealed OPFS manifest contains this finality record and the corresponding
// tree directory. A single publication advances both or neither. No delta log
// or linear-memory snapshot is required to reopen it.
class DurableStore {
    durable=true;
    state={};
    constructor(validator) {
        this.validator=validator;
        const meta=validator.file.metadata;
        if (!meta) return;
        if (meta.length<5) throw Error("Short OPFS checkpoint");
        const n=new DataView(meta.buffer,meta.byteOffset).getUint32(0,true);
        if (n>1<<20 || n>=meta.length-4) throw Error("Invalid OPFS finality record");
        this.record(JSON.parse(decode.decode(meta.subarray(4,4+n))));
        this.directory=meta.subarray(4+n);
    }
    close() {}
    record({task,row,successor}) {
        const {file}=this.validator;
        const base={height:row.number,id:row.id,successor,bytes:file.totalBytes};
        this.state={rev:file.generation,head:{task,row,successor,base,journalBytes:0}};
    }
    restore(prefetch) {
        const {task,row}=this.state.head;
        const {invoke,info}=this.validator;
        const r=invoke(prefetch?41:40,this.directory);
        this.directory=null;
        if (r.anchor!==task.tip || r.chain!==task.chain || r.through!==task.through ||
            r.transition!==task.transition || r.height!==row.number || r.id!==row.id)
            throw Error("OPFS tree and saved finality disagree");
        info.prefetched=r.prefetched;
    }
    async commit(task,row,successor) {
        const {file,invoke}=this.validator;
        const record={task,row,successor};
        const bytes=new TextEncoder().encode(JSON.stringify(record));
        if (bytes.length>1<<20) throw Error("Excessive finality metadata");
        const directory=invoke(39);
        const meta=new Uint8Array(4+bytes.length+directory.length);
        new DataView(meta.buffer).setUint32(0,bytes.length,true);
        meta.set(bytes,4);
        meta.set(directory,4+bytes.length);
        const pages=invoke(42);
        await file.commit(meta,new Uint32Array(pages.buffer,pages.byteOffset,pages.length/4));
        this.record(record);
    }
}

async function follow(config) {
    const {chain,mode,policy,base}=config;
    if (!["full","transition","delta"].includes(mode) || !/^[0-9a-f]{64}$/.test(policy) ||
        new URL(base).origin!==self.location.origin) throw Error("Invalid live configuration");
    let store,validator,restored=null,delay=2000,wake,validated=false;
    // The optional Home host receives a capability only for a completed,
    // durable head. No call can run against a speculative partial batch.
    const requests=config.home ? homeRequests() : null;
    const memory=config.backend==="memory" ? new MemoryStore() : null;
    self.onmessage=({data,ports})=>{
        if (requests && data?.kind==="readHead") {
            requests.read(data.request,ports[0]);
            return;
        }
        if (data==="stop") {
            stopping=true;
            download?.abort();
        }
        if (data==="wake" || stopping) wake?.();
    };
    function report(state,extra={}) {
        const head=validated?store?.state.head:null;
        if (requests && head && validator && (state==="synced" || state==="restored"))
            requests.attach(validator.invoke,head);
        const row=head?.row, proof=head?.task.proof;
        postMessage({state,chain,policy,mode,restored,...validator?.info,height:row?.number??1,id:row?.id,
            serviceRoot:row?.serviceRoot,nativeRoot:row?.nativeRoot,
            finalized:proof?.height,finalId:proof?.id,witness:proof?.witnessHeight,
            witnessId:proof?.witnessId,consensus:proof?.consensus,
            signers:proof?.signers,required:proof?.required,producers:proof?.producers,
            nextProducers:proof?.nextProducers,nextSigners:proof?.nextSigners,
            nextRequired:proof?.nextRequired,nextConsensus:proof?.nextConsensus,
            handoff:head?.task.handoff,merged:head?.task.merged,
            verifiedAt:head?.task.verifiedAt,producer:proof?.producer,stored:(head?.base.bytes??0)+(head?.journalBytes??0),...extra});
    }
    try {
        while (!stopping) {
            let applying=false;
            try {
                if (!validator) {
                    validated=false;
                    store?.close();
                    const durableName="v1-"+chain+"-"+policy+"-"+mode;
                    validator=await liveValidator({...config,durableName});
                    const {invoke,info,file}=validator;
                    const legacy=()=>NodeStore.open(chain,mode!=="delta","live/"+policy+"/"+mode);
                    store=info.durable ? new DurableStore(validator) : memory??await legacy();
                    let migrating=false;
                    if (info.durable && !file.generation && self.indexedDB &&
                        (!indexedDB.databases || (await indexedDB.databases()).some(d=>d.name===NODE_DB))) {
                        const old=await legacy();
                        if (old.state.head) { store=old; migrating=true; }
                        else old.close();
                    }
                    const head=store.state.head;
                    if (head) {
                        const {task,row,successor}=head, proof=task.proof;
                        if (!proof || proof.id!==task.tip || proof.chainId!==chain || proof.policy!==policy ||
                            task.chain!==chain || task.transition!==(mode==="transition") ||
                            task.deltaOnly!==(mode==="delta") || proof.height!==row.number+(task.deltaOnly?1:0) ||
                            proof.id!==(task.deltaOnly?successor:row.id)) throw Error("Inconsistent saved finality");
                        if (store.durable) store.restore(config.prefetch===true);
                        else {
                            invoke(task.transition?14:0,pins(chain,task.tip,task.through));
                            await recover(store,invoke,task);
                            invoke(task.deltaOnly?5:4);
                            if (migrating) {
                                const next=new DurableStore(validator);
                                await next.commit(task,row,successor);
                                // Delete only after the verified OPFS commit and
                                // only if the old IndexedDB revision still matches.
                                try { await store.clear(); } catch { info.legacyRetained=true; }
                                store.close();
                                store=next;
                                info.migrated=true;
                            }
                        }
                        validator.inspect();
                        validated=true;
                        restored??=row.number;
                        report("restored");
                    } else { validated=true; report("checking"); }
                }
                // A test fork is pinned to the installed final revision. Never
                // advance or checkpoint the sandbox's speculative state.
                if (config.sandbox && requests && store.state.head) {
                    await new Promise(resolve=>{wake=resolve;});
                    continue;
                }
                const {height}=JSON.parse(decode.decode(await receive(base+"status",4096)));
                if (!Number.isSafeInteger(height) || height<2 || height>0xffffffff) throw Error("Invalid height hint");
                const previous=store.state.rev;
                requests?.detach();
                applying=true;
                const more=await advance(config,store,validator,height,report);
                delay=2000;
                requests?.attach(validator.invoke,store.state.head);
                if (more) continue;
                if (previous===store.state.rev) {
                    const hasHead=store.state.head;
                    const pending=height>(hasHead?.task.proof.height??1);
                    report(pending?"waiting":"synced",{hint:height,unchanged:true});
                }
            } catch (error) {
                if (stopping) return;
                if (!(error instanceof Unavailable)) {
                    const cause=validator?.file?.error;
                    report("error",{message:cause ? "OPFS transfer failed. "+cause.message : error.message});
                    return;
                }
                // A network interruption may have occurred midway through
                // applying a batch. Never resume that speculative instance.
                report("offline",{message:error.message});
                if (applying) {
                    validator.close();
                    validator=null;
                }
                delay=Math.min(15000,Math.round(delay*1.5));
            }
            if (stopping) return;
            await new Promise(resolve=>{
                const timer=setTimeout(resolve,delay);
                wake=()=>{ clearTimeout(timer); resolve(); };
            });
            wake=null;
        }
    } finally { requests?.close(); store?.close(); validator?.close(); }
}
