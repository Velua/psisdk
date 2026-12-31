// Runs one test module on the tester under Node and says how it ended, in
// the words of the native tester (psitestr), so the two can be compared.
//   node check.mjs TESTER.wasm MODULE.wasm [ARGUMENT...]
// The module sees no file of this machine. It is handed copies, in memory,
// of the packages PSIBASE_DATADIR and CARGO_PSIBASE_PACKAGE_PATH name.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { runTest } from "./run.mjs";

const [testerPath, modulePath, ...args] = process.argv.slice(2);
const files = [];
const env = {};
const folder = (from, to) => {
  for (const name of readdirSync(from))
    if (statSync(join(from, name)).isFile()) files.push([to + "/" + name, readFileSync(join(from, name))]);
};
if (process.env.PSIBASE_DATADIR) {
  folder(join(process.env.PSIBASE_DATADIR, "packages"), "/psibase/packages");
  env.PSIBASE_DATADIR = "/psibase";
}
if (process.env.CARGO_PSIBASE_PACKAGE_PATH) {
  // Each is an index file beside its packages, or a folder of both.
  env.CARGO_PSIBASE_PACKAGE_PATH = process.env.CARGO_PSIBASE_PACKAGE_PATH.split(":")
    .map((path, n) => {
      const isFolder = statSync(path).isDirectory();
      folder(isFolder ? path : dirname(path), "/local/" + n);
      return isFolder ? "/local/" + n : "/local/" + n + "/" + path.split("/").pop();
    })
    .join(":");
}
process.exitCode = runTest({
  tester: new WebAssembly.Module(readFileSync(testerPath)),
  module: new WebAssembly.Module(readFileSync(modulePath)),
  args,
  env,
  files,
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  log: process.env.TESTER_LOG ? (text) => process.stderr.write(text + "\n") : undefined,
});
