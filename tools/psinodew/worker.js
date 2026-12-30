"use strict";
// One worker per replay. No ambient chain, filesystem, network, or signing host.
const decode = new TextDecoder("utf-8", { fatal: true });
function idBytes(id) {
    if (typeof id !== "string" || !/^[0-9a-f]{64}$/i.test(id)) throw Error("Expected a 32-byte block ID");
    return Uint8Array.from(id.match(/../g), hex => parseInt(hex,16));
}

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

async function run({ wasm, chain, tip, through, deltaOnly, counts }) {
    if (typeof deltaOnly !== "boolean") throw Error("Invalid delta-only setting");
    const started = performance.now();
    const {instance} = await WebAssembly.instantiate(wasm, {
        clock: { monotonic_ms: () => performance.now(), unix_ms: () => Date.now() }
    });
    const api = instance.exports;
    const rows = [];
    let bytes = 0;
    function invoke(op, input) {
        const ptr = api.reserve(input.length);
        new Uint8Array(api.memory.buffer, ptr, input.length).set(input);
        const len = api.step(op);
        const result = JSON.parse(decode.decode(new Uint8Array(api.memory.buffer, api.result(), len)));
        if (result?.error) throw Error(result.error);
        return result;
    }
    if (!Number.isInteger(through) || through < 1 || through > 0xffffffff) throw Error("Invalid delta boundary");
    const pins = new Uint8Array(68);
    pins.set(idBytes(chain));
    pins.set(idBytes(tip),32);
    new DataView(pins.buffer).setUint32(64, through, true);
    invoke(0, pins);
    for (const [op,name] of [[1,"header"],[2,"delta"],[3,"block"]]) {
        for (let index=0; index<counts[op-1]; index++) {
            const data = await frame(op,index);
            bytes += data.length;
            const number = name === "header" ? index+3 : rows.length+2;
            let row;
            try {
                row = invoke(op, data);
            } catch (err) {
                throw Error(name + " " + number + " — " + err.message);
            }
            if (row) rows.push(row);
            postMessage({ progress: name, number });
        }
    }
    const head = invoke(deltaOnly ? 5 : 4, new Uint8Array());
    postMessage({ head, rows, bytes, elapsedMs: performance.now()-started, memory: api.memory.buffer.byteLength });
}
self.onmessage = ({data}) => {
    self.onmessage = null;
    run(data).catch(err=>postMessage({error:err.message})).finally(()=>self.close());
};
