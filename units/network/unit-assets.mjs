// Assets come from project packages, never a compiler inventory or a network
// lookup. Authenticate the entire mount before reading its index. Then bind
// the selected bytes to both the digest filename and the page's Files handle.
import { core } from "../sdk-identity.mjs";
import { providerData, subtree, verifyPackages } from "../provider-packages.mjs";
import { sha256 } from "./interface-compat.mjs";

const decoder = new TextDecoder("utf-8", {fatal: true});
const handlePattern = /^b[a-z2-7]{58}$/;
const hashPattern = /^[a-f0-9]{64}$/;

// Embedded starters are data in a self-hosted editor. Only the three
// supported layouts have independent package roots. A nested lock never
// grants permissions to a parent project or another starter.
async function starterData(project, confirmed) {
  const roots = new Set();
  for (const path of project.keys()) {
    const match = /^((?:ui\/examples|(?:ui\/)?templates)\/[A-Za-z0-9_-]+)\/(?:app\.toml$|dependencies\.lock$|(?:inputs|libraries|deps)\/)/.exec(path);
    if (match) roots.add(match[1]);
  }
  for (const root of roots) {
    const files = subtree(project, root);
    if (!files.get("app.toml")?.length) throw Error("Missing embedded app.toml at " + root);
    const pins = await verifyPackages(files);
    for (const path of files.keys()) {
      if (providerData(pins, path)) confirmed.add(root + "/" + path);
    }
  }
}

export async function resolveSiteAssets(files, project, {starters = false} = {}) {
  const pins = await verifyPackages(project);
  const assets = new Map();
  for (const mount of Object.keys(pins)) {
    if (!mount.startsWith("inputs/")) continue;
    const index = project.get(mount + "/unit-assets.json");
    if (!index) continue;
    const entries = JSON.parse(decoder.decode(index));
    if (!entries || Array.isArray(entries) || typeof entries !== "object")
      throw Error("Invalid runtime asset index at " + mount);
    for (const [handle, spec] of Object.entries(entries)) {
      if (!handlePattern.test(handle) || typeof spec?.sha256 !== "string" ||
          !hashPattern.test(spec.sha256) || !Number.isSafeInteger(spec.bytes) || spec.bytes <= 0)
        throw Error("Invalid runtime asset reference at " + mount);
      if (assets.has(handle)) throw Error("Duplicate runtime asset " + handle);
      assets.set(handle, {path: mount + "/" + spec.sha256, spec});
    }
  }
  const pending = [], confirmed = new Set();
  if (starters) await starterData(project, confirmed);
  for (const path of project.keys()) {
    if (providerData(pins, path)) confirmed.add(path);
  }
  for (const [path, reference] of files) {
    if (!path.startsWith("site/") || !path.endsWith(".wasm.handle")) continue;
    const output = path.slice(0, -".handle".length);
    if (files.has(output)) throw Error("Conflicting runtime asset " + output);
    const handle = decoder.decode(reference).replace(/\n$/, "");
    if (!handlePattern.test(handle)) throw Error("Expected a single Files handle in " + path);
    const item = assets.get(handle);
    if (!item) throw Error("No locked runtime asset for " + handle + " in project inputs");
    const bytes = project.get(item.path);
    if (!bytes || bytes.length !== item.spec.bytes || await sha256(bytes) !== item.spec.sha256)
      throw Error("Missing or incorrect runtime asset " + item.path);
    await core.verify({handle, bytes: item.spec.bytes}, bytes);
    if (!WebAssembly.validate(bytes)) throw Error("Invalid runtime WebAssembly in " + output);
    pending.push({path, output, bytes});
    confirmed.add(item.path);
  }
  for (const {path, output, bytes} of pending) {
    files.delete(path);
    files.set(output, bytes);
  }
  return confirmed;
}
