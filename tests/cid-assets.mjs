// Run with PSI_EDITOR=/path/to/kit/ide node --test tests/cid-assets.mjs.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { core } from "../ide/sdk-identity.mjs";
import { folderHandle, subtree } from "../ide/provider-packages.mjs";

// Link network/ to the same SDK modules used by the browser and native isolate.
const moduleURL = new URL("../units/network/unit-assets.mjs", import.meta.url);
const hook = registerHooks({resolve(id, ctx, next) {
  if (ctx.parentURL === moduleURL.href) {
    if (id === "./interface-compat.mjs") {
      // Both modules export the same SHA-256 primitive. The full schema
      // compatibility driver additionally needs the installed PQL codecs.
      const driver = process.env.PSI_EDITOR
        ? pathToFileURL(resolve(process.env.PSI_EDITOR,"interface-compat.mjs"))
        : new URL("../ide/self-assets.mjs",import.meta.url);
      return {shortCircuit:true, url:driver.href};
    }
    if (id.startsWith("../")) return {shortCircuit:true, url:new URL("../ide/"+id.slice(3),import.meta.url).href};
  }
  return next(id,ctx);
}});
const {resolveSiteAssets} = await import(moduleURL);
hook.deregister();

const text = value => new TextEncoder().encode(value);
const json = value => text(JSON.stringify(value));
const mount = "inputs/renderer";
const path = "site/lib.wasm";
const wasm = Uint8Array.of(0,97,115,109,1,0,0,0);
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
async function pin(project) {
  const handle = await folderHandle(subtree(project,mount));
  project.set("dependencies.lock",json({format:1,packages:{[mount]:{publisher:"viewer",handle}}}));
}
async function fixture(bytes=wasm,handle=core.handle(bytes)) {
  const hash = digest(bytes);
  const project = new Map([
    [mount+"/unit-assets.json",json({[handle]:{sha256:hash,bytes:bytes.length}})],
    [mount+"/"+hash,bytes],
  ]);
  await pin(project);
  const pages = new Map([[path+".handle",text(handle+"\n")]]);
  return {pages,project};
}
test("a page's asset must come from a verified input package",async()=>{
  const {pages,project}=await fixture();
  const allowed=await resolveSiteAssets(pages,project);
  assert.deepEqual([...allowed],[mount+"/"+digest(wasm)]);
  assert.deepEqual([...pages],[[path,wasm]]);
});
test("a changed or unpinned package fails before reading the asset index",async()=>{
  const {pages,project}=await fixture();
  project.set(mount+"/unit-assets.json",text("!"));
  await assert.rejects(resolveSiteAssets(pages,project),/CID mismatch/);
  project.delete("dependencies.lock");
  await assert.rejects(resolveSiteAssets(pages,project),/Pin inputs/);
});
test("a pinned index cannot substitute a different CID or invalid Wasm",async()=>{
  const invalid=text("other");
  const a=await fixture(wasm,core.handle(invalid)), b=await fixture(invalid);
  await assert.rejects(resolveSiteAssets(a.pages,a.project),/File handle mismatch/);
  await assert.rejects(resolveSiteAssets(b.pages,b.project),/Invalid runtime WebAssembly/);
});
test("a missing or conflicting asset leaves the page map unchanged",async()=>{
  const {pages,project}=await fixture();
  pages.set("site/missing.wasm.handle",text(core.handle(text("unavailable"))));
  const original=new Map(pages);
  await assert.rejects(resolveSiteAssets(pages,project),/No locked runtime asset/);
  assert.deepEqual(pages,original);
  pages.set(path,wasm);
  await assert.rejects(resolveSiteAssets(pages,project),/Conflicting runtime asset/);
});
test("the asset filename must match the content digest in its index",async()=>{
  const {pages,project}=await fixture();
  project.set(mount+"/"+digest(wasm),new Uint8Array(wasm.length));
  await pin(project);
  await assert.rejects(resolveSiteAssets(pages,project),/incorrect runtime asset/);
});
test("simulation inputs never become page assets and unlisted plugins fail", async () => {
  const root = "inputs/simulator";
  const p = new Map([[root+"/test-chain.wasm",wasm],["inputs/debugger/debug-service.wasm",wasm],
                     [root+"/supervisor.wasm",wasm],[root+"/live.lock",json({supervisor:{sha256:digest(wasm)}})]]);
  async function seal() {
    p.set("dependencies.lock",json({packages:{[root]:{publisher:"dev",handle:await folderHandle(subtree(p,root))},"inputs/debugger":{publisher:"dev",handle:await folderHandle(subtree(p,"inputs/debugger"))}}}));
  }
  await seal();
  const pages = new Map();
  assert.equal((await resolveSiteAssets(pages,p)).size,3);
  assert.equal(pages.size,0);
  p.set(root+"/unlisted.wasm",wasm);
  await seal();
  await assert.rejects(resolveSiteAssets(pages,p),/simulator|plugin|unsupported/i);
});

test("only the editor can carry embedded, independently verified simulator fixtures", async () => {
  const project = new Map();
  for (const root of ["ui/examples/a","templates/b","ui/templates/c"]) {
    project.set(root+"/app.toml",text('account = "demo"'));
    project.set(root+"/inputs/simulator/test-chain.wasm",wasm);
    project.set(root+"/inputs/simulator/extra.js",text("unused"));
    const handle = await folderHandle(subtree(project,root+"/inputs/simulator"));
    project.set(root+"/dependencies.lock",json({format:1, packages:{
      "inputs/simulator":{publisher:"fixture",handle}
    }}));
  }
  const pages = new Map();
  const options = {starters:true};
  assert.equal((await resolveSiteAssets(pages, project)).size,0);
  const allowed = await resolveSiteAssets(pages,project,options);
  assert.equal(allowed.size,3);
  for (const path of allowed) assert.ok(path.endsWith("/inputs/simulator/test-chain.wasm"));
  assert.equal(pages.size,0);
  const example = "ui/examples/a/";
  project.set(example+"inputs/simulator/test-chain.wasm",text("different"));
  await assert.rejects(resolveSiteAssets(pages,project,options),/CID mismatch/);
  project.delete(example+"dependencies.lock");
  await assert.rejects(resolveSiteAssets(pages,project,options),/Pin inputs/);
  project.delete(example+"app.toml");
  await assert.rejects(resolveSiteAssets(pages,project,options),/Missing embedded/);
});
