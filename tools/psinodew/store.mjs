// Shared by the page (inspection/forget) and the validation worker (sole writer).
// One database per origin. Full execution and delta joins have distinct histories.
function idBytes(id) {
    if (typeof id !== "string" || !/^[0-9a-f]{64}$/i.test(id)) throw Error("Expected a 32-byte block ID");
    return Uint8Array.from(id.match(/../g), hex => parseInt(hex,16));
}
const CHUNK = 4 * 1024 * 1024;
function nodeKey(chain, full) {
    if (!/^00000002[0-9a-f]{56}$/i.test(chain)) throw Error("Expected a chain ID.");
    return chain.toLowerCase() + (full ? "/executed" : "/joined");
}
function requestValue(req) {
    return new Promise((resolve,reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}
function span(key, kind) {
    const p = [key, kind];
    return IDBKeyRange.bound(p, [...p, []]);
}
const NODE_DB = "psinodew-7bcb9f23";
const ACTIVE = "active-session";
class NodeStore {
    static async session(clear=false) {
        if (!self.indexedDB) return;
        if (indexedDB.databases && !(await indexedDB.databases()).some(d=>d.name===NODE_DB)) return;
        const db=await NodeStore.connect();
        try {
            if (!clear) return await requestValue(db.transaction("nodes").objectStore("nodes").get(ACTIVE));
            await new Promise((resolve,reject)=>{
                const tx=db.transaction("nodes","readwrite",{durability:"strict"});
                tx.objectStore("nodes").delete(ACTIVE);
                tx.onabort=()=>reject(tx.error);
                tx.oncomplete=resolve;
            });
        } finally { db.close(); }
    }
    static async open(chain, full, scope="") {
        if (!self.isSecureContext || !self.indexedDB || !self.crypto?.subtle)
            throw Error("Persistent replay requires IndexedDB on HTTPS or localhost.");
        if (scope && !/^(transition|live\/[a-f0-9]{64}\/(full|transition|delta))$/.test(scope))
            throw Error("Invalid validation scope");
        const root = nodeKey(chain, full);
        const key = scope ? chain.toLowerCase()+"/"+scope : root;
        const db = await NodeStore.connect();
        try {
            const state = await requestValue(db.transaction("nodes").objectStore("nodes").get(key));
            return new NodeStore(db,key,state || {});
        } catch (error) { db.close(); throw error; }
    }
    static async connect() {
        const request = indexedDB.open(NODE_DB,1);
        request.onupgradeneeded = () => {
            request.result.createObjectStore("nodes");
            request.result.createObjectStore("data");
        };
        const db = await requestValue(request);
        db.onversionchange = () => db.close();
        return db;
    }
    constructor(db,key,state) { this.db=db; this.key=key; this.state=state; }
    close() { this.db.close(); }
    status() {
        const {head, pending} = this.state;
        return {
            height:head?.row.number ?? 1, id:head?.row.id, successor:head?.successor,
            checkpoint:head?.base.height, checkpointBytes:head?.base.bytes ?? 0,
            journalBytes:head?.journalBytes ?? 0, pendingBytes:pending?.bytes ?? 0,
            pending:pending?.ready ? pending.task : null, staging:!!pending && !pending.ready,
            target:head?.task, revision:this.state.rev,
        };
    }
    // Do not await anything inside the callback. The compare and all range
    // deletions, inserts and head changes share a strict read/write transaction.
    mutate(next, write, session, stream) {
        return new Promise((resolve,reject) => {
            const tx = this.db.transaction(["nodes","data"],"readwrite",{durability:"strict"});
            const nodes = tx.objectStore("nodes");
            const check = nodes.get(this.key);
            let cause;
            const data = tx.objectStore("data");
            const protect = fn => () => {
                try { fn(); } catch (e) { cause=e; tx.abort(); }
            };
            const publish = () => {
                if (!next) {
                    nodes.delete(this.key);
                    const active=nodes.get(ACTIVE);
                    active.onsuccess=()=>{ if (active.result?.key===this.key) nodes.delete(ACTIVE); };
                } else {
                    next.rev = crypto.randomUUID();
                    nodes.put(next,this.key);
                    if (session) nodes.put({...session,key:this.key},ACTIVE);
                }
            };
            // Apply backpressure with IDB requests inside this transaction.
            // At most one snapshot write is outstanding. The old head and
            // all its pages survive an abort, a crash or a stale writer.
            const writePage = protect(()=>{
                const {part,hash}=stream();
                const base=next.head.base;
                if (!part.length || base.bytes+part.length>1<<30) throw Error("Invalid snapshot size");
                const put=data.put(part,[this.key,"snapshot",0,base.bytes]);
                base.bytes+=part.length;
                if (hash===null) put.onsuccess=writePage;
                else {
                    idBytes(hash);
                    base.hash=hash;
                    put.onsuccess=protect(publish);
                }
            });
            check.onsuccess = protect(()=>{
                if (check.result?.rev !== this.state.rev)
                    throw Error("Another window changed this chain. Reopen it to continue.");
                write(data,this.key);
                if (stream) writePage();
                else publish();
            });
            tx.onabort = () => {
                const error = cause || tx.error;
                reject(error?.name==="QuotaExceededError" ?
                    Error("Browser storage is full. Free space and resume from the last saved head.") :
                    error || Error("IndexedDB write aborted. Last committed head retained."));
            };
            tx.oncomplete = () => { this.state=next || {}; resolve(); };
        });
    }
    async clear() {
        await this.mutate(null,(data,k)=>data.delete(IDBKeyRange.bound([k],[k,[]])));
    }
    async read(kind, op, n) {
        const bytes = await requestValue(this.db.transaction("data").objectStore("data")
            .get([this.key,kind,op,n]));
        if (!(bytes instanceof Uint8Array)) throw Error("Missing local "+kind+" record "+n);
        return bytes;
    }
    // Staged input is *never* trusted. A crash while importing an incomplete
    // batch cannot publish that batch or disturb the last validated revision.
    async stage(task, ranges, read, session) {
        const pending = {task,ready:false,bytes:0};
        const head = this.state.head;
        await this.mutate({head,pending}, (d,k)=>d.delete(span(k,"inbox")));
        for (const [op,first,last] of ranges) {
            for (let n=first; n<=last; ++n) {
                const bytes = await read(op,n);
                await this.mutate({head,pending:{...pending,bytes:pending.bytes+bytes.length}},
                    (d,k)=>d.put(bytes,[k,"inbox",op,n]));
                pending.bytes += bytes.length;
            }
        }
        await this.mutate({head,pending:{...pending,ready:true}},()=>{},session);
    }
    async *pages() {
        const base = this.state.head.base;
        if (!Number.isSafeInteger(base.bytes) || base.bytes < 1 || base.bytes > (1<<30))
            throw Error("Invalid checkpoint size");
        for (let pos=0;pos<base.bytes;) {
            const part = await this.read("snapshot",0,pos);
            if (!part.length || part.length>base.bytes-pos) throw Error("Truncated checkpoint");
            pos+=part.length;
            yield part;
        }
    }
    async commit(task, row, successor, snapshot, delta, header, final, consumed, entries) {
        if (!snapshot && !entries) entries=[[1,row.number+1,header],[2,row.number,delta]];
        const old = this.state.head;
        const height = row.number;
        const stream=typeof snapshot==="function" ? snapshot : null;
        const base = stream ? {height,id:row.id,successor,bytes:0} : snapshot ? {
            height, id:row.id, successor, bytes:snapshot.length,
            hash:Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",snapshot)),
                b => b.toString(16).padStart(2,"0")).join("")
        } : old.base;
        const head = {task,row,successor,base,
            journalBytes:snapshot ? 0 : entries.reduce((size,[,,data])=>size+data.length,old.journalBytes)};
        const pending = final ? null : {...this.state.pending,bytes:this.state.pending.bytes-consumed};
        await this.mutate({head,pending}, (d,k)=>{
            if (snapshot) {
                d.delete(span(k,"snapshot"));
                d.delete(span(k,"journal"));
                if (!stream) for (let pos=0;pos<snapshot.length;pos+=CHUNK)
                    d.put(snapshot.slice(pos,pos+CHUNK),[k,"snapshot",0,pos]);
            } else {
                for (const [op,n,data] of entries) d.put(data,[k,"journal",op,n]);
            }
            if (final) d.delete(span(k,"inbox"));
            else {
                for (const op of [1,2])
                    d.delete(IDBKeyRange.bound([k,"inbox",op,0],[k,"inbox",op,height+(op===1?1:0)]));
            }
        },undefined,stream);
    }
}

export { NodeStore };
