// Dedicated-worker imports. OPFS holds scratch pages for one validator only.
// Recovery always revalidates the committed IndexedDB checkpoint and journal.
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

export { openPager, noPager };
