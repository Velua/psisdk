// Runs test modules on the tester: in a worker of a page, or under Node.
// A module gets the kit's WASI over files held in memory, and its `psibase`
// imports from the tester. Nothing here is asynchronous: a caller in a page
// compiles the modules first and calls this from a worker.
import { MemFS } from "../../../ide/sdk/rust/fs.mjs";
import { WASI, ExitError } from "../../../ide/sdk/rust/wasi.mjs";
import { bindTester, TesterFailure } from "./tester.mjs";

// What the native tester says before the reason, by the kind of failure.
const said = {
  std: "std::exception: ",
  memory: "test module passed a host function memory it does not have: ",
  assert: "tester wasm asserted: ",
};

// `tester`, `module`: WebAssembly.Module. `module` exports `memory`.
// `args`: after the program's name. `env`: an object.
// `files`: pairs of an absolute path and its bytes.
// `stdout`, `stderr`: called with text, whole lines where the module wrote
// them. `log`: called with each record of the chains' log, if given.
function open({ tester, module, args = [], env = {}, files = [], stdout, stderr, log }) {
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
  // The node's host functions a service's own code calls (module `env`) are
  // the module's own exports of the same names in a test build. The native
  // tool ties them together when it links a test; here it is done by name.
  const own = {};
  for (const { module: from, name, kind } of WebAssembly.Module.imports(module))
    if (from === "env" && kind === "function") own[name] = (...values) => instance.exports[name](...values);
  // The exit status the native tester would end with, had `call` been its run.
  const ended = (call) => {
    let status = 0;
    try {
      call();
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
  };
  const made = ended(() => {
    instance = new WebAssembly.Instance(module, {
      psibase: bindTester(tester, { memory: () => instance.exports.memory, say }),
      env: own,
      ...wasi.imports(),
    });
    wasi.bind(instance);
  });
  // What a folder holds now: pairs of a path and its bytes.
  const filesUnder = (folder) =>
    fs.listUnder(folder).flatMap((path) => (fs.get(path).kind === "file" ? [[path, fs.readFile(path)]] : []));
  return { exports: instance?.exports, made, ended, filesUnder };
}

// A test module with a test harness (`_start`), as the native tool builds
// one. Returns the exit status the native tester would end with.
export function runTest(options) {
  const { exports, made, ended } = open(options);
  return made || ended(() => exports._start());
}

// A test library with one export for each test and no harness. Its chains
// live as long as what this returns, so a chain that a test starts from is
// booted once for all of them. `run(name)` calls one export and returns 0,
// or the status of its failure; after a failure the library is not to be
// used again (a failed assert leaves it where it stopped): open another.
// `files(folder)` gives what the library's files hold under a folder: a
// caller that names the library a code store (`CARGO_PSIBASE_CODE_STORE`)
// hands those files to the next library it opens, which then compresses no
// module the store holds.
export function openLibrary(options) {
  const { exports, made, ended, filesUnder } = open(options);
  if (made) return { run: () => made, names: [], files: filesUnder };
  let failed = ended(() => exports._initialize?.());
  return {
    names: Object.keys(exports).filter((name) => typeof exports[name] === "function"),
    files: filesUnder,
    run(name) {
      if (failed) throw Error("This test library has failed: open another");
      return (failed = ended(() => exports[name]()));
    },
  };
}
