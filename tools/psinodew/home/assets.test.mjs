import assert from "node:assert/strict";
import test from "node:test";
import {hydrateSites, serveSite, siteSettings} from "./assets.mjs";

globalThis.location={origin:"https://home.example.invalid"};
const empty="bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
const body="bafkreibdbwbvrxeorciljrmn523csexof4qdk6xjfjomqynzrzup4mnmwu";
const data="bafkreib2n2yhsdzzvsd4stzyk2zn2lc5cehgqelaejq2tkjd2o5shloiw4";
const csp="bafkreifhvmgy5y5perrb3ixjwej35dt54xdghisi5wsl6c2x24oaed6bqa";
const blocks=new Map([[empty,""],[body,"body"],[data,"data"],[csp,"default-src 'self'"]]);

function file(path,cid) {
    const bytes=blocks.get(cid).length;
    return {path,cid,bytes,encoding:"",chunks:[{cid,bytes}],type:"text/plain"};
}
const catalog={sites:{
    home:{cid:"home",files:[file("/index.html",body),file("/_csp",csp),file("/_spa",empty)]},
    tokens:{cid:"tokens",files:[file("/index.html",body),file("/common/runtime.js",body)]},
    "common-api":{cid:"common",files:[file("/common/runtime.js",data)]},
}};
function fixture() {
    const saved=new Map();
    const cache={
        async match(key){return saved.get(key)?.clone();},
        async put(key,res){saved.set(key,res);},
        async delete(key){return saved.delete(key);}
    };
    const calls=[];
    const fetchChunk=async cid=>{calls.push(cid);return new Response(blocks.get(cid));};
    return {saved,cache,calls,fetchChunk};
}

test("verify the content-addressed cache once for hydration and again on offline reads",async()=>{
    const {saved,cache,calls,fetchChunk}=fixture();
    const accounts=Object.keys(catalog.sites);
    await hydrateSites(catalog,accounts,{cache,fetchChunk});
    await hydrateSites(catalog,accounts,{cache,fetchChunk});
    assert.equal(calls.length,4);
    assert.equal(saved.size,4);
    assert.deepEqual(await siteSettings(catalog,"home",{cache}),{_csp:"default-src 'self'",_spa:""});
    const common=await serveSite(catalog,"tokens","/common/runtime.js?q",{cache});
    assert.equal(common.headers.get("X-Psinodew-Account"),"common-api");
    assert.equal(common.headers.get("X-Psinodew-CID"),data);
    assert.equal(await common.text(),"data");
    assert.equal(await (await serveSite(catalog,"home","/@tokens",{cache})).text(),"body");
    assert.equal((await serveSite(catalog,"home","/application-data",{cache,spa:false})).status,404);
    for(const path of ["/_csp","/_spa","/missing.html"]) {
        assert.equal((await serveSite(catalog,"home",path,{cache})).status,404);
    }
    for(const path of ["//bad","/%2e%2e","/a/%2f","/b%5cx","/foo/../","/%00","/%ab"]) {
        assert.equal((await serveSite(catalog,"home",path,{cache})).status,400);
    }
    await assert.rejects(hydrateSites(catalog,["missing"],{cache}),/Site unavailable/);
});

test("discard corrupted cached bytes, recover only from matching replacement bytes",async()=>{
    const {cache,saved,fetchChunk}=fixture();
    await hydrateSites(catalog,["tokens"],{cache,fetchChunk});
    const key=[...saved.keys()][0];
    saved.set(key,new Response("fake"));
    await assert.rejects(serveSite(catalog,"tokens","/",{cache}),/CID verification/);
    assert.equal(saved.size,0);
    await assert.rejects(serveSite(catalog,"tokens","/",{cache}),/Missing verified/);
    saved.set(key,new Response("fake"));
    assert.equal(await (await serveSite(catalog,"tokens","/",{cache,fetchChunk})).text(),"body");
});

test("refuse wrong, truncated, oversized, encoded and partial chunks without caching",async()=>{
    for (const response of [
        new Response("fake"),new Response("bod"),new Response("body!"),
        new Response("body",{headers:{"Content-Encoding":"br"}}),
        new Response("body",{status:206}),
    ]) {
        const {saved,cache}=fixture();
        await assert.rejects(hydrateSites(catalog,["tokens"],{cache,fetchChunk:async()=>response}),
            /CID verification|Oversize|Expected one raw/);
        assert.equal(saved.size,0);
    }
});
