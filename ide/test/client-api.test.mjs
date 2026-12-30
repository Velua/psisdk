import test from "node:test";
import assert from "node:assert/strict";
import { apiCatalog, apiSections } from "../account-api.mjs";
import { interfaceModules } from "../typed-interfaces.mjs";
import { consumer } from "./fixture-providers.mjs";
import { readLock } from "../interface-project.mjs";
import { parseGraphqlSchema } from "../sdk/pql/index.js";

const files = await consumer("pside");
const pins = readLock(files).packages;
const {clients:{accounts},issues} = await apiCatalog(files);
test("only advertise client APIs from the open project's verified exports",async()=>{
  assert.deepEqual(issues,[]);
  assert.deepEqual(Object.keys((await apiCatalog()).clients.accounts),[]);
  const names=Object.keys(pins).filter(path=>files.has(path+"/client-api.json")).map(path=>path.slice(5));
  assert.deepEqual(Object.keys(accounts).sort(),names.sort());
  const modules=await interfaceModules(files);
  for(const [name,entry] of Object.entries(accounts)){
    assert.equal(entry.handle,pins["deps/"+name].handle);
    assert.equal(entry.package,"@"+pins["deps/"+name].publisher);
    assert(entry.methods.length,name);
    assert.equal(new Set(entry.methods.map(m=>m.name)).size,entry.methods.length,name);
    assert.equal(entry.methods.some(m=>m.name==="login"),false);
    for (const type of entry.types) {
      assert(!type.name.startsWith("table."),type.name);
      assert(type.signature,type.name);
      assert.doesNotMatch(type.signature,/@\d+/);
    }
    assert.match(modules.get(name),/export interface Client/);
  }
});
test("client contracts preserve argument order, result types and generated declarations",async()=>{
  const method=(name,operation)=>accounts[name].methods.find(m=>m.name===operation);
  assert.deepEqual(method("github","authorize").args,[
    {name:"repo",type:"String"},{name:"write",type:"bool"}
  ]);
  assert.equal(method("github","authorize").result,"String");
  assert.deepEqual(method("git","sign_commit").args.map(m=>m.name),["repository","expected","payload"]);
  const modules=await interfaceModules(files);
  assert.match(modules.get("github"),/authorize\(repo: string, write: boolean\): Promise<string>/);
  assert.match(modules.get("git"),/payload: Uint8Array \| number\[\]/);
  const store=await apiCatalog(await consumer("appstore"));
  const ref=new Map(apiSections(store.index.accounts.appstore,store.clients.accounts.appstore));
  assert(ref.get("Client").some(method=>method.name==="app"));
  assert(ref.get("Actions").length);
});
test("a live-only export exposes exactly the locked fields without inventing client methods",async()=>{
  const {clients}=await apiCatalog(await consumer("tickets"));
  const tokens=clients.accounts.tokens;
  const fields=parseGraphqlSchema(tokens.sdl).definitions.find(t=>t.name==="Query").fields;
  assert.deepEqual(tokens.live.map(f=>f.name).sort(),fields.map(f=>f.name).sort());
  assert.deepEqual(tokens.methods,[]);
  assert(!clients.accounts.nft);
});
test("an altered API cannot supply types to IntelliSense or hide unrelated providers",async()=>{
  const bad=new Map(files);
  bad.set("deps/github/client-api.json",new TextEncoder().encode('{"methods":[]}'));
  const result=await apiCatalog(bad);
  assert.match(result.issues[0],/CID mismatch/);
  assert(!result.clients.accounts.github);
  assert.deepEqual(result.clients.accounts.git,accounts.git);
  await assert.rejects(interfaceModules(bad),/CID mismatch/);
});
