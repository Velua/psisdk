// Release maintainer only. Use the exact Files guest shipped to users.
import { createFilesVerifier } from "../ide/files-handle.mjs";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
const files = createFilesVerifier(await readFile(new URL("../ide/files-handle.wasm",import.meta.url)));
for (const path of process.argv.slice(2))
  console.log(await files.handleStream(createReadStream(path)));
