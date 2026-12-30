// No SDK installation, host paths, network or browser required.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  folderHandle, packagePins, verifyPackages, materialize, subtree, providerData, simulator
} from "../ide/provider-packages.mjs";
const bytes = str => new TextEncoder().encode(str);
const encode = obj => bytes(JSON.stringify(obj));
const tree = new Map([["src/lib.rs",bytes("pub struct Token;")],["Cargo.toml",bytes('[package]\nname="fresh"')]]);
const pin = { publisher:"fresh", handle:await folderHandle(tree) };
const project = (packages={"libraries/fresh":pin}) => new Map([
  ["app.toml",bytes('account="newconsumer"')],
  ["dependencies.lock",encode({format:1,interfaces:{},libraries:{},packages})]
]);
test("Files core fixture covers an empty file, nested directory and chunk boundary",async () => {
  const raw = new Uint8Array(1048577);
  for (let i=0;i<raw.length;i++) raw[i] = i & 255;
  raw[raw.length-1] = 81;
  // Reference produced by psibase ipfs_core::build_folders.
  const files = new Map([["a",new Uint8Array()],["data",raw],["nested/foo.rs",bytes("abc")]]);
  const expected = "bafybeiaxwulkadxi7oayuxlkzy3cxs6ezenoy4uri7jbvg2u6zu6jjgt74";
  assert.equal(await folderHandle(files), expected);
  assert.equal(await folderHandle(new Map([...files].reverse())),expected);
});
test("a new provider resolves once by identity and the result works offline",async () => {
  const src = project({"libraries/fresh":pin,"inputs/duplicate":{...pin,revision:"a".repeat(40)}});
  let calls=0;
  const dst=await materialize(src,async ({handle})=>{assert.equal(handle,pin.handle);calls++;return tree});
  assert.equal(calls,1);
  assert.equal(src.size,2);
  assert.deepEqual(subtree(dst,"libraries/fresh"),tree);
  assert.deepEqual(await materialize(dst,async()=>assert.fail("offline")),dst);
  dst.get("inputs/duplicate/src/lib.rs")[0]^=1;
  assert.deepEqual(subtree(dst,"libraries/fresh"),tree);
  await assert.rejects(materialize(dst,async()=>tree),/CID mismatch/);
});
test("changed content, missing files and introduced files never repair a pin implicitly",async()=>{
  for (const mutate of [m=>m.delete("Cargo.toml"),m=>m.set("new",bytes("X")),m=>m.set("src/lib.rs",bytes("new code"))]) {
    const src=project(), bad=new Map(tree); mutate(bad);
    await assert.rejects(materialize(src,async()=>bad),/CID mismatch/);
    assert.equal(src.size,2);
  }
});
test("reject aliases, unsupported mounts and mutable repository hints before loading",async () => {
  for (const bad of [{"inputs/../X":pin},{"libraries/A":pin,"libraries/a":pin},{"ui/app":pin},
    {"deps/x":{...pin,handle:"../dir"}},{"inputs/x":{...pin,revision:"main"}},
    {"inputs/x":{...pin,locations:["file:///tmp"]}}])
    assert.throws(()=>packagePins({packages:bad}));
  for(const path of ["src/../bad","Cargo.toml.br","cargo.toml","src","src/lib.rs/deeper"])
    await assert.rejects(folderHandle(new Map([...tree,[path,bytes("x")]])));
});
test("all provider roots must be pinned including local copies of crates",async()=>{
  for(const mount of ["deps/x","inputs/x","libraries/x"]){
    const input=project({});input.set(mount+"/data",bytes("x"));
    await assert.rejects(verifyPackages(input),/Pin /);
  }
});
test("simulator accepts only checked fixtures and declared client plugins",async()=>{
  const data=new Map([["test-chain.wasm",bytes("test")],["other.wasm",bytes("unexpected")]]);
  const fixture=async()=>materialize(project({"inputs/simulator":{...pin,handle:await folderHandle(data)}}),async()=>data);
  await assert.rejects(fixture(),/simulator module/);
  data.delete("other.wasm");
  const clean=await fixture(), get=await simulator(clean);
  assert.deepEqual(await get("test-chain.wasm"),bytes("test"));
  await assert.rejects(get("unknown.wasm"));
  assert.equal(providerData(await verifyPackages(clean),"service.wasm"),false);
});

test("one fetch restores sidecars and embedded starters without following package locks", async () => {
  const src = new Map([["app.toml",bytes('account="editor"')]]);
  const payload = new Map([...tree,["dependencies.lock",encode({format:1,packages:{bogus:{}}})]]);
  const handle = await folderHandle(payload);
  const dirs = ["providers","templates/rust","ui/templates/funding","ui/examples/pass"];
  for (const dir of dirs) {
    if (dir!=="providers") src.set(dir+"/app.toml",bytes('account="starter"'));
    src.set(dir+"/dependencies.lock",encode({format:1,packages:{"libraries/fresh":{...pin,handle}}}));
  }
  let calls=0;
  const dst=await materialize(src, async (entry,relative,full)=>{
    calls++;
    assert.equal(entry.handle,handle);
    assert.equal(relative,"libraries/fresh");
    assert.equal(full,"providers/libraries/fresh");
    return payload;
  });
  assert.equal(calls,1);
  for (const dir of dirs) assert.deepEqual(subtree(dst,dir+"/libraries/fresh"),payload);
  assert.equal((await materialize(dst,async()=>assert.fail("offline"))).size,dst.size);
  dst.set("providers/libraries/fresh/Cargo.toml",bytes("tampered"));
  await assert.rejects(verifyPackages(dst),/CID mismatch/);
  const partial=new Map(src);
  partial.set("templates/rust/libraries/fresh/Cargo.toml",bytes("partial"));
  await assert.rejects(materialize(partial,async()=>assert.fail("no network")),/CID mismatch/);
});
test("a bad last dependency cannot partially install the first",async()=>{
  const src=project();
  src.set("providers/dependencies.lock",encode({format:1,packages:{"deps/a":{...pin,handle:await folderHandle(new Map([["x",bytes("a")]]))}}}));
  const original=[...src];
  await assert.rejects(materialize(src,async()=>tree),/CID mismatch/);
  assert.deepEqual([...src],original);
});

test("only exact locked mounts disappear from portable snapshots, including nested starters", async () => {
  const {thinProject,checkSnapshot,workingProject}=await import("../ide/provider-packages.mjs");
  const src=project();
  for (const base of ["providers","ui/examples/demo","templates/minimal","ui/templates/child"]) {
    if (base!=="providers") src.set(base+"/app.toml",bytes('account="demo"'));
    src.set(base+"/dependencies.lock",encode({format:1,packages:{"inputs/test-chain-kit":pin}}));
    src.set(base+"/notes/test-chain-kit.md",bytes("Preserve me"));
  }
  src.set("docs/libraries/fresh/intro.md",bytes("Preserve me"));
  const compiled=await materialize(src,async()=>tree);
  const portable=thinProject(compiled);
  assert.deepEqual(portable,src);
  assert.equal(checkSnapshot(portable),portable);
  assert.throws(()=>checkSnapshot(compiled),/Remove bundled/);
  assert.throws(()=>checkSnapshot(new Map([...portable,["ui/examples/demo/inputs/test-chain-kit/test-chain.wasm",new Uint8Array(8)]])),/Remove bundled/);
  await assert.rejects(workingProject(portable),/Missing package/);
  assert.deepEqual(await workingProject(compiled),compiled);
  compiled.set("libraries/fresh/src/lib.rs",bytes("edited"));
  await assert.rejects(workingProject(compiled),/CID mismatch/);
});
