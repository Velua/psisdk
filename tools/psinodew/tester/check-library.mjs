// Runs the tests of a test library (one export for each test, no harness) on
// the tester under Node, each export whose name starts with PREFIX in turn.
//   node check-library.mjs TESTER.wasm LIBRARY.wasm PREFIX
// The packages PSIBASE_DATADIR and CARGO_PSIBASE_PACKAGE_PATH name are copied
// into memory for it, as in check.mjs.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { openLibrary } from "./run.mjs";

const [testerPath, modulePath, prefix] = process.argv.slice(2);
const files = [];
const env = {};
if (process.env.PSIBASE_DATADIR) {
  const from = join(process.env.PSIBASE_DATADIR, "packages");
  for (const name of readdirSync(from))
    if (statSync(join(from, name)).isFile()) files.push(["/psibase/packages/" + name, readFileSync(join(from, name))]);
  env.PSIBASE_DATADIR = "/psibase";
}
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
  console.log(`test ${name} ... ${status ? "FAILED" : "ok"} (${((performance.now() - begin) / 1000).toFixed(1)} s${opened ? ", with a new library" : ""})`);
  if (status) {
    failures++;
    library = undefined;
  }
}
console.log(`${names.length - failures} passed; ${failures} failed; ${((performance.now() - start) / 1000).toFixed(1)} s`);
process.exitCode = failures ? 1 : 0;
