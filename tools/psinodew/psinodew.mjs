import { NodeStore } from "./store.mjs";
// Callers supply trusted identifiers independently of the block source.
function plan(chain, tip, mode, read, boundary, saved) {
    if (![chain,tip].every(s => typeof s === "string" && /^[a-fA-F\d]{64}$/.test(s))) throw Error("Enter the chain ID and trusted head as 64 hex digits each.");
    const last = parseInt(tip.slice(0,8),16);
    if (last < 2 || !["full","delta","hybrid"].includes(mode)) throw Error("Invalid replay selection.");
    let through = mode === "full" ? 1 : last - 1;
    if (mode === "hybrid" && boundary !== undefined) through = boundary;
    if (mode !== "full" && (!Number.isInteger(through) || through < 2 || through >= last)) throw Error("Delta sync requires at least two blocks.");
    const after = saved?.height ?? 1;
    if (!Number.isSafeInteger(after) || after < 1 || after > last)
        throw Error("This trusted head predates the saved state.");
    const starts = [Math.max(3,after+(saved?.successor ? 2 : 1)), after+1, Math.max(through,after)+1];
    const files = (start, end, ext) => {
        const rows = [];
        for (let n=start; n<=end; n++) {
            const name = String(n).padStart(8,"0") + "." + ext;
            const data = read(name);
            if (!data) throw Error("Missing " + name);
            rows.push(data);
        }
        return rows;
    };
    return {
        chain:chain.toLowerCase(), tip:tip.toLowerCase(), through, starts, deltaOnly:mode === "delta",
        headers:mode === "full" ? [] : files(starts[0],last,"header"),
        deltas:files(starts[1],through,"delta"),
        blocks:mode === "delta" ? [] : files(starts[2],last,"pssz"),
    };
}


// The validator and worker are trusted SDK assets. Never load them from the input folder.
function createReplayer(validator, workerSource, {timeoutMs=300000, maxFrameBytes=128 << 20}={}) {
    if (!(validator instanceof Uint8Array) || typeof workerSource !== "string")
        throw new TypeError("Expected validator bytes and worker source");
    if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes<1 || !Number.isSafeInteger(timeoutMs) ||
        timeoutMs<1 || timeoutMs>2147483647) throw new RangeError("Invalid worker limits");
    function replay(plan, { signal, progress, session, storage="memory" } = {}) {
        if (!["memory","durable"].includes(storage)) throw Error("Unknown storage mode");
        return new Promise((resolve,reject) => {
            signal?.throwIfAborted();
            const url = URL.createObjectURL(new Blob([workerSource],{type:"text/javascript"}));
            let worker;
            try { worker = new Worker(url); } finally { URL.revokeObjectURL(url); }
            const abort = () => finish(null, "Replay cancelled");
            const timeout = setTimeout(()=>finish(null,"Replay exceeded the configured worker time limit"),timeoutMs);
            function finish(value, error) {
                clearTimeout(timeout);
                signal?.removeEventListener("abort",abort);
                worker.terminate();
                if (error) reject(Error(error)); else resolve(value);
            }
            signal?.addEventListener("abort",abort);
            worker.onerror = e => finish(null,e.message || "Could not start the replay worker");
            const series=[plan.headers,plan.deltas,plan.blocks];
            worker.onmessage = async ({data}) => {
                if (data.op) {
                    try {
                        const file=series[data.op-1][data.index];
                        const size=file instanceof Blob ? file.size : file.byteLength;
                        if (!Number.isSafeInteger(size) || size < 1 || size > maxFrameBytes)
                            throw Error("Replay input must be nonempty and within the configured frame size.");
                        if (file instanceof Blob) {
                            const bytes = new Uint8Array(await file.arrayBuffer());
                            worker.postMessage(bytes,[bytes.buffer]);
                        } else {
                            worker.postMessage(file);
                        }
                    } catch (e) { finish(null,e.message); }
                } else if (data.progress) {
                    try {
                        await progress?.(data);
                        if (data.progress==="commit") worker.postMessage("continue");
                    } catch(e) { finish(null,e.message); }
                }
                else finish(data,data.error);
            };
            const {chain,tip,through,deltaOnly,starts,resume} = plan;
            try { worker.postMessage({storage,session,chain,tip,through,deltaOnly,starts,resume,maxFrameBytes,counts:series.map(x=>x.length),wasm:validator}); }
            catch (e) { finish(null,e.message); }
        });
    }
    async function withStore(chain, mode, fn) {
        if (!["full","hybrid","delta"].includes(mode)) throw Error("Unknown replay mode");
        const db = await NodeStore.open(chain,mode==="full");
        try { return await fn(db); } finally { db.close(); }
    }
    replay.status = (chain,mode) => withStore(chain,mode,db=>db.status());
    replay.clear = (chain,mode) => withStore(chain,mode,db=>db.clear());
    replay.resume = async (chain,mode,options={}) => {
        const saved = await replay.status(chain,mode);
        const task = saved.pending || saved.target;
        if (!task) throw Error("No complete local import or saved head.");
        return replay({...task,headers:[],deltas:[],blocks:[],resume:saved.revision},
            {...options,storage:"durable"});
    };
    return replay;
}

export {plan,createReplayer};
