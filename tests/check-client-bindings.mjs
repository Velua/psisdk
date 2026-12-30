// Offline maintainer regression. Run with a trusted full PsiSDK installation.
// node --stack-size=12288 check-client-bindings.mjs KIT [UNITS]
// UNITS may be an expanded prepared profile or a packed profile's ide/units.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync as read, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [kit, units] = process.argv.slice(2);
assert(kit, "Expected KIT [UNITS]");
const ide = resolve(kit, "ide");
const profile = units ? resolve(units) : installedUnits();
function installedUnits() {
  const root = resolve(kit, "profiles");
  const dirs = readdirSync(root, { withFileTypes: true })
    .filter((f) => f.isDirectory())
    .map((f) => join(root, f.name, "ide/units"))
    .filter((p) => existsSync(join(p, "network/sdk/unit-inventory.json")));
  assert.equal(dirs.length, 1, "Select one units profile explicitly");
  return dirs[0];
}
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const { execute, volume } = await import(pathToFileURL(join(ide, "cargo-driver.mjs")));
const { default: bootstrap } = await import(pathToFileURL(join(ide, "sdk/rust/libs.mjs")));
const inventory = join(profile, "network/sdk/unit-inventory.json");
const index = existsSync(inventory) ? JSON.parse(read(inventory)) : null;
function input(key) {
  const alias = index?.aliases[key];
  const data = read(alias ? join(ide, alias) : join(profile, key));
  if (index) assert.equal(hash(data), index.files[key], key);
  return data;
}

const graph = JSON.parse(input("sdk/cargo/manifest.json"));
const base = JSON.parse(read(join(ide, "sdk/cargo/manifest.json")));
const rustc = input("sdk/rust/rustc.wasm");
assert.equal(hash(rustc), graph.compilerSha256);
assert.equal(base.compilerSha256, graph.compilerSha256);
assert.equal(base.target, graph.target);
const source = read(new URL("./client-bindings.rs", import.meta.url));
const runtime = "psibase_client_plugin";
const removed = /\/deps\/lib(?:[a-z0-9_]+_client_api|client_picture|profiles|profiles_core|tickets_core|ipfs|r_ipfs|ipfs_core)(?:-|\.)/;
for (const g of [base,graph]) {
  assert.equal(g.crates,undefined,"Unexpected project recipes");
  assert.equal(g.packageManifestSha256,undefined,"Unexpected application manifest");
  for (const {path} of g.files) {
    assert(!removed.test(path),"Unexpected client binding "+path);
    if (path.startsWith("/work/")) assert.equal(path,"/work/Cargo.toml","Unexpected project input "+path);
  }
  const files = g.files.filter(f=>/^\/deps\/libpsibase_client_plugin-[0-9a-f]{16}\.rlib$/.test(f.path));
  assert.equal(files.length,1,"Expected exactly one client runtime");
  if (g===graph)
    assert.deepEqual(g.bindings[runtime].map(b=>b.filename),[files[0].path.slice(6)]);
}
const client = graph.files.find(f=>f.path.startsWith("/deps/libpsibase_client_plugin-"));
function consume() {
  const fs = volume();
  function mount(entry, bytes) {
    assert.equal(bytes.length, entry.size);
    assert.equal(hash(bytes), entry.sha256);
    fs.writeFile(entry.path, bytes);
  }
  for (const entry of graph.files)
    mount(entry, input("sdk/cargo/files/" + entry.sha256));
  for (const f of bootstrap)
    fs.writeFile("/sysroot/lib/rustlib/" + graph.target + "/lib/" + f, input("sdk/rust/" + f));
  const args = [
    "rustc", "--sysroot", "/sysroot", "--target=" + graph.target, "--edition=2021",
    "-Zwasm-proc-macros", "--crate-name", "all_clients", "--crate-type", "bin",
    "-Copt-level=s", "-Ccodegen-units=1", "-Cembed-bitcode=no", "-Cpanic=abort",
    "-Cstrip=symbols", "--color=never", "-Ldependency=/deps",
  ];
  args.push("--extern", runtime+"="+client.path);
  fs.writeFile("/work/main.rs", source);
  args.push("/work/main.rs", "-o", "/out/consumer.wasm");
  const env = [
    "RUST_SYSROOT=/sysroot", "TMPDIR=/tmp", "PSISERVE_WASM_CWD=/work",
    "PWD=/work", "HOME=/work", "LANG=C", "RUSTC_BOOTSTRAP=1",
  ];
  execute(new WebAssembly.Module(rustc), fs, args, env, true);
  return fs.readFile("/out/consumer.wasm");
}

const wasm = consume();
execute(new WebAssembly.Module(wasm), volume(), ["consumer"], [], false);
console.log("Verified generic inventories and linked the platform runtime", hash(wasm));
