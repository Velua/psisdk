// Dedicated-worker imports. The scratch and durable pagers use separate files.
const noPager = Object.freeze({read:()=>-1, write:()=>-1, flush:()=>-1});

async function openPager(name) {
    if (typeof name!=="string" || !/^[\w.-]{1,200}$/.test(name) || name==="." || name==="..")
        throw Error("Invalid scratch file name");
    if (!globalThis.navigator?.storage?.getDirectory)
        throw new DOMException("OPFS unavailable","NotSupportedError");
    const root=await navigator.storage.getDirectory();
    const scratch=await root.getDirectoryHandle("psinodew-scratch",{create:true});
    const file=await scratch.getFileHandle(name,{create:true});
    if (!file.createSyncAccessHandle)
        throw new DOMException("Synchronous OPFS access unavailable","NotSupportedError");
    // The default readwrite handle is exclusive. Acquire it before clearing
    // any data left by an interrupted worker. Never share handles across tabs.
    const handle=await file.createSyncAccessHandle();
    try { handle.truncate(0); }
    catch (error) { handle.close(); throw error; }

    let memory, closed=false, error=null;
    function transfer(method,offset,ptr,len) {
        try {
            if (closed || !memory || !Number.isSafeInteger(offset) || offset<0 ||
                !Number.isInteger(len) || len<0 || len>0x7fffffff ||
                !Number.isSafeInteger(offset+len) || !Number.isInteger(ptr) ||
                ptr< -0x80000000 || ptr>0xffffffff) throw RangeError("Invalid OPFS transfer");
            // Wasm i32 pointers can be negative, and memory.grow detaches old views.
            const bytes=new Uint8Array(memory.buffer,ptr>>>0,len);
            for (let at=0;at<len;) {
                const n=handle[method](bytes.subarray(at),{at:offset+at});
                if (!Number.isInteger(n) || n<=0 || n>len-at)
                    throw Error("Incomplete OPFS "+method);
                at+=n;
            }
            return len;
        } catch (e) { error=e; return -1; }
    }
    return {
        imports:{
            read:(offset,ptr,len)=>transfer("read",offset,ptr,len),
            write:(offset,ptr,len)=>transfer("write",offset,ptr,len),
            flush(){
                try { handle.flush(); return 0; }
                catch (e) { error=e; return -1; }
            }
        },
        bind(api) {
            if (closed || memory || !(api?.memory instanceof WebAssembly.Memory))
                throw Error("Expected one validator memory per OPFS handle");
            memory=api.memory;
        },
        get error() { return error; },
        size:()=>handle.getSize(),
        close() {
            if (closed) return;
            closed=true;
            memory=null;
            try { handle.truncate(0); }
            finally { handle.close(); }
        }
    };
}

