// Release maintainers only. Use the exact Files implementations used by the SDK.
import { createFilesVerifier } from "../ide/files-handle.mjs";
import { createReadStream } from "node:fs";
import { readFile, lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
const args = process.argv.slice(2);
if (args[0] === "--folder") {
  if (args.length !== 2) throw Error("Expected --folder SOURCE_DIRECTORY");
  const { folderHandle } = await import("../ide/provider-packages.mjs");
  const { safePath, ordinaryBytes } = await import("../ide/files.mjs");
  const root = args[1], tree = new Map();
  if (!(await lstat(root)).isDirectory()) throw Error("Expected a source directory");
  let size = 0;
  async function visit(prefix) {
    for (const name of await readdir(join(root, prefix))) {
      const path = safePath(prefix + name), stat = await lstat(join(root, path));
      if (stat.isDirectory()) await visit(path + "/");
      else {
        if (!stat.isFile() || tree.size >= 16384 || (size += stat.size) > ordinaryBytes)
          throw Error("Unexpected provider entry or size " + path);
        tree.set(path, await readFile(join(root, path)));
      }
    }
  }
  await visit("");
  console.log(await folderHandle(tree));
} else {
  const files = createFilesVerifier(await readFile(new URL("../ide/files-handle.wasm",import.meta.url)));
  for (const path of args) console.log(await files.handleStream(createReadStream(path)));
}
