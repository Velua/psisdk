// Offline tests. All public reads are simulated in this process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { githubLocation, githubReader } from "../ide/provider-github.mjs";
import { materialize, folderHandle } from "../ide/provider-packages.mjs";

const bytes = text => new TextEncoder().encode(text);
const encode = value => bytes(JSON.stringify(value));
const mount = "libraries/fresh";
const rev = "d".repeat(40);
const repo = "publisher/lib";
const prefix = "https://github.com/" + repo + "/tree/" + rev + "/";
const tree = new Map(Array.from({length:7},(_,i)=>["src/lib"+i+".rs",bytes("file"+i)]));
const pin = {publisher:"fresh",handle:await folderHandle(tree),revision:rev,locations:[prefix+mount]};
const thin = new Map([["dependencies.lock",encode({format:1,packages:{[mount]:pin}})]]);
const entries = [...tree].map(([file,data])=>({
  path:mount+"/"+file,mode:"100644",type:"blob",size:data.length,
  url:"https://remote.invalid/unused"
}));
const metadata = encode({truncated:false,tree:entries});

test("only allow a public link at the exact locked revision and export folder",()=>{
  assert.deepEqual(githubLocation(pin,mount),{owner:"publisher",repo:"lib",revision:rev});
  for (const url of [
    prefix+mount+"/sub", prefix+"inputs/other",prefix+mount+"?ref=main",
    prefix.replace("https:", "http:")+mount, prefix.replace("github.com","github.com.example")+mount,
    prefix.replace("publisher","publisher@evil.example")+mount,
    prefix.replace(rev,"main")+mount, prefix.replace(rev,"e".repeat(40))+mount,
  ]) assert.throws(()=>githubLocation({...pin,locations:[url]},mount),/pinned revision/);
  assert.throws(()=>githubLocation({...pin,revision:undefined},mount),/pinned revision/);
});
test("anonymous browser fetch constructs its own two HTTPS routes and verifies the Files CID",async t=>{
  const expected=new Map([
    ["https://api.github.com/repos/"+repo+"/git/trees/"+rev+"?recursive=1",metadata],
    ...[...tree].map(([name,data])=>["https://raw.githubusercontent.com/"+repo+"/"+rev+"/"+mount+"/"+name,data])
  ]);
  t.mock.method(globalThis,"fetch",async (url,options)=>{
    assert.equal(options.redirect,"error");
    assert.equal(options.credentials,"omit");
    assert.equal(options.referrerPolicy,"no-referrer");
    assert.equal(options.cache,"no-store");
    assert.equal(options.headers,undefined);
    assert.ok(expected.has(url),url);
    const response=new Response(expected.get(url));
    expected.delete(url);
    return response;
  });
  const full=await materialize(thin,githubReader());
  assert.equal(expected.size,0);
  for(const [name,data] of tree)assert.deepEqual(full.get(mount+"/"+name),data);
  assert.deepEqual(await materialize(full,githubReader()),full);
});
test("native batches are bounded and bad raw bytes leave the input untouched",async()=>{
  const calls=[];
  const reader=githubReader(async batch=>{
    calls.push(batch.length);
    return batch.map(req=>req.path?bytes("other"):metadata);
  });
  await assert.rejects(materialize(thin,reader),/CID mismatch/);
  assert.deepEqual(calls,[1,6,1]);
  assert.equal(thin.size,1);
});
test("links, submodules, duplicate names, unexpected sizes and incomplete trees fail before blob reads",async()=>{
  const first=entries[0];
  for (const listing of [
    {tree:entries,truncated:true},
    ...[
      [first,first], [{...first,mode:"120000"}],
      [{...first,type:"commit",mode:"160000"}],
      [{...first,path:"libraries",mode:"120000"}],
      [{...first,path:mount+"/../unrelated"}],
      [{...first,path:mount+"/foo?bar"}],
      [{...first,size:(64<<20)+1}],
    ].map(tree=>({tree,truncated:false}))
  ]){
    let requests=0;
    const reader=githubReader(async batch=>{
      requests+=batch.length;
      return [encode(listing)];
    });
    await assert.rejects(materialize(thin,reader));
    assert.equal(requests,1);
  }
});
test("anonymous reads reject redirected, failed and oversized responses",async t=>{
  const results=[
    {status:200,redirected:true},
    new Response(null,{status:403}),
    new Response(null,{headers:{"Content-Length":String((8<<20)+1)}}),
    new Response(new Uint8Array((8<<20)+1)),
  ];
  t.mock.method(globalThis,"fetch",async()=>results.shift());
  for(const reason of [/refused/,/refused/,/Oversized/,/Oversized/])
    await assert.rejects(materialize(thin,githubReader()),reason);
});
