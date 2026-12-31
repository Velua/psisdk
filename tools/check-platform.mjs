// Verify the ABI against both actual compiler inventories while packing.
// An upgraded compiler, Rust metadata file or macro requires a reviewed ABI.
import {readFileSync as read} from "node:fs";
import {join,basename} from "node:path";
import {createHash} from "node:crypto";
import assert from "node:assert/strict";
import {platformABI} from "../ide/platform-abi.mjs";
import {guestCrate} from "../ide/platform.mjs";

const [ide, unit] = process.argv.slice(2);
const hash = data => createHash("sha256").update(data).digest("hex");
const {abi,abiSha256} = platformABI;
const slot = file => "/sysroot/lib/rustlib/"+abi.target+"/lib/"+file;
assert.equal(hash(JSON.stringify(abi)),abiSha256);
for (const root of [ide,unit]) {
  const graph = JSON.parse(read(join(root,"sdk/cargo/manifest.json")));
  const records = new Map(graph.files.map(f => [f.path,f]));
  assert.equal(records.size,graph.files.length);
  assert.equal(graph.target,abi.target);
  assert.equal(graph.compilerSha256,abi.compiler.sha256);
  // The SDK holds no library of Psibase: a platform supplies them all.
  for (const path of records.keys())
    assert(!path.startsWith("/deps/") || !guestCrate(path.slice(6)),"A library of Psibase is in the SDK: "+path);
  for (const field of ["bindings","libraryProfiles"])
    for (const name of Object.keys(graph[field] ?? {}))
      assert(!guestCrate("lib"+name+".rlib"),"A library of Psibase is named by the SDK's "+field+": "+name);
  const overrides = new Map((root === ide ? [] : abi.unitOverrides).map(f => [f.path,f]));
  for (const item of [...abi.sysroot,...abi.dependencies,abi.compiler]) {
    const expected = overrides.get(item.path) ?? item;
    if (records.has(item.path)) {
      assert.deepEqual(records.get(item.path),expected,item.path);
      continue;
    }
    const file = item === abi.compiler ? item.path : "sdk/rust/"+basename(item.path);
    if (item !== abi.compiler) assert.equal(slot(basename(file)),item.path);
    let bytes;
    try { bytes = read(join(root,file)); } catch(e) {
      if (e.code !== "ENOENT" || root === ide) throw e;
      bytes = read(join(ide,file));
    }
    assert.equal(bytes.length,expected.size,item.path);
    assert.equal(hash(bytes),expected.sha256,item.path);
  }
}
console.log("Verified both platform link inventories", abiSha256);
