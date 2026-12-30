// node --test tests/cpp-units.mjs
import assert from "node:assert/strict";
import {test} from "node:test";
import {createHash} from "node:crypto";
import {prepareUnitCpp} from "../ide/unit-cpp.mjs";
import {folderHandle,materialize} from "../ide/provider-packages.mjs";

const bytes=t=>new TextEncoder().encode(t);
const json=t=>bytes(JSON.stringify(t));
const pins={"clang.wasm":"1".repeat(64),"wasm-ld.wasm":"2".repeat(64),"service.pack":"3".repeat(64)};
const read=async name=>{
  assert.equal(name,"sdk/cargo/psidk.json");
  return json(pins);
};
const mount="inputs/fresh";
const targets={
  fresh:{role:"service",type:"Sample::Store",header:"sample/Store.hpp",schema:{service:"fresh",actions:{init:{}}}},
  "fresh+1":{role:"query",type:"Sample::Read",header:"sample/Read.hpp",schema:{service:"fresh+1",actions:{serveSys:{}}}}
};
async function source(account="fresh"){
  const tree=new Map([
    ["include/sample/Store.hpp",bytes("namespace Sample { class Store; }")],
    ["include/sample/Read.hpp",bytes("namespace Sample { class Read; }")],
  ]);
  const headers=Object.fromEntries([...tree].map(([name,b])=>[name,createHash("sha256").update(b).digest("hex")]));
  tree.set("cpp-targets.json",json({format:1,pins,targets,headers}));
  return materialize(new Map([
    ["dependencies.lock",json({format:1,packages:{[mount]:{publisher:"fresh",handle:await folderHandle(tree)}}})],
    ["app.toml",bytes('account = "'+account+'"\n[service]\nsource="services/Store.cpp"\n'+
      '[query]\nsource="services/Read.cpp"\n[plugin]\nsource="client-plugin"\n')],
    ["client-plugin/Cargo.toml",bytes('[package]\nname="test-plugin"\nversion="1.0.0"\n')],
    ["client-plugin/src/lib.rs",bytes("// sample")],
    ["services/Store.cpp",bytes("PSIBASE_DISPATCH(Sample::Store)")],
    ["services/Read.cpp",bytes("PSIBASE_DISPATCH(Sample::Read)")],
    ["services/Rpc.cpp",bytes("// shared implementation")],
    ["native/tools/main.cpp",bytes("// excluded")],
  ]),async()=>tree);
}
test("any prepared C++ pair uses provider headers and excludes unrelated native code",async()=>{
  const p=await source();
  const {inputs,units}=await prepareUnitCpp(p,read);
  assert.deepEqual([...inputs.keys()],["inputs/fresh/include/sample/Store.hpp","inputs/fresh/include/sample/Read.hpp",
    "services/Store.cpp","services/Read.cpp","services/Rpc.cpp"]);
  assert.equal(units[0].file,"server/fresh.wasm");
  assert.equal(units[0].info.server,"fresh+1");
  assert.equal(units[1].file,"server/fresh-query.wasm");
  assert.equal(units[1].info.server,null);
  assert(units[1].info.schema.actions.serveSys);
  assert(new TextDecoder().decode(inputs.get("services/Store.cpp")).startsWith("#include <sample/Store.hpp>"));
  assert.equal(new TextDecoder().decode(p.get("services/Store.cpp")),"PSIBASE_DISPATCH(Sample::Store)");
});
test("reject compiler, platform and reflected header drift",async()=>{
  const p=await source();
  for(const key of Object.keys(pins))
    await assert.rejects(prepareUnitCpp(p,async()=>json({...pins,[key]:"0".repeat(64)})),/matching compiler/);
  p.set("inputs/fresh/include/sample/Read.hpp",bytes("changed"));
  await assert.rejects(prepareUnitCpp(p,read),/stale reflected/);
});
test("the optional project ABI is a check only",async()=>{
  const p=await source();
  const info={flags:[],server:"fresh+1",schema:structuredClone(targets.fresh.schema)};
  p.set("services/Store.json",json(info));
  await prepareUnitCpp(p,read);
  delete info.schema.actions.init;
  p.set("services/Store.json",json(info));
  await assert.rejects(prepareUnitCpp(p,read),/reference ABI/);
});
test("reject an unknown account, substituted dispatcher, and stale reference header",async()=>{
  await assert.rejects(prepareUnitCpp(await source("example"),read),/inputs\/example\/cpp-targets/);
  const p=await source();
  p.set("services/Store.cpp",bytes("PSIBASE_DISPATCH(Sample::Read)"));
  await assert.rejects(prepareUnitCpp(p,read),/Expected PSIBASE_DISPATCH/);
  p.set("services/Store.cpp",bytes("#undef PSIBASE_DISPATCH\nPSIBASE_DISPATCH(Sample::Store)"));
  await assert.rejects(prepareUnitCpp(p,read),/override/);
  p.set("native/cpp/include/sample/Store.hpp",bytes("stale"));
  await assert.rejects(prepareUnitCpp(p,read),/Stale native header/);
});
