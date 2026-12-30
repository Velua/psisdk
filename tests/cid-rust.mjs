// Run from source with node --test tests/cid-rust.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { planProject, rustLibraries } from "../ide/app-kit.mjs";
import { readToml } from "../ide/app-plan.mjs";
import { folderHandle, subtree, verifyPackages } from "../ide/provider-packages.mjs";
import { nativeManifests } from "../ide/native-profile.mjs";
import { resolveUnits } from "../ide/cargo-driver.mjs";
import { serviceSchemas } from "../ide/cargo-schema.mjs";

const encode = value => new TextEncoder().encode(value);
const set = (files,path,text) => files.set(path,encode(text));
const pkg = (files,root,name,toml) => {
  set(files,root+"/Cargo.toml",'[package]\nname="'+name+'"\nversion="0.29.0"\n'+toml);
  set(files,root+"/src/lib.rs","// "+name);
};
const read = files => planProject({cargo:readToml},files,{app:{
  units:[{role:"service",language:"rust",source:"service"}],
}}).rust;
async function seal(files,roots) {
  const packages = {};
  for (const path of roots)
    packages[path]={publisher:"author",handle:await folderHandle(subtree(files,path))};
  set(files,"dependencies.lock",JSON.stringify({format:1,packages}));
  await verifyPackages(files);
}
async function fixture() {
  const files = new Map();
  pkg(files,"service","checkout",'[dependencies]\npay={package="pay-api",version="0.29",features=["receipts"]}');
  pkg(files,"libraries/pay-api","pay-api",[
    "[dependencies]",
    'entry={package="record",path="../record",optional=true,default-features=false}',
    "[features]",
    'receipts=["dep:entry","entry/names"]',
  ].join("\n"));
  pkg(files,"libraries/record","record",'[features]\ndefault=[]\nnames=[]');
  await seal(files,["libraries/pay-api","libraries/record"]);
  return files;
}
test("CID source crates bind aliases and activate transitive optional features", async () => {
  const files=await fixture(), units=read(files);
  assert.deepEqual(units.map(u=>u.name),["record","pay-api","checkout"]);
  assert.deepEqual(units[0].features,["names"]);
  assert.equal(units[0].pkgVersion,"0.29.0");
  assert.equal(units[2].requirements[0].label,"pay");
  assert.equal(units[2].requirements[0].package,"pay-api");
  assert.equal(units[2].requirements[0].local,true);
  set(files,"libraries/record/src/lib.rs","changed");
  await assert.rejects(verifyPackages(files),/CID mismatch/);
});
test("a CID source library cannot import consumer sources or substitute a competing package",async()=>{
  const files=await fixture();
  pkg(files,"other","pay-api","");
  pkg(files,"service","checkout",'[dependencies]\npay-api={path="../other"}');
  assert.throws(()=>read(files),/own pinned source/);
  pkg(files,"service","checkout",'[dependencies]\npay-api="*"');
  pkg(files,"libraries/pay-api","pay-api",'[dependencies]\ncheckout={path="../../service"}');
  assert.throws(()=>read(files),/own pinned source/);
  pkg(files,"libraries/pay-api","pay-api",'[lib]\npath="../../service/src/lib.rs"');
  assert.throws(()=>read(files),/versioned source library/);
  pkg(files,"libraries/pay-api","different","");
  assert.throws(()=>read(files),/does not match Cargo package/);
});
test("resolve a pinned version or fail before invoking rustc",async()=>{
  const files=await fixture();
  pkg(files,"service","checkout",'[dependencies]\npay_api="0.30"');
  assert.throws(()=>read(files),/requires 0.30/);
  pkg(files,"service","checkout",'[dependencies]\npay_api={version="=0.29.0",features=["unknown"]}');
  assert.throws(()=>read(files),/Unknown Cargo feature/);
  pkg(files,"service","checkout",'[dependencies]\npay_api="=0.29.0"');
  assert.deepEqual(read(files).map(u=>u.name),["pay-api","checkout"]);
  pkg(files,"libraries/pay_api","pay-api","");
  await seal(files,["libraries/pay-api","libraries/pay_api","libraries/record"]);
  assert.throws(()=>read(files),/Ambiguous source library/);
});
test("workspace builds use the same resolver without a prepared application recipe",async()=>{
  const {project,docs}=await nativeManifests("orchard");
  set(project,"app.toml",'account="orchard"\n[service]\n[query]\nsource="query-service"\n[plugin]');
  set(project,"orchard_package.rs","");
  const sdk = new Set();
  for(const [path,doc] of Object.entries(docs)){
    const entry=doc.lib.path.replace(/^(\.\.\/)+/,"");
    set(project,entry,"");
    for(const [name,value] of Object.entries(doc.dependencies))
      if (!value.path) sdk.add(name.replaceAll("-","_"));
  }
  const before = new TextDecoder().decode(project.get("client-plugin/Cargo.toml"));
  set(project,"client-plugin/Cargo.toml",before+'\nsend={package="pay-api",version="0.29"}');
  pkg(project,"libraries/pay-api","pay-api","");
  await seal(project,["libraries/pay-api"]);
  const graph = {version:1,target:"wasm32-wasip1",files:[...sdk].map(name=>({path:"/deps/lib"+name+".rlib"}))};
  const plan=await resolveUnits(project,graph);
  assert.equal(plan.size,6);
  assert.deepEqual(plan.get("pay-api").types,["rlib"]);
  assert.equal(plan.get("orchard-client-plugin").externs.send,"@pay-api");
  assert.deepEqual(serviceSchemas("orchard").externs,["psio","orchard_core","orchard_client_api","orchard","r_orchard"]);
  assert.match(serviceSchemas("orchard","fruit-proof").generator,/type Verify = fruit_proof::/);
  assert.throws(()=>serviceSchemas("orchard","../"),/validator/);
});
test("resolve exactly one prepared macro or library without app aliases",()=>{
  const macro="derive_shape-1234567890abcdef.wasm";
  const graph={files:[{path:"/deps/"+macro}]};
  const dep={label:"shape",package:"derive-shape",features:[]};
  assert.equal(rustLibraries(graph)(dep,"user"),macro);
  graph.files.push({path:"/deps/libderive_shape.rlib"});
  assert.throws(()=>rustLibraries(graph)(dep,"user"),/ambiguous/);
});
