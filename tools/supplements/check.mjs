// Compile and execute a new consumer with only the candidate rlibs and SDK base.
// In particular, none of the build-only macro helpers is mounted here.
import { createHash } from "node:crypto";
import { readFileSync as read } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
const [sdk, dest] = process.argv.slice(2);
if (!dest) throw Error("Expected base SDK and prepared supplement folders.");
const ide = resolve(sdk, "ide");
const { execute, volume } = await import(
  pathToFileURL(join(ide, "cargo-driver.mjs"))
);
const { default: bootstrap } = await import(
  pathToFileURL(join(ide, "sdk/rust/libs.mjs"))
);
const recipe = JSON.parse(read(new URL("./recipe.json", import.meta.url)));
const { target, compilerSha256 } = recipe;
const sha = (data) => createHash("sha256").update(data).digest("hex");
const compilerBytes = read(join(ide, "sdk/rust/rustc.wasm"));
assert.equal(sha(compilerBytes), compilerSha256);
const compiler = await WebAssembly.compile(compilerBytes);
const fs = volume();
for (const f of bootstrap)
  fs.writeFile(
    "/sysroot/lib/rustlib/" + target + "/lib/" + f,
    read(join(ide, "sdk/rust", f)),
  );
for (const folder of [join(ide, "sdk/cargo"), dest]) {
  const graph = JSON.parse(read(join(folder, "manifest.json")));
  assert.equal(graph.compilerSha256, compilerSha256);
  assert.equal(graph.target, target);
  for (const item of graph.files) {
    assert(!fs.readFile(item.path), "Duplicate path: " + item.path);
    const data = read(join(folder, "files", item.sha256));
    assert.equal(data.length, item.size);
    assert.equal(sha(data), item.sha256);
    fs.writeFile(item.path, data);
  }
}
const prepared = read(join(dest, "manifest.json"));
assert.equal(
  sha(prepared),
  "eb846992f69d3c2a9fc9d9caa64dbcaa3086c29877ddce5ca2af7c22a3fcee7f",
  "The regenerated supplemental manifest differs from the reviewed output",
);
const records = JSON.parse(prepared);
assert.deepEqual(records.direct, recipe.direct);
assert.deepEqual(
  records.files.map((f) => f.path).sort(),
  Object.keys(recipe.crates)
    .filter((k) => !recipe.hostOnly.includes(k))
    .map((k) => "/deps/" + k)
    .sort(),
);
const args = [
  "rustc",
  "--sysroot",
  "/sysroot",
  "--target=" + target,
  "--edition=2021",
  "-Zwasm-proc-macros",
  "--crate-name",
  "supplements_probe",
  "--crate-type",
  "bin",
  "-Copt-level=s",
  "-Ccodegen-units=1",
  "-Cembed-bitcode=no",
  "-Cpanic=abort",
  "-Cstrip=symbols",
  "--color=never",
  "-Ldependency=/deps",
];
for (const [alias, file] of Object.entries(recipe.direct))
  args.push("--extern", alias + "=/deps/" + file);
fs.writeFile("/work/main.rs", read(new URL("./probe.rs", import.meta.url)));
args.push("/work/main.rs", "-o", "/out/probe.wasm");
const env = [
  "RUST_SYSROOT=/sysroot",
  "TMPDIR=/tmp",
  "PSISERVE_WASM_CWD=/work",
  "PWD=/work",
  "HOME=/work",
  "LANG=C",
  "RUSTC_BOOTSTRAP=1",
];
execute(compiler, fs, args, env, true);
const output = fs.readFile("/out/probe.wasm");
assert(output?.length);
assert.equal(
  sha(output),
  "af0fe0b5217ee17c21fd2195124e65b1d5f3d9d62a61131e0d687b7a063d502d",
  "The consumer build differs from the reviewed output",
);
const module = await WebAssembly.compile(output);
execute(module, volume(), ["probe"], env, false);
console.log(
  "Verified",
  records.files.length,
  "libraries and",
  Object.keys(recipe.direct).length,
  "bindings; probe",
  sha(output),
);
