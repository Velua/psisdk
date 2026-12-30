// node --test tests/provider-source-roots.mjs
import assert from "node:assert/strict";
import {test} from "node:test";
import {checkSnapshot, folderHandle, materialize, packageEntries, thinProject, verifyPackages} from "../ide/provider-packages.mjs";
import {githubLocation} from "../ide/provider-github.mjs";

const bytes = value => new TextEncoder().encode(value);
const revision = "c".repeat(40);
async function fixture(mount, name) {
  const tree = new Map([[name,bytes("fixture")]]);
  const pin = {publisher:"provider",handle:await folderHandle(tree),revision,
    locations:["https://github.com/example/provider/tree/"+revision+"/"+mount]};
  const lock = {format:1,packages:{[mount]:pin}};
  const source = new Map([
    ["dependencies.lock",bytes(JSON.stringify(lock))],
    ["tests/suite.json",bytes('{"entry":"tests/run.ts"}')],
    ["ui/main.ts",bytes("export {}")],
  ]);
  return {tree, pin, source};
}

test("shared sources stay at their import paths and only pinned roots leave the source snapshot",async()=>{
  for(const [mount,name] of [
    ["ui/common","preferences.ts"], ["ui/psio","pssz.js"], ["ui/vendor","a/index.d.ts"],
    ["ui/shared","style.css"], ["tests/vendor","lib.mjs"], ["tests/psio","codec.ts"],
    ["rust/vectors","case.bin"], ["rust/vectors","case.vec.json"],
  ]) {
    const {source,tree,pin}=await fixture(mount,name);
    const file=mount+"/"+name;
    assert.equal(githubLocation(pin,mount).revision,revision);
    const restored=await materialize(source,async()=>tree);
    assert.deepEqual(restored.get(file),tree.get(name));
    assert.deepEqual(thinProject(restored),source);
    assert.throws(()=>checkSnapshot(restored),/bundled provider/);
    const changed=new Map(restored).set(file,bytes("changed"));
    await assert.rejects(verifyPackages(changed),/CID mismatch/);
    restored.delete("dependencies.lock");
    await verifyPackages(restored);
    assert.deepEqual(thinProject(restored),restored);
  }
});

test("mounted sources cannot add projects, test manifests, chain scenarios or executable fixtures",async()=>{
  for(const path of ["app.toml","tests/suite.json","example/chain.json","demo.test.ts","helper.wasm"]) {
    const {source,tree}=await fixture("tests/vendor",path);
    await assert.rejects(materialize(source,async()=>tree),/Unsupported provider source/);
  }
  for(const path of ["nested/tests/suite.json","fixture.chain.json","code.rs","service.wasm"]) {
    const {source,tree}=await fixture("rust/vectors",path);
    await assert.rejects(materialize(source,async()=>tree),/Unsupported provider source/);
  }
  for(const mount of ["tests","ui/src","tests/adapter","ui/workers","rust/contract","site/extra"]) {
    const {source,pin}=await fixture(mount,"input.ts");
    assert.throws(()=>packageEntries(source),/package mount/);
    assert.throws(()=>githubLocation(pin,mount),/No public GitHub export/);
  }
});