// A durable image belongs to one chain, policy and mode. Hold the pages file
// exclusively until both manifests have closed. Only a complete SHA-256-sealed
// manifest names a recoverable generation. Rust checks each loaded page against
// the corresponding tag in its authenticated image metadata.
async function openDurablePager(name,pageBytes) {
    const sizes=[16384,32768,65536,131072];
    if (typeof name!=="string" || !/^[\w.-]{1,200}$/.test(name) || name==="." || name==="..")
        throw Error("Invalid durable file name");
    if (!sizes.includes(pageBytes)) throw Error("Invalid durable page size");
    if (!globalThis.navigator?.storage?.getDirectory || !globalThis.crypto?.subtle)
        throw new DOMException("Durable OPFS unavailable","NotSupportedError");
    const root=await navigator.storage.getDirectory();
    const images=await root.getDirectoryHandle("psinodew-durable",{create:true});
    const dir=await images.getDirectoryHandle(name,{create:true});
    const handles=[];
    let closed=false, busy=false, uncertain=false, error=null, memory;
    async function acquire(key) {
        const file=await dir.getFileHandle(key,{create:true});
        if (!file.createSyncAccessHandle)
            throw new DOMException("Synchronous OPFS access unavailable","NotSupportedError");
        // Chromium can take two seconds to release a lock after a worker is
        // killed in a synchronous import. Retry the exclusive open only.
        for (const delay of [0,20,60,120,200,300,400,450,500,500]) {
            if (delay) await new Promise(resolve=>setTimeout(resolve,delay));
            try {
                const handle=await file.createSyncAccessHandle();
                handles.push(handle);
                return handle;
            } catch (e) {
                if (!["NoModificationAllowedError","InvalidStateError"].includes(e.name)) throw e;
            }
        }
        throw Error("OPFS database in use. Close the other sync window and retry.");
    }
    function close() {
        closed=true;
        memory=null;
        let failure;
        while (handles.length) {
            try { handles.pop().close(); }
            catch (e) { failure??=e; }
        }
        if (failure) throw failure;
    }
    function exact(file,method,offset,bytes) {
        for (let at=0;at<bytes.length;) {
            const n=file[method](bytes.subarray(at),{at:offset+at});
            if (!Number.isInteger(n) || n<=0 || n>bytes.length-at)
                throw Error("Incomplete durable OPFS "+method);
            at+=n;
        }
    }

    // Little-endian format: magic/version, page size, u64 generation, name
    // length, metadata length (0xffffffff means cleared), page count. Then
    // UTF-8 name, logical-to-physical u32 pairs, opaque metadata and digest.
    const magic=0x31574750, header=28, tag=32, cleared=0xffffffff;
    const owner=new TextEncoder().encode(name);
    const maxMeta=64<<20, maxPages=1<<23;
    const digest=async bytes=>new Uint8Array(await crypto.subtle.digest("SHA-256",bytes));
    async function encode(head) {
        const {width,generation,map,meta}=head;
        if (!Number.isSafeInteger(generation) || map.size>maxPages) throw Error("OPFS image limit");
        const bytes=new Uint8Array(header+owner.length+map.size*8+(meta?.length??0)+tag);
        const d=new DataView(bytes.buffer);
        d.setUint32(0,magic,true);
        d.setUint32(4,width,true);
        d.setBigUint64(8,BigInt(generation),true);
        d.setUint32(16,owner.length,true);
        d.setUint32(20,meta?.length??cleared,true);
        d.setUint32(24,map.size,true);
        bytes.set(owner,header);
        let pos=header+owner.length;
        for (const [logical,physical] of map) {
            d.setUint32(pos,logical,true);
            d.setUint32(pos+4,physical,true);
            pos+=8;
        }
        if (meta) bytes.set(meta,pos);
        bytes.set(await digest(bytes.subarray(0,-tag)),bytes.length-tag);
        head.length=bytes.length;
        return bytes;
    }
    let openBytes=0;
    async function decodeHead(file,index) {
        const length=file.getSize();
        if (!length) return null;
        if (length<header+tag || length>header+200+maxMeta+maxPages*8+tag) return false;
        const bytes=new Uint8Array(length);
        exact(file,"read",0,bytes);
        openBytes+=length;
        const sum=await digest(bytes.subarray(0,-tag));
        if (!sum.every((b,i)=>b===bytes[length-tag+i])) return false;
        const d=new DataView(bytes.buffer);
        const width=d.getUint32(4,true), generation=Number(d.getBigUint64(8,true));
        const n=d.getUint32(16,true), m=d.getUint32(20,true), count=d.getUint32(24,true);
        if (d.getUint32(0,true)!==magic || !sizes.includes(width) ||
            !Number.isSafeInteger(generation) || generation%2!==index ||
            n!==owner.length || !owner.every((v,i)=>v===bytes[header+i]) ||
            (m===cleared ? count!==0 : m>maxMeta || !generation) || count>maxPages ||
            header+n+count*8+(m===cleared?0:m)+tag!==length)
            throw Error("Invalid durable OPFS manifest or owner");
        const map=new Map(), seen=new Set();
        let pos=header+n;
        for (let i=0;i<count;i++,pos+=8) {
            const logical=d.getUint32(pos,true), physical=d.getUint32(pos+4,true);
            if (map.has(logical) || seen.has(physical) || logical*width>=32*2**40 ||
                physical>=3*maxPages) throw Error("Invalid durable OPFS page map");
            map.set(logical,physical);
            seen.add(physical);
        }
        return {width,generation,map,meta:m===cleared?null:bytes.slice(pos,pos+m),length};
    }

    let pages,heads,active,previous;
    const staged=new Map(), occupied=new Set();
    let next=0, pending=false;
    const emptyHead=generation=>({generation,width:pageBytes,meta:null,map:new Map()});
    // Pin both published generations, even during speculative imports.
    // A slot unique to an older generation becomes reusable on the next
    // commit. Repeated writes to a staged page reuse its private slot.
    function reset() {
        staged.clear();
        occupied.clear();
        for (const h of [active,previous]) if (h)
            for (const slot of h.map.values()) occupied.add(slot);
        next=0;
        pending=false;
        error=null;
    }
    function ready() {
        if (closed || busy || uncertain) throw Error("Durable pager closed, busy or requires reopen");
    }
    function flush() {
        if (pending) { pages.flush(); pending=false; }
    }
    function transfer(method,offset,ptr,len) {
        try {
            ready();
            if (error) throw error;
            if (!memory || !Number.isSafeInteger(offset) || offset<0 || offset>=32*2**40 ||
                offset%active.width || len!==active.width || !Number.isInteger(ptr) ||
                ptr< -0x80000000 || ptr>0xffffffff)
                throw RangeError("Expected an aligned durable OPFS page");
            const bytes=new Uint8Array(memory.buffer,ptr>>>0,len);
            const logical=offset/len;
            let slot=staged.get(logical);
            if (method==="write") {
                if (slot===undefined) {
                    if (staged.size>=maxPages) throw Error("OPFS image limit");
                    while (occupied.has(next)) next++;
                    slot=next++;
                    staged.set(logical,slot);
                }
                pending=true;
            } else {
                slot??=active.map.get(logical);
                if (slot===undefined) throw Error("Missing durable OPFS page");
            }
            exact(pages,method,slot*len,bytes);
            return len;
        } catch (e) { error=e; return -1; }
    }
    function selectPages(livePages) {
        if (livePages===undefined) {
            const map=new Map(active.map);
            for (const [logical,slot] of staged) map.set(logical,slot);
            return map;
        }
        if (!(livePages instanceof Uint32Array) || livePages.length>maxPages)
            throw TypeError("Expected a live OPFS page list");
        const map=new Map();
        for (const logical of livePages) {
            const physical=staged.get(logical)??active.map.get(logical);
            if (physical===undefined || map.has(logical)) throw Error("Missing or repeated live OPFS page");
            map.set(logical,physical);
        }
        return map;
    }
    async function publish(head) {
        busy=true;
        try {
            const image=await encode(head);
            if (closed) throw Error("Durable pager closed");
            if (head.meta!==null) {
                if (error) throw error;
                flush();
            }
            // Only now may we replace the older manifest. The current one
            // remains untouched even if this write is interrupted mid-byte.
            const target=heads[head.generation%2];
            try {
                target.truncate(0);
                exact(target,"write",0,image);
                target.flush();
            } catch (e) {
                // A failed final flush may have left a complete candidate.
                // Invalidate it before reusing any of its slots. If that also
                // fails, require a fresh open to settle the outcome.
                try { target.truncate(0); target.flush(); previous=null; }
                catch { uncertain=true; }
                throw e;
            }
            previous=head.meta===null ? null : active;
            active=head;
            reset();
            if (head.meta===null) {
                // The cleared generation is durable before destroying data.
                const old=heads[1-head.generation%2];
                old.truncate(0);
                old.flush();
                pages.truncate(0);
                pages.flush();
            }
            return active.generation;
        } catch (e) { error=e; throw e; }
        finally { busy=false; }
    }
    try {
        pages=await acquire("pages");
        heads=[await acquire("head0"),await acquire("head1")];
        const a=await decodeHead(heads[0],0), b=await decodeHead(heads[1],1);
        if (!a && !b) {
            // Seal an empty predecessor before allowing speculative pages.
            // If the very first open itself died during this write, accept
            // only an exact prefix of the empty seal with no other data.
            active=emptyHead(0);
            const seal=await encode(active);
            const prior=heads[0].getSize();
            if (b===false || pages.getSize() || prior>=seal.length)
                throw Error("No intact durable OPFS manifest");
            if (prior) {
                const prefix=new Uint8Array(prior);
                exact(heads[0],"read",0,prefix);
                openBytes+=prior;
                if (!prefix.every((byte,i)=>byte===seal[i]))
                    throw Error("No intact durable OPFS manifest");
            }
            exact(heads[0],"write",0,seal);
            heads[0].flush();
        } else {
            active=a && (!b || a.generation>b.generation) ? a : b;
            previous=active===a?b:a;
            if (previous && active.generation!==previous.generation+1)
                throw Error("Inconsistent durable OPFS generations");
            if (active.meta===null) {
                active.width=pageBytes;
                previous=null;
            } else {
                if (previous?.meta && active.width!==previous.width)
                    throw Error("Inconsistent durable OPFS page sizes");
                const size=pages.getSize();
                for (const slot of active.map.values())
                    if ((slot+1)*active.width>size) throw Error("Truncated durable OPFS data");
            }
        }
        reset();
    } catch (e) { close(); throw e; }
    return {
        imports:{
            read:(offset,ptr,len)=>transfer("read",offset,ptr,len),
            write:(offset,ptr,len)=>transfer("write",offset,ptr,len),
            flush(){
                try { ready(); if (error) throw error; flush(); return 0; }
                catch (e) { error=e; return -1; }
            }
        },
        bind(api) {
            ready();
            if (memory || !(api?.memory instanceof WebAssembly.Memory))
                throw Error("Expected one validator memory per durable pager");
            memory=api.memory;
        },
        size:()=>pages.getSize(),
        get error() { return error; },
        get pageBytes() { return active.width; },
        get generation() { return active.generation; },
        get metadata() { return active.meta?.slice()??null; },
        get previousGeneration() { return previous?.meta ? previous.generation : null; },
        get manifestBytes() { return active.length; },
        get totalBytes() { return pages.getSize()+heads[0].getSize()+heads[1].getSize(); },
        openBytes,
        async commit(meta,livePages) {
            ready();
            if (error) throw error;
            if (!(meta instanceof Uint8Array) || meta.length>maxMeta)
                throw TypeError("Expected at most 64 MiB of OPFS metadata");
            return publish({generation:active.generation+1,width:active.width,
                meta:new Uint8Array(meta),map:selectPages(livePages)});
        },
        rollback() { ready(); reset(); },
        // Explicit opt-in only, after the caller has independently rejected
        // a page in the current generation. Never roll back on a read error.
        recoverPrevious(expectedGeneration) {
            ready();
            if (active.generation!==expectedGeneration || !previous?.meta)
                throw Error("No matching previous durable OPFS generation");
            const size=pages.getSize();
            for (const slot of previous.map.values())
                if ((slot+1)*previous.width>size) throw Error("Truncated previous durable OPFS data");
            const target=heads[active.generation%2];
            try { target.truncate(0); target.flush(); }
            catch (e) { uncertain=true; error=e; throw e; }
            active=previous;
            previous=null;
            reset();
            memory=null;
            return active.generation;
        },
        async clear() { ready(); return publish(emptyHead(active.generation+1)); },
        close
    };
}

export { openPager, openDurablePager, noPager };
