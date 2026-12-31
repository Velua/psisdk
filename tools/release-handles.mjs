// Maintainers only. Authenticate the actual archive files and regenerate the
// exact byte streams named by all six project locks. These are file CIDs.
import { createReadStream, statSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { deepStrictEqual, equal } from "node:assert/strict";
import { core, profileIdentity } from "../ide/sdk-identity.mjs";
const [installed, distribution, mode, ...extra] = process.argv.slice(2);
const offline = mode === "--offline";
if (!distribution || (mode && !offline) || extra.length)
  throw Error("Usage: node tools/release-handles.mjs TRUSTED_FULL_SDK RELEASE_DIRECTORY [--offline]");
const kit = resolve(installed), out = resolve(distribution);
const json = async path => JSON.parse(await readFile(path, "utf8"));
const pins = await json(new URL("../inputs.json", import.meta.url));
const release = await json(join(out,"release.json"));
const units = await json(join(out,"units.json"));
deepStrictEqual(release, await json(new URL("../release.json", import.meta.url)));
deepStrictEqual(units, await json(new URL("../native/units.json", import.meta.url)));
const entries = new Map();
// Same logical to physical mapping as tools/pack_units.py and network/project.mjs.
const local = new Set(["files",
  "interface-bindings", "pinned", "provenance", "unit-driver", "unit-project",
  "unit-web", "unit-assets", "unit-hosted", "unit-interfaces", "units", "verify"].map(name=>name+".mjs"));
// Local candidates can be prepared for a single host. Never invent
// retrieval URLs for a set of files that has not been published.
const filenames = ["release.json", "units.json",
  ...Object.values(release.packs).map(pack => pack.name), units.archive.name];
for (const os of ["linux-arm64", "linux-x86_64", "macos-arm64"]) {
  const file = "psidk-" + os + ".tar.gz";
  if (offline && !statSync(join(out,file), {throwIfNoEntry:false})) continue;
  filenames.push(file);
}
if (!filenames.some(file => file.endsWith(".tar.gz"))) throw Error("Missing native archive");
for (const kind of Object.keys(pins.profiles)) {
  const isUnits = kind === "units";
  const folder = isUnits ? join(kit,"profiles",units.archive.sha256,"ide/units") : join(kit,"ide");
  const load = path => readFile(isUnits && Object.hasOwn(units.aliases,path)
    ? join(kit,"ide",units.aliases[path]) : join(folder,path));
  const sdk = isUnits ? "network/sdk/" : "sdk/";
  const lock = JSON.parse(await load(sdk + kind + ".lock"));
  const names = JSON.parse(await load(sdk + kind + "-inputs.json"));
  const files = new Map();
  for (const name of names) {
    const path = isUnits && local.has(name) ? "network/" + name : name;
    files.set(name, await load(path));
  }
  const file = kind + "-inputs.lock";
  const actual = await profileIdentity(kind,files, bytes => writeFile(join(out,file),bytes));
  deepStrictEqual(actual,lock);
  equal(lock.handle,pins.handles[kind]);
  equal(lock.sdk,pins.profiles[kind]);
  filenames.push(file);
}
for (const file of filenames.sort()) {
  const path = join(out,file);
  const bytes = (await stat(path)).size;
  const handle = await core.handleStream(createReadStream(path));
  for (const item of [...Object.values(release.packs), units.archive]) if (item.name === file) {
    equal(item.bytes,bytes);
    equal(item.handle,handle);
  }
  entries.set(file, offline ? {handle,bytes} : {handle,bytes,locations:[
    "https://github.com/"+release.repository+"/releases/download/"+release.tag+"/"+file
  ]});
}
await writeFile(join(out,"handles.json"), JSON.stringify({format:1,files:Object.fromEntries(entries)},null,2)+"\n");
console.log("Verified",entries.size,"artifacts including every SDK profile inventory");
