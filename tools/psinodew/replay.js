function unbase64(s) {
    if (Uint8Array.fromBase64) return Uint8Array.fromBase64(s);
    const bytes = atob(s);
    const buf = new Uint8Array(bytes.length);
    for (let i = 0; i < buf.length; i++) buf[i] = bytes.charCodeAt(i);
    return buf;
}

function samplePlan(name,mode,boundary,saved) {
    const { reference, files } = bundle.samples[name];
    return plan(reference.chainId,reference.blocks.at(-1).id,mode,
        key => files[key] && unbase64(files[key]),boundary,saved);
}

const validator = unbase64(bundle.wasm);
const replay = createReplayer(validator,bundle.worker);

function compare(result, reference, mode) {
    const expected = reference.blocks;
    const skipped = (result.restored || 1)-1;
    if (result.rows.length !== expected.length - skipped - (mode==="delta" ? 1 : 0)) throw Error("Unexpected number of blocks");
    const rows = result.rows.length ? result.rows : [result.lastRow];
    for (const row of rows) {
        const i = row.number - 2;
        const keys = ["number","id","nativeRoot","serviceRoot","rowCount","rowHash"];
        if (expected[i].delta != null) keys.push("deltaHash","deltaSize","deltaId");
        if (row.kind === "executed") {
            if (mode!=="transition") keys.push("proofTraces");
            if (row.claimsChecked!==(mode!=="transition")) throw Error("Wrong claim validation mode");
            const tx = expected[i].traces;
            if (tx.length !== row.traces.length || tx.some((t,j) =>
                t.id !== row.traces[j].id || t.hash !== row.traces[j].hash))
                throw Error("Native transaction mismatch at block " + row.number);
        }
        for (const key of keys) {
            if (expected[i][key] === undefined || JSON.stringify(expected[i][key]) !== JSON.stringify(row[key]))
                throw Error("Native comparison failed at block " + row.number + " for " + key);
        }
    }
    if (result.head.id !== expected[result.rows.length+skipped-1].id || result.head.anchor !== expected.at(-1).id)
        throw Error("Unexpected replay head");
}
