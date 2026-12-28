// Test exactly the prepared query packaged by Dev Store, without executing the app.
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
const { pqlQuery } = await import(pathToFileURL(process.env.PQL_SDK+"/pql-runtime.js"));
const source=fs.readFileSync("catalog.ts","utf8");
const artifact=source.match(/export const catalogArtifact\s*=\s*"([A-Za-z0-9+/=]+)"\s*;/);
assert.ok(artifact, "Missing prepared Dev Store query");
const query=pqlQuery(artifact[1]);
if (process.argv[2]==="encode"){
    fs.writeFileSync("query.bin",query.request({before:0}));
} else {
    for (const tag of ["initial","published","denied","removed"]){
        const reply=query.read(new Uint8Array(fs.readFileSync("answer-"+tag+".bin")));
        assert.equal(reply.kind,"data");
        assert.deepEqual(reply.errors,[]);
        const {editions,next}=reply.data.catalog;
        assert.equal(next,null);
        const hasRow = ["published","denied"].includes(tag);
        assert.equal(editions.length,hasRow?1:0);
        if (hasRow) {
            const r=editions[0];
            assert.equal(r.id,1);
            assert.equal(r.publisher.value,655149500968468480n /* alice */);
            assert.equal(r.project,"devstore");
            assert.equal(r.title,"Test catalog");
            assert.equal(r.summary,"Local fixture");
            assert.equal(r.repository,"gofractally/devstore");
            assert.equal(r.license,"MIT");
            assert.equal(r.version,"0.1");
            assert.equal(r.cid.byteLength,0);
            assert.deepEqual([...r.revision],new Array(20).fill(9));
            assert.deepEqual([...r.digest],new Array(32).fill(7));
        }
        console.log(tag,"editions",editions.length);
    }
}
