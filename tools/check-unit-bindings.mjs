// Review the exact compiler inputs behind a prepared units profile. Run in
// the maintainer checkout against an expanded, trusted SDK. Project files
// are data only. No project build or executable is run by this check.
import assert from "node:assert/strict";
import { assemblePlatform, readPlatformLock, verifyPlatform } from "../ide/platform.mjs";
import { createHash } from "node:crypto";
import { readFileSync as read, readdirSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const { values, positionals: [directory, ...projects] } = parseArgs({
  options: { platforms: {type:"string"}, records: { type: "string" }, output: { type: "string" } },
  allowPositionals: true,
});
assert(directory && projects.length, "Expected EXPANDED_UNITS PROJECT... [--records FILE] [--output FILE]");
const root = resolve(directory);
const json = file => JSON.parse(read(file, "utf8"));
const hash = data => createHash("sha256").update(data).digest("hex");
const base = json(join(root, "sdk/cargo/manifest.json"));
const records = json(values.records || new URL("base-bindings.json", import.meta.url));
const { projectPlan } = await import(pathToFileURL(join(root, "app-plan.mjs")));
const { unitPlan } = await import(pathToFileURL(join(root, "network/units.mjs")));
const verified = new Map(), requests = [];
const inputs = new Map(base.files.map(e => [e.path, e]));
assert.equal(inputs.size, base.files.length, "Duplicate profile inputs");
assert.equal(hash(read(join(root, "sdk/rust/rustc.wasm"))), base.compilerSha256);

function load(dir) {
  const files = new Map();
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    const name = relative(dir, path).split(/[\\/]/).join("/");
    if (name.split("/").includes(".git") || entry.isDirectory()) continue;
    assert(entry.isFile(), "Expected a regular file " + name);
    files.set(name, read(path));
  }
  return files;
}

function checkBytes(filename) {
  if (verified.has(filename)) return verified.get(filename);
  const input = inputs.get("/deps/" + filename);
  assert(input && /^[0-9a-f]{64}$/.test(input.sha256), "Missing SDK input " + filename);
  const data = read(join(root, "sdk/cargo/files", input.sha256));
  assert.equal(hash(data), input.sha256, "Modified SDK input " + filename);
  verified.set(filename, input.sha256);
  return input.sha256;
}

const packages = new Map();
async function selectedGraph(source) {
  const { handle } = readPlatformLock(source.get("platform.lock"));
  if (!packages.has(handle)) {
    assert(values.platforms, "Use --platforms CACHE to check the project platform.");
    const tree = load(join(values.platforms, handle));
    const verified = await verifyPlatform(readPlatformLock(source.get("platform.lock")), tree);
    packages.set(handle, assemblePlatform(base, verified));
  }
  return packages.get(handle);
}
let count = 0;
for (const dir of projects) {
  const source = load(resolve(dir));
  const { manifest } = projectPlan(source);
  if (manifest.format !== "units-v1") continue;
  const graph = await selectedGraph(source);
  const actual = unitPlan(source, graph);
  const bindings = { ...graph.bindings };
  for (const unit of manifest.units) {
    const selected = actual.find(u => u.name === unit.name);
    for (const dep of unit.requirements) {
      if (dep.local) continue;
      const crate = dep.package.replaceAll("-", "_");
      const used = selected.externs[dep.label.replaceAll("-", "_")];
      if (crate === "psibase" || crate === "psibase_service") {
        const record = graph.files.find(f => f.path === "/deps/" + used);
        assert(record && !inputs.has(record.path), "Expected platform library " + used);
        requests.push({ project: manifest.name, consumer: unit.name, crate, used,
          sha256: record.sha256, platform: readPlatformLock(source.get("platform.lock")).handle,
          version: dep.version ?? "*", features: dep.features, bound: true });
        continue;
      }
      const sha256 = checkBytes(used);
      const bound = Array.isArray(graph.bindings[crate]);
      if (!bound) {
        const rec = records[used];
        assert(rec, "No compiler record for " + used);
        assert.equal(rec.package.replaceAll("-", "_"), crate, used);
        assert.equal(rec.target, graph.target, used);
        assert.equal(rec.sha256, sha256, used);
        assert(Array.isArray(rec.features) && /^\d+\.\d+\.\d+$/.test(rec.version), used);
        bindings[crate] = [{ filename: used, features: rec.features, version: rec.version }];
      }
      requests.push({ project: manifest.name, consumer: unit.name, crate, used, sha256,
        version: dep.version ?? "*", features: dep.features, bound });
    }
  }
  // The real planner checks the requested versions and active features.
  // The additional compiler records must never silently change a link.
  assert.deepEqual(unitPlan(source, { ...graph, bindings }), actual, "Different selection for " + dir);
  ++count;
}
assert(count && requests.length, "No prepared imports checked");
if (values.output) writeFileSync(values.output, JSON.stringify(requests, null, 2) + "\n", {flag: "wx"});
console.log(JSON.stringify({projects:count, platforms:packages.size, uses:requests.length, libraries:verified.size,
  fromRecords:new Set(requests.filter(r => !r.bound).map(r => r.used)).size}));
