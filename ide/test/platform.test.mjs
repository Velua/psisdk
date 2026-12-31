import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { platformABI } from "../platform-abi.mjs";
import { base32, fileNode, folderNode } from "../provider-cid.mjs";
import {
  assemblePlatform, guestCrate, platformCacheKey, readPlatformLock, verifyPlatform,
} from "../platform.mjs";
import { compilerCache } from "../compiler-cache.mjs";

const encode = s => new TextEncoder().encode(s);
const json = v => encode(JSON.stringify(v));
const project = pin => new Map([["platform.lock",json(pin)]]);
const sha = b => createHash("sha256").update(b).digest("hex");
const { compiler, target } = platformABI.abi;
const base = { compilerSha256:compiler.sha256, target, files:[{path:"/deps/other.rlib"}] };
// A platform's own list, in the order of the names: libraries and macro
// modules of Psibase's crates.
const guestFiles = ["libpsibase.rlib", "libpsibase_service-93cb2e1d71b05438.rlib",
  "libpsio-0123456789abcdef.rlib", "psibase_macros_derive-0123456789abcdef.wasm",
  "psio_macros-0123456789abcdef.wasm"];

async function fixture(label = "A", change = () => {}) {
  // These are inert fixture bytes. No test imports a guest as a module.
  const tree = new Map(guestFiles.map(file=>[file,encode(label+"-"+file)]));
  const manifest = {
    format:1, compiler:compiler.sha256, target,
    compatibility:{...platformABI, source:{label}},
    guests:Array.from(tree, ([name,b])=>({path:"/deps/"+name,sha256:sha(b),size:b.byteLength})),
  };
  change(manifest);
  tree.set("abi.json",json(manifest));
  const nodes = [];
  for (const [path,b] of tree) nodes.push({...await fileNode(b),name:encode(path)});
  const pin = {format:1,handle:base32((await folderNode(nodes)).cid),abi:platformABI.abiSha256};
  return {pin,tree};
}
test("platform lock rejects missing, ambiguous and unrecognized fields", async () => {
  const {pin} = await fixture();
  assert.deepEqual(readPlatformLock(json(pin)),pin);
  for (const value of [undefined, encode(""), json({...pin,format:2}), json({...pin,extra:true}),
    json({...pin,handle:"invalid"}), json({...pin,abi:"1".repeat(64)}),
    encode('{"format":2,'+JSON.stringify(pin).slice(1))])
    assert.throws(()=>readPlatformLock(value));
});
test("a valid platform supplies the libraries of Psibase its manifest lists, and nothing else", async () => {
  const {pin,tree} = await fixture("A", m => {
    m.recipes = {compile:{args:["invalid"]}};
    m.guests[0].args = ["invalid"];
    m.files = [{path:"/work/shadow"}];
    m.compatibility.artifacts = [{}];
  });
  const verified = await verifyPlatform(pin,tree);
  assert.deepEqual(Object.keys(verified).sort(), ["compiler","format","guests","target"]);
  const graph = assemblePlatform(base,verified);
  assert.deepEqual(graph.files.map(f=>f.path), [...guestFiles.map(n=>"/deps/"+n),"/deps/other.rlib"].sort());
  assert.equal(graph.files.some(f=>f.args),false);
  assert.equal(base.files.length,1);
  assert.throws(()=>assemblePlatform(graph,verified),/shadow/);
  assert.throws(()=>assemblePlatform({...base,files:[{path:"/deps/libpsio-fedcba9876543210.rlib"}]},verified),/shadow/);
  assert.throws(()=>assemblePlatform({...base,bindings:{psio_macros:"psio_macros-fedcba9876543210.wasm"}},verified),/shadow/);
  assert.throws(()=>assemblePlatform({...base,target:"different"},verified),/differ/);
  assert.throws(()=>assemblePlatform({...base,compilerSha256:"new"},verified),/differ/);
});
test("changed bytes, incomplete and extra files fail before mounting", async () => {
  const {pin,tree} = await fixture();
  const missing = new Map(tree); missing.delete(guestFiles[1]);
  await assert.rejects(verifyPlatform(pin,missing),/file set/);
  await assert.rejects(verifyPlatform(pin,new Map(tree).set("extra.mjs",encode(""))),/file set/);
  tree.get(guestFiles[0])[0] ^= 1;
  await assert.rejects(verifyPlatform(pin,tree),/CID mismatch/);
});
test("a matching CID cannot override the ABI, target, path, size or digest", async () => {
  for (const change of [
    m => m.compatibility.abi = {...platformABI.abi,target:"unknown"},
    m => m.compiler = "a".repeat(64),
    m => m.target = "other",
    m => m.guests[0].size++,
    m => m.guests[0].sha256 = "b".repeat(64),
  ]) {
    const {pin,tree}=await fixture("A",change);
    await assert.rejects(verifyPlatform(pin,tree),/mismatch/);
  }
});
test("a platform names only libraries of Psibase, one a crate, in the order of their names", async () => {
  assert.equal(guestCrate("libpsibase.rlib"),"psibase");
  assert.equal(guestCrate("psio_macros-0123456789abcdef.wasm"),"psio_macros");
  assert.equal(guestCrate("libevent_wire.rlib"),"event_wire");
  for (const name of ["libserde-0123456789abcdef.rlib","libpsibase.rlib.br","psibase.wasm","libpsiox-0123456789abcdef.rlib",
    "../libpsibase.rlib","tool.mjs","abi.json","libpsibase_rust_workspace_hack-23657d3e895e884f.rlib",
    "libevent_wire_more.rlib"])
    assert.equal(guestCrate(name),undefined);
  for (const [change,message] of [
    [m => m.guests[1].path = "/deps/shadow.rlib", /Unexpected platform library/],
    [m => m.guests[1].path = "/deps/libserde-0123456789abcdef.rlib", /Unexpected platform library/],
    [m => m.guests[2].path = "/deps/libpsibase_service-0123456789abcdef.rlib", /Unexpected platform library/],
    [m => m.guests[1].path = "/work/libpsibase_service-93cb2e1d71b05438.rlib", /Unexpected platform library/],
    [m => m.guests.reverse(), /order of their names/],
    [m => m.guests.shift(), /holds the psibase library/],
    [m => m.guests = [], /libraries in abi.json/],
    [m => m.guests = Array.from({length:25},(_,i)=>({path:"/deps/libpsibase_x"+String(i).padStart(2,"0")+".rlib"})), /libraries in abi.json/],
  ]) {
    const {pin,tree}=await fixture("A",change);
    await assert.rejects(verifyPlatform(pin,tree),message);
  }
});
test("a compiler cache hit requires both the SDK and the selected platform CID", async () => {
  const a = await fixture(), b = await fixture("B"), storage = new Map();
  let runs = 0;
  const compile = async (pin,sdk="a".repeat(64)) => {
    const id=await platformCacheKey(project(pin),sdk);
    const cache=await compilerCache({sdk:id},()=>{},async()=>({
      get:k=>storage.get(k), put:(k,v)=>storage.set(k,v), clear:()=>storage.clear(),
    }));
    return cache.run("service",["release"],encode("same source"),async()=>Uint8Array.of(++runs));
  };
  assert.equal((await compile(a.pin))[0],1);
  assert.equal((await compile(b.pin))[0],2);
  assert.equal((await compile(a.pin))[0],1);
  assert.equal((await compile(a.pin,"b".repeat(64)))[0],3);
  assert.equal(runs,3);
});
