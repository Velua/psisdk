// Runs the tests of a test library (one export for each test, no harness) on
// the tester under Node, each export whose name starts with PREFIX in turn.
//   node check-library.mjs TESTER.wasm LIBRARY.wasm PREFIX
// The packages PSIBASE_DATADIR and CARGO_PSIBASE_PACKAGE_PATH name are copied
// into memory for it, as in check.mjs. CODE_STORE names a folder of this
// machine that is the library's code store: its files are handed to the
// library, and what a library adds or makes again is written back to it.
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// GLUE names the module stage.py writes. The library is then run by that text
// alone, loaded the way a test frame loads it.
const { openLibrary } = process.env.GLUE
  ? await import(
      "data:text/javascript;base64," +
        Buffer.from((await import(pathToFileURL(resolve(process.env.GLUE)))).testerGlue).toString("base64")
    )
  : await import("./run.mjs");

const [testerPath, modulePath, prefix] = process.argv.slice(2);
const files = [];
const env = {};
if (process.env.PSIBASE_DATADIR) {
  const from = join(process.env.PSIBASE_DATADIR, "packages");
  for (const name of readdirSync(from))
    if (statSync(join(from, name)).isFile()) files.push(["/psibase/packages/" + name, readFileSync(join(from, name))]);
  env.PSIBASE_DATADIR = "/psibase";
}
const store = process.env.CODE_STORE;
const stored = new Map();
if (store) {
  for (const name of readdirSync(store)) {
    stored.set(name, readFileSync(join(store, name)));
    files.push(["/code-store/" + name, stored.get(name)]);
  }
  env.CARGO_PSIBASE_CODE_STORE = "/code-store";
}
let written = 0;
// What the library's store holds that the folder does not goes to the folder,
// and to the files of the next library.
const keep = (library) => {
  if (!store) return;
  for (const [path, bytes] of library.files("/code-store")) {
    const name = path.slice("/code-store/".length);
    if (stored.has(name) && !Buffer.compare(stored.get(name), bytes)) continue;
    writeFileSync(join(store, name), bytes);
    if (stored.has(name)) files.find(([at]) => at === path)[1] = bytes;
    else files.push([path, bytes]);
    stored.set(name, bytes);
    written++;
  }
};
const options = {
  tester: new WebAssembly.Module(readFileSync(testerPath)),
  module: new WebAssembly.Module(readFileSync(modulePath)),
  env,
  files,
  stdout: (text) => process.env.TESTER_OUT && process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};
let library;
let failures = 0;
const start = performance.now();
const names = WebAssembly.Module.exports(options.module).filter((e) => e.kind === "function" && e.name.startsWith(prefix));
for (const { name } of names) {
  const begin = performance.now();
  const opened = !library;
  library ??= openLibrary(options);
  const status = library.run(name);
  keep(library);
  console.log(`test ${name} ... ${status ? "FAILED" : "ok"} (${((performance.now() - begin) / 1000).toFixed(1)} s${opened ? ", with a new library" : ""})`);
  if (status) {
    failures++;
    library = undefined;
  }
}
console.log(`${names.length - failures} passed; ${failures} failed; ${((performance.now() - start) / 1000).toFixed(1)} s`);
if (store) console.log(`code store: ${stored.size} files, ${written} written by this run`);
process.exitCode = failures ? 1 : 0;
