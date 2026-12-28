// A hosted editor stores the shared compiler, sysroot and Cargo inputs once.
// Only the installed, SDK-generated inventory may select a shared asset.
// Module sources are always present at their literal import URLs.
import { safePath } from "./files.mjs";
const inventory = new URL("./network/sdk/unit-inventory.json", import.meta.url);
let shared;
async function aliases() {
  const response = await fetch(inventory);
  if (!response.ok) throw Error("Missing units SDK inventory.");
  const data = await response.json();
  if (data?.format !== 1 || data.profile !== "pside-units" ||
      !data.aliases || !data.files) throw Error("Invalid units SDK inventory.");
  return data.aliases;
}

export async function localInput(name) {
  safePath(name);
  let url = new URL("./" + name,import.meta.url);
  if (url.protocol === "file:") {
    const { readFile } = await import("node:fs/promises");
    return new Uint8Array(await readFile(url));
  }
  if (name.startsWith("sdk/") && !/\.m?js$/.test(name)) {
    const targets = await (shared ??= aliases());
    if (Object.hasOwn(targets,name)) {
      const target = safePath(targets[name]);
      if (!target.startsWith("sdk/")) throw Error("Invalid shared SDK target " + name);
      url = new URL("../" + target,import.meta.url);
    }
  }
  const response = await fetch(url);
  if (!response.ok) throw Error("Missing units SDK input " + name);
  return new Uint8Array(await response.arrayBuffer());
}
