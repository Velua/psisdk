import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,readFile,rm,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {setTimeout as delay} from "node:timers/promises";
import {prepareGate} from "./gate.mjs";

async function fixture(t) {
    const path=await mkdtemp(join(tmpdir(),"gate-"));
    t.after(()=>rm(path,{recursive:true,force:true}));
    const ready=await prepareGate(path);
    const response=ready({height:8,finalized:9,producers:["a"]},()=>true);
    let marker;
    for (let i=0;i<30 && !marker;i++) {
        await delay(10);
        marker=await readFile(join(path,"offline-ready"),"utf8").catch(()=>null);
    }
    assert.deepEqual(JSON.parse(marker),{height:8,finalized:9,producers:["a"]});
    await assert.rejects(prepareGate(path),/fresh gate/);
    return {path,response};
}
test("offline gate passes only the activated committee and height",async t=>{
    const {path,response}=await fixture(t);
    await writeFile(join(path,"go"),JSON.stringify({height:17,producers:["a","b"],other:"irrelevant"}));
    assert.deepEqual(await response,{height:17,producers:["a","b"]});
});
test("gate cannot replay a stale activation height",async t=>{
    const {path,response}=await fixture(t);
    await writeFile(join(path,"go"),JSON.stringify({height:9,producers:["b"]}));
    await assert.rejects(response,/activation height/);
});
test("producer failure stops the offline test",async t=>{
    const {path,response}=await fixture(t);
    await writeFile(join(path,"failed"),"test");
    await assert.rejects(response,/fixture failed/);
});
test("gate preserves the canonical proposal ID and checks its block number",async t=>{
    const {path,response}=await fixture(t);
    const marker={height:17,producers:["a","b"],proposalBlock:12,proposalId:"0000000c"+"2".repeat(56)};
    await writeFile(join(path,"go"),JSON.stringify(marker));
    assert.deepEqual(await response,marker);
    const second=await fixture(t);
    await writeFile(join(second.path,"go"),JSON.stringify({...marker,proposalBlock:13}));
    await assert.rejects(second.response,/strictly equal/);
});
