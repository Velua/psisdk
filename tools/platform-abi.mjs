// Maintainer step. Write ide/platform-abi.mjs: what a platform's libraries are
// compiled against. The SDK holds no library of Psibase, so the record names
// the compiler, the standard library and every outside library of the base
// dependency graph, and none of a platform's own.
//
//   node tools/platform-abi.mjs [--check]
import {readFileSync as read, writeFileSync} from "node:fs";
import {createHash} from "node:crypto";
import assert from "node:assert/strict";
import {platformABI as previous} from "../ide/platform-abi.mjs";
import {guestCrate} from "../ide/platform.mjs";

const file = new URL("../ide/platform-abi.mjs", import.meta.url);
const graph = JSON.parse(read(new URL("../ide/sdk/cargo/manifest.json", import.meta.url)));
const {target, compiler, sysroot, unitOverrides} = previous.abi;
assert.equal(graph.target, target);
assert.equal(graph.compilerSha256, compiler.sha256);
const dependencies = graph.files
  .filter(f => f.path.startsWith("/deps/") && !guestCrate(f.path.slice(6)))
  .map(({path, sha256, size}) => ({path, sha256, size}))
  .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
assert(dependencies.length && new Set(dependencies.map(f => f.path)).size === dependencies.length);
const abi = {target, compiler, sysroot, unitOverrides, dependencies};
const record = {format:"psidk-platform-compatibility-v2",
  abiSha256:createHash("sha256").update(JSON.stringify(abi)).digest("hex"), abi};
const text = "// Compiler and platform link requirements. No guest release is selected here.\n" +
  "export const platformABI = " + JSON.stringify(record) + ";\n";
if (process.argv[2] === "--check") {
  assert.equal(read(file, "utf8"), text, "ide/platform-abi.mjs is not what tools/platform-abi.mjs writes");
} else {
  assert.equal(process.argv.length, 2);
  writeFileSync(file, text);
}
console.log("platform ABI", record.abiSha256, dependencies.length, "outside libraries");
