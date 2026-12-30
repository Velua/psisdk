// PSI_EDITOR=/path/to/kit/ide node --test tests/interface-release.mjs
// Use the installed reader and PQL runtime. The adapter imports below mirror
// the mappings made by the SDK packer and the native isolate.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ide = process.env.PSI_EDITOR
  ? pathToFileURL(resolve(process.env.PSI_EDITOR) + "/")
  : new URL("../ide/", import.meta.url);
const unit = new URL("../units/network/unit-interfaces.mjs", import.meta.url);
const native = new URL("../native/src/project/deps.mjs", import.meta.url);
const codec = new URL("../native/src/network/codec.mjs", import.meta.url);
const hook = registerHooks({resolve(id, context, next) {
  if (context.parentURL === unit.href && id.startsWith("../"))
    return {shortCircuit:true, url:new URL(id.slice(3), ide).href};
  if ((context.parentURL === native.href || context.parentURL === codec.href) && id.startsWith("./"))
    return {shortCircuit:true, url:new URL(id, ide).href};
  return next(id,context);
}});
const {emitUnitInterfaces} = await import(unit);
const {dependencies} = await import(native);
const {network} = await import(codec);
hook.deregister();
const load = name => import(new URL(name,ide));
const {embedSchemas} = await load("schema.mjs");
const {exportInterface,providerContract} = await load("interface-project.mjs");
const {prepareDeployment} = await load("verify.mjs");
const {readServiceDocs} = await load("doc-reference.mjs");
const {generateDocs} = await load("schema-docs.mjs");

const text = str => new TextEncoder().encode(str);
const json = obj => text(JSON.stringify(obj));
const manifest = {account:"demo",code:{"server/demo.wasm":""}};
const modulePath = "server/demo.wasm", sidecar = "server/demo.schema.json";
const path = "interfaces/demo/";
const schema = {service:"demo",types:{types:[]},actions:{ping:{params:{value:{Object:{members:[]}}}}}};
const wrapped = json({flags:[],server:null,schema});
const wasm = embedSchemas(Uint8Array.of(0,97,115,109,1,0,0,0),
  new Map([["service.schema.json",wrapped]]));
const rust = text("/// @action ping\n/// @brief Check health.\nfn ping() {}\n");
const source = new Map([
  ["app.toml",text('account = "demo"\n[service]\nsource = "rust/demo"\n')],
  ["rust/demo/Cargo.toml",text('[package]\nname = "demo"\nversion = "0.1.0"\n')],
  ["rust/demo/src/lib.rs",rust],
  ["pside.lock",json({profile:"pside-units"})]
]);
const files = () => new Map([
  ["psibase.json",json(manifest)],[modulePath,wasm],[sidecar,json(schema)],
  ...[...source].map(([name,b])=>["source/"+name,b])
]);
const oldDocs = await generateDocs(wrapped,[{path:"rust/demo/src/lib.rs",language:"rust",data:rust}]);

test("Units publishes one sidecar and one document, with an exact detached export on demand", async()=>{
  const release=await emitUnitInterfaces(source,files());
  assert(!release.has(path+"service.schema.json"));
  assert(!release.has(path+"service.docs.json"));
  const docs = await readServiceDocs(release.get("schema/demo.docs.json"),release.get(sidecar));
  assert.equal(docs.actions.ping.description,"Check health.");
  const exported = await exportInterface(release,"demo");
  assert.deepEqual(exported.get("service.schema.json"),wrapped);
  assert.deepEqual(exported.get("service.docs.json"),oldDocs);
  assert.deepEqual(await providerContract(release,"demo"),wrapped);
  assert.deepEqual(await providerContract(exported,"demo"),wrapped);
  const tree = new Map([...release].map(([k,v])=>["project/"+k,v]));
  const out=await dependencies({action:"export",account:"demo",out:"folder"},tree);
  assert.deepEqual(out.files,exported);
  const report=await network({op:"inspect",account:"demo"},release);
  assert.equal(report.modules[0].name,modulePath);
});

test("a changed receipt, code map, module, sidecar or stale notes cannot authorize an export", async()=>{
  const release=await emitUnitInterfaces(source,files());
  for (const [name,bytes] of [
    ["psibase.json",json({...manifest,code:{[modulePath]:"+1"}})],
    [path+"interface.json",json({format:1,account:"demo",module:modulePath})],
    [modulePath,wasm.slice(0,-1)],
    [sidecar,json({...schema,actions:{}})],
    ["schema/demo.docs.json",oldDocs],
    [path+"service.schema.json",json(schema)],
    [path+"service.docs.json",text("stale")],
  ]) {
    const bad = new Map(release).set(name,bytes);
    await assert.rejects(exportInterface(bad,"demo"),/mapping|module|differs|Conflicting/);
  }
  const missing=files();
  missing.delete(sidecar);
  await assert.rejects(emitUnitInterfaces(source,missing),/Missing deployment schema/);
  assert(!missing.has(path+"interface.json"));
});

test("Cargo checks build aliases before dropping them, without changing the canonical live schema", async()=>{
  const cargo = () => new Map([...files(),["schema/demo.json",wrapped],["schema/demo.docs.json",oldDocs],
    ...["schema.bin","schema.graphql"].flatMap(leaf=>[
      ["client-plugin/api/"+leaf,text(leaf)],["schema/"+leaf,text(leaf)]])]);
  const release = cargo();
  await prepareDeployment(release,manifest);
  for (const leaf of ["schema.bin","schema.graphql"]) {
    assert(!release.has("client-plugin/api/"+leaf));
    assert.deepEqual(release.get("schema/"+leaf),text(leaf));
    const changed = cargo().set("client-plugin/api/"+leaf,text("different"));
    await assert.rejects(prepareDeployment(changed,manifest),/Live schema differs/);
  }
  await readServiceDocs(release.get("schema/demo.docs.json"),release.get(sidecar));
});
