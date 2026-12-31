// Runs one test module on the tester: in a worker of a page, or under Node.
// The module gets the kit's WASI over files held in memory, and its
// `psibase` imports from the tester. Nothing here is asynchronous: a caller
// in a page compiles the two modules first and calls this from a worker.
import { MemFS } from "../../../ide/sdk/rust/fs.mjs";
import { WASI, ExitError } from "../../../ide/sdk/rust/wasi.mjs";
import { bindTester, TesterFailure } from "./tester.mjs";

// What the native tester says before the reason, by the kind of failure.
const said = {
  std: "std::exception: ",
  memory: "test module passed a host function memory it does not have: ",
  assert: "tester wasm asserted: ",
};

// `tester`, `module`: WebAssembly.Module. `module` exports `memory` and
// `_start`. `args`: after the program's name. `env`: an object.
// `files`: pairs of an absolute path and its bytes.
// `stdout`, `stderr`: called with text, whole lines where the module wrote
// them. `log`: called with each record of the chains' log, if given.
// Returns the exit status the native tester would end with.
export function runTest({ tester, module, args = [], env = {}, files = [], stdout, stderr, log }) {
  const fs = new MemFS();
  for (const [path, bytes] of files) fs.writeFile(path, bytes);
  const wasi = new WASI({
    args: ["test.wasm", ...args],
    env: Object.entries(env).map(([name, value]) => name + "=" + value),
    fs,
    preopens: ["/"],
    stdout,
    stderr,
  });
  const text = new TextDecoder();
  const say = (stream, bytes) => {
    if (stream === 3) return log?.(text.decode(bytes));
    // What the module wrote before comes out before what the tester writes.
    wasi._flush();
    (stream === 1 ? stdout : stderr)(text.decode(bytes));
  };
  let instance;
  let status = 0;
  try {
    instance = new WebAssembly.Instance(module, {
      psibase: bindTester(tester, { memory: () => instance.exports.memory, say }),
      ...wasi.imports(),
    });
    wasi.bind(instance);
    instance.exports._start();
  } catch (e) {
    wasi._flush();
    if (e instanceof ExitError) status = e.code;
    else if (e instanceof TesterFailure && e.kind === "exit") status = e.code;
    else if (e instanceof TesterFailure) {
      status = 1;
      stderr(said[e.kind] + e.message + "\n");
    } else if (e instanceof WebAssembly.RuntimeError) {
      status = 1;
      stderr("test module trapped: " + e.message + "\n");
    } else throw e;
  }
  wasi._flush();
  return status;
}
