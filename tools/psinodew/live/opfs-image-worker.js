// Test-only dedicated worker. Loaded exclusively by opfs-image-bench.mjs.
// The controller keeps the trusted image descriptor in RAM. Never read one
// from the OPFS profile or accept a raw memory image from a capture.
if (self.location.hostname!=="127.0.0.1" || self.location.protocol!=="http:" || !self.location.port)
    throw Error("This test must run on the disposable loopback server");
self.onmessage=async ({data})=>{
    self.onmessage=null;
    try { postMessage({result:await experiment(data)}); }
    catch (e) { postMessage({error:String(e)+"\n"+e.stack}); }
};
async function experiment({module,moduleHash,name,chainId,policy,consensus,heights,
                           pageBytes,cacheBytes,mode,ticket,direct}) {
    const now=()=>performance.now();
    const require=(ok,msg)=>{ if (!ok) throw Error(msg); };
    const sha=async bytes=>Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),
        n=>n.toString(16).padStart(2,"0")).join("");
    const filename=name+".image";
    const imageFile=async create=>{
        const root=await navigator.storage.getDirectory();
        const file=await root.getFileHandle(filename,{create});
        return file.createSyncAccessHandle();
    };
    function transfer(handle,method,bytes) {
        for (let pos=0;pos<bytes.length;) {
            const part=bytes.subarray(pos,pos+(4<<20));
            const n=handle[method](part,{at:pos});
            require(n>0 && n<=part.length,"Short image "+method);
            pos+=n;
        }
    }
    async function batch(path,n) {
        const data=await receive(path,32<<20);
        const view=new DataView(data.buffer);
        const result=[];
        for (let i=0;i<data.length;) {
            const len=view.getUint32(i,true);
            i+=4;
            require(len>0 && len<=data.length-i && result.length<n,"Invalid capture frame");
            result.push(data.subarray(i,i+len));
            i+=len;
        }
        require(result.length===n,"Missing captured frames");
        return result;
    }
    let file,api,call,calls=0,readBytes=0;
    const invoke=(...args)=>{ ++calls; return call(...args); };
    const stats=()=>({cache:invoke(36),wasmBytes:api.memory.buffer.byteLength});
    function head(height,anchor) {
        const h=invoke(5);
        require(h.height===height && h.anchor===anchor,"Unexpected verified head");
        return h;
    }
    // Validate a complete signed range. Keep root calculation out of the
    // five-delta timing by requesting diagnostics separately with op 38.
    function advance(headers,deltas,height,anchor) {
        if (anchor) {
            const trust=new Uint8Array(96);
            trust.set(idBytes(chainId));
            trust.set(idBytes(policy),32);
            trust.set(idBytes(anchor),64);
            invoke(21,trust);
        }
        const packed=headers.map(h=>invoke(11,h));
        require(invoke(17),"No finality witness");
        const proof=invoke(12);
        require(proof.chainId===chainId && proof.policy===policy && proof.height===height+1 &&
            proof.witnessHeight===proof.height && proof.consensus===consensus,"Wrong finality witness");
        invoke(8,pins(null,proof.id,height,anchor));
        for (let i=anchor?1:0;i<packed.length;i++) invoke(1,packed[i]);
        for (const delta of deltas) invoke(15,delta);
        return {...head(height,proof.id),consensus,voters:proof.signers,required:proof.required};
    }
    function check(h) {
        const start=now(), row=invoke(38), ms=now()-start;
        require(row.id===h.id && row.number===h.height,"Digest is from the wrong head");
        return {ms,state:{height:row.number,id:row.id,serviceRoot:row.serviceRoot,
            nativeRoot:row.nativeRoot,rowCount:row.rowCount,rowHash:row.rowHash}};
    }
    function snapshot() {
        const start=now(), next=savePages(invoke);
        let digest,bytes=0,parts=0;
        do {
            const {part,hash}=next();
            bytes+=part.length;
            parts++;
            digest=hash;
        } while (!digest);
        return {ms:now()-start,bytes,parts,digest};
    }
    async function persist(h,metadataHash) {
        const start=now();
        const src=new Uint8Array(api.memory.buffer);
        const digest=await sha(src);
        const hashed=now();
        const handle=await imageFile(true);
        try {
            require(handle.getSize()===0,"Refusing to replace an image");
            transfer(handle,"write",src);
            handle.flush();
            require(handle.getSize()===src.length,"Incomplete memory image");
        } finally { handle.close(); }
        const end=now();
        return {digest,metadataHash,ticket:{name,moduleHash,chainId,policy,cacheBytes,pageBytes,
                    generation:file.generation,metadataHash,head:h,digest,bytes:src.length},
            saveMs:end-start,hashMs:hashed-start,writeMs:end-hashed,bytes:src.length};
    }
    // Read into a temporary host allocation. No saved byte reaches the
    // instance before authentication against the controller's sealed copy.
    async function hydrate() {
        const start=now(), handle=await imageFile(false);
        let bytes;
        try {
            require(ticket.bytes===handle.getSize() && ticket.bytes>0 &&
                ticket.bytes<=1<<30 && ticket.bytes%65536===0,"Image size mismatch");
            if (mode==="tamper") {
                const first=new Uint8Array(1);
                transfer(handle,"read",first);
                first[0]^=1;
                transfer(handle,"write",first);
                handle.flush();
            }
            bytes=new Uint8Array(ticket.bytes);
            transfer(handle,"read",bytes);
        } finally { handle.close(); }
        const read=now();
        require(await sha(bytes)===ticket.digest,"Image digest mismatch");
        const hashed=now();
        const memory=api.memory;
        const extra=bytes.length-memory.buffer.byteLength;
        require(extra>=0,"Image smaller than initial memory");
        if (extra) memory.grow(extra/65536);
        new Uint8Array(memory.buffer).set(bytes);
        return {readMs:read-start,hashMs:hashed-read,hydrateMs:now()-hashed,imageBytes:bytes.length};
    }
    async function seed() {
        require(!file.metadata,"Expected an empty generation");
        const table=api.imageTable;
        const functions=table && Array.from({length:table.length},(_,i)=>table.get(i));
        const stack=api.imageStack?.value;
        const settings=new DataView(new ArrayBuffer(8));
        settings.setUint32(0,pageBytes,true);
        settings.setUint32(4,cacheBytes,true);
        invoke(35,new Uint8Array(settings.buffer));
        const proof=await receive("/proof.bin",32<<20);
        const request=new Uint8Array(proof.length+68);
        request.set(pins(chainId,policy,heights[0]+1));
        request.set(proof,68);
        const checkpoint=invoke(22,request);
        const count=heights[0]-checkpoint.through;
        const headers=await batch("/headers.bin",count+1);
        invoke(23,headers[0]);
        const merged=await ingest("/",checkpoint,heights[0]+1,invoke,()=>{});
        require(merged?.files>0,"Empty checkpoint");
        const h=advance(headers,await batch("/delta.bin",count),heights[0]);
        const initial=check(h);
        const start=now();
        const metadata=invoke(39);
        require(metadata.length>=117 && decode.decode(metadata.subarray(0,8))==="PSNWDB\x01\0",
            "Expected a durable validator");
        await file.commit(metadata);
        const commitMs=now()-start;
        // No further Wasm calls until the image is safely on disk.
        if (mode==="probe") {
            require(stack===16777216 && api.imageStack.value===stack,
                "Stack pointer did not return to its initial value");
            require(table.length===functions.length && functions.every((f,i)=>f===table.get(i)),
                "Mutable table needs explicit restore");
            return {stack,tableLength:table.length,unchanged:true,initial};
        }
        const metadataHash=await sha(metadata);
        require(await sha(file.metadata)===metadataHash,"Wrong committed metadata");
        const image=await persist(h,metadataHash);
        return {initial,h,checkpoint,merged,commitMs,image,manifestBytes:file.manifestBytes,
            metadataBytes:metadata.byteLength,generation:file.generation,fileBytes:file.size()};
    }

    // The module is compiled once in the controller and structured-cloned to
    // each new worker. Build a new binding even for a full linear image.
    const began=now();
    try {
        if (ticket) {
            require(ticket.moduleHash===moduleHash,"Module digest mismatch");
            require(ticket.name===name && ticket.chainId===chainId && ticket.policy===policy &&
                ticket.pageBytes===pageBytes && ticket.cacheBytes===cacheBytes,"Session mismatch");
        }
        file=await openDurablePager(name,pageBytes);
        const opened=now();
        // Image restore also reinstates old cumulative pager counters.
        // Measure actual page traffic from this instance independently.
        const pager={...file.imports,read(...args) {
            const n=file.imports.read(...args);
            if (n>0) readBytes+=n;
            return n;
        }};
        api=(await WebAssembly.instantiate(module,{pager,
            clock:{monotonic_ms:now,unix_ms:Date.now}})).exports;
        file.bind(api);
        call=validatorAPI(api);
        const bound=now();
        if (!ticket) {
            const saved=await seed();
            if (mode==="probe") return saved;
            return {...saved,...await followTail(saved.h)};
        }
        require(file.generation===ticket.generation && file.pageBytes===pageBytes,
            "Generation mismatch");
        const metadata=file.metadata;
        require(metadata && await sha(metadata)===ticket.metadataHash,"Metadata mismatch");
        const trusted=now();
        let load,openedHead;
        if (mode==="image" || mode==="tamper") {
            load=await hydrate();
            openedHead=head(heights[0],ticket.head.anchor);
        } else {
            require(mode==="cold" || mode==="hot","Unknown recovery mode");
            const settings=new DataView(new ArrayBuffer(8));
            settings.setUint32(0,pageBytes,true);
            settings.setUint32(4,cacheBytes,true);
            invoke(35,new Uint8Array(settings.buffer));
            openedHead=invoke(mode==="cold"?40:41,metadata);
            load={prefetched:openedHead.prefetched};
        }
        const ready=now();
        for (const k of ["id","height","anchor"])
            require(openedHead[k]===ticket.head[k],"Restored head mismatch");
        const loaded=stats();
        const pageReadBytes=readBytes;
        require(pageReadBytes===(mode==="image"?0:loaded.cache.readBytes),"Inconsistent reopen reads");
        const startup={ms:ready-began,openMs:opened-began,instantiateMs:bound-opened,
            metadataCheckMs:trusted-bound,restoreMs:ready-trusted,...load,
            manifestBytes:file.openBytes,pageReadBytes,bytes:file.openBytes+pageReadBytes+(load.imageBytes??0)};
        // A separate fresh instance isolates the first continuation from the
        // effects of walking the whole state. Verify its final roots as usual.
        if (direct) return {mode,startup,loaded,...await followTail(openedHead)};
        const initial=check(openedHead);
        const checked=stats();
        return {mode,startup,initial,loaded,checked,...await followTail(openedHead)};
    } catch (e) {
        if (calls===0 && ["Module digest mismatch","Generation mismatch","Image digest mismatch"].includes(e.message))
            return {rejected:e.message,calls};
        throw file?.error || e;
    } finally { await file?.close(); }

    async function followTail(h) {
        const [headers,deltas]=await Promise.all([
            batch("/more/headers.bin",6),batch("/more/delta.bin",5)]);
        const start=now();
        const next=advance(headers,deltas,heights[1],h.anchor);
        const advanceMs=now()-start;
        const final=check(next);
        const exported=snapshot();
        if (file.error) throw file.error;
        return {next,advanceMs,final,exported,finished:stats()};
    }
}
