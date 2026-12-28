// Binary runtime dependencies must be part of the reviewed kit. Site files
// contain a Files handle only. Never follow a project URL or accept raw Wasm.
import { core } from "../sdk-identity.mjs";
import { localInput } from "./project.mjs";

export async function resolveSiteAssets(files, read = localInput) {
  const decoder = new TextDecoder("utf8", {fatal:true});
  const pending = [];
  let inventory;
  for (const [path, reference] of files) {
    if (!path.startsWith("site/") || !path.endsWith(".wasm.handle")) continue;
    const output = path.slice(0, -".handle".length);
    if (files.has(output)) throw Error("Conflicting runtime asset " + output);
    const handle = decoder.decode(reference).replace(/\n$/, "");
    if (!/^b[a-z2-7]{58}$/.test(handle)) throw Error("Expected a single Files handle in " + path);
    inventory ??= JSON.parse(decoder.decode(await read("sdk/unit-assets.json")));
    const entry = inventory[handle];
    if (!entry || !/^[a-f0-9]{64}$/.test(entry.sha256) || !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0)
      throw Error("Runtime asset is unavailable in this SDK: " + handle);
    const bytes = await read("sdk/unit-assets/" + entry.sha256);
    await core.verify({handle,bytes:entry.bytes}, bytes);
    if (!WebAssembly.validate(bytes)) throw Error("Invalid runtime WebAssembly in " + output);
    pending.push({path,output,bytes});
  }
  for (const {path, output, bytes} of pending) {
    files.delete(path);
    files.set(output,bytes);
  }
}
