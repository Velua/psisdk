// Offline maintainer regression. Run with a trusted full PsiSDK installation.
// node --stack-size=12288 check-client-bindings.mjs KIT [UNITS] [PREVIOUS_KIT]
// UNITS may be an expanded prepared profile or a packed profile's ide/units.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync as read, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [kit, units, previous] = process.argv.slice(2);
assert(kit, "Expected KIT [UNITS] [PREVIOUS_KIT]");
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
const clients = ["client_picture", "nft_client_api", "tokens_client_api"];
const names = [runtime, ...clients];
function resolveClients(g) {
  const files = new Map();
  for (const name of names) {
    const found = g.files.filter((f) => f.path.startsWith("/deps/lib" + name + "-") &&
                                        f.path.endsWith(".rlib"));
    assert.equal(found.length, 1, "Expected one prepared library for " + name);
    const [entry] = found;
    const filename = entry.path.slice("/deps/".length);
    if (g === graph) {
      assert.deepEqual(g.bindings[name].map((b) => b.filename), [filename]);
      for (const unit of Object.values(g.crates)) {
        if (Object.hasOwn(unit.externs, name))
          assert.equal(unit.externs[name], filename, "Stale SDK reference to " + name);
      }
    }
    files.set(name, entry);
  }
  return files;
}
const current = resolveClients(graph);
const baseClients = resolveClients(base);
for (const name of names)
  assert.deepEqual(baseClients.get(name), current.get(name), 'Different Cargo and units bindings for ' + name);
const previousIde = previous && resolve(previous, 'ide');
const original = previous && resolveClients(JSON.parse(read(join(previousIde, 'sdk/cargo/manifest.json'))));


function consume(mixed) {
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
  // Recreate the stale graph only in memory. The old clients still expect
  // their old plugin even though the direct consumer imports the new one.
  if (mixed)
    for (const entry of original.values())
      mount(entry, read(join(previousIde, "sdk/cargo/files", entry.sha256)));

  const args = [
    "rustc", "--sysroot", "/sysroot", "--target=" + graph.target, "--edition=2021",
    "-Zwasm-proc-macros", "--crate-name", "all_clients", "--crate-type", "bin",
    "-Copt-level=s", "-Ccodegen-units=1", "-Cembed-bitcode=no", "-Cpanic=abort",
    "-Cstrip=symbols", "--color=never", "-Ldependency=/deps",
  ];
  for (const name of names) {
    const deps = mixed && name !== runtime ? original : current;
    args.push("--extern", name + "=" + deps.get(name).path);
  }
  fs.writeFile("/work/main.rs", source);
  args.push("/work/main.rs", "-o", "/out/consumer.wasm");
  const env = [
    "RUST_SYSROOT=/sysroot", "TMPDIR=/tmp", "PSISERVE_WASM_CWD=/work",
    "PWD=/work", "HOME=/work", "LANG=C", "RUSTC_BOOTSTRAP=1",
  ];
  execute(new WebAssembly.Module(rustc), fs, args, env, true);
  return fs.readFile("/out/consumer.wasm");
}

const wasm = consume(false);
execute(new WebAssembly.Module(wasm), volume(), ["consumer"], [], false);
console.log("Linked and executed all four client libraries", hash(wasm));
if (previous) {
  assert.notEqual(original.get(runtime).sha256, current.get(runtime).sha256,
    "The mixed-runtime control needs a distinct base plugin");
  assert.throws(() => consume(true), (error) => {
    assert.match(error.message, /colliding StableCrateId/);
    for (const name of clients) assert(error.message.includes("extern crate " + name), name);
    return true;
  });
  console.log("Mixed base clients and units plugin refused for all three clients");
}
