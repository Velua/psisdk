// Maintainers only. Authenticate the actual archive files and regenerate the
// exact byte streams named by all six project locks. These are file CIDs.
import { createReadStream } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { deepStrictEqual, equal } from "node:assert/strict";
import { core, profileIdentity } from "../ide/sdk-identity.mjs";
const [installed, distribution] = process.argv.slice(2);
if (!distribution) throw Error("Usage: node tools/release-handles.mjs TRUSTED_FULL_SDK RELEASE_DIRECTORY");
const kit = resolve(installed), out = resolve(distribution);
const json = async path => JSON.parse(await readFile(path, "utf8"));
const pins = await json(new URL("../inputs.json", import.meta.url));
const release = await json(join(out,"release.json"));
const units = await json(join(out,"units.json"));
deepStrictEqual(release, await json(new URL("../release.json", import.meta.url)));
deepStrictEqual(units, await json(new URL("../native/units.json", import.meta.url)));
const entries = new Map();
// Same logical to physical mapping as tools/pack_units.py and network/project.mjs.
const local = new Set(["cargo-driver", "cargo-schema", "cargo", "files",
  "interface-bindings", "pinned", "provenance", "unit-driver", "unit-project",
  "unit-web", "unit-assets", "unit-hosted", "unit-interfaces", "units", "verify"].map(name=>name+".mjs"));
const filenames = ["release.json", "units.json",
  ...Object.values(release.packs).map(pack => pack.name), units.archive.name,
  ...["psidk","clpsi"].flatMap(cli => ["linux-x86_64", "macos-arm64"].map(os => cli + "-" + os + ".tar.gz"))];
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
  entries.set(file, {handle,bytes,locations:[
    "https://github.com/"+release.repository+"/releases/download/"+release.tag+"/"+file
  ]});
}
await writeFile(join(out,"handles.json"), JSON.stringify({format:1,files:Object.fromEntries(entries)},null,2)+"\n");
console.log("Verified",entries.size,"artifacts including every SDK profile inventory");
