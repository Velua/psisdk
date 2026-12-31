// Runs one test module on the tester under Node and says how it ended, in
// the words of the native tester (psitestr), so the two can be compared.
//   node check.mjs TESTER.wasm MODULE.wasm [ARGUMENT...]
// The module sees this machine's files and, of the environment, only where
// the packages are (PSIBASE_DATADIR, CARGO_PSIBASE_PACKAGE_PATH).
import { readFileSync } from "node:fs";
import { WASI } from "node:wasi";
import { bindTester, TesterFailure } from "./tester.mjs";

const [testerPath, modulePath, ...args] = process.argv.slice(2);
const tester = new WebAssembly.Module(readFileSync(testerPath));
const module = new WebAssembly.Module(readFileSync(modulePath));
const env = {};
for (const name of ["PSIBASE_DATADIR", "CARGO_PSIBASE_PACKAGE_PATH"])
  if (process.env[name] !== undefined) env[name] = process.env[name];
const wasi = new WASI({
  version: "preview1",
  args: [modulePath, ...args],
  env,
  preopens: { "/": "/" },
  returnOnExit: true,
});
let instance;
const streams = { 1: process.stdout, 2: process.stderr, 3: process.stderr };
const say = (stream, bytes) => {
  if (stream === 3 && !process.env.TESTER_LOG) return;
  streams[stream].write(bytes);
  if (stream === 3) streams[stream].write("\n");
};
let status;
try {
  instance = new WebAssembly.Instance(module, {
    psibase: bindTester(tester, { memory: () => instance.exports.memory, say }),
    ...wasi.getImportObject(),
  });
  status = wasi.start(instance) ?? 0;
} catch (e) {
  status = 1;
  if (e instanceof TesterFailure) {
    const said = {
      std: "std::exception: ",
      memory: "test module passed a host function memory it does not have: ",
      assert: "tester wasm asserted: ",
    }[e.kind];
    process.stderr.write(said + e.message + "\n");
  } else if (e instanceof WebAssembly.RuntimeError) {
    process.stderr.write("test module trapped: " + e.message + "\n");
  } else throw e;
}
process.exitCode = status;
