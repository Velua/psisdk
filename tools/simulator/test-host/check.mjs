// Maintainer smoke for a prepared SDK test host, app modules and guest reactors.
// All guest code receives the same isolated imports as a browser test worker.
import assert from "node:assert/strict";
import { readFileSync as read } from "node:fs";
import { createTester, instantiateReactor } from "./tester.mjs";

const [hostFile, fixture, account, serviceFile, queryFile, ...reactors] =
  process.argv.slice(2);
assert(
  queryFile,
  "Expected HOST.wasm NATIVE.json ACCOUNT SERVICE.wasm QUERY.wasm [REACTOR.wasm ...]",
);
const host = new WebAssembly.Module(read(hostFile));
const service = read(serviceFile),
  query = read(queryFile);
const options = { host, service, query, account };

function compareStart(time) {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const bytes = new Uint8Array(memory.buffer);
  const {
    psibase: p,
    psiserve_process,
    stats,
  } = createTester({ ...options, memory: () => memory });
  const id = p.createChain();
  assert.throws(() => p.createChain(), /simultaneous/);
  assert.throws(() => p.kvGet(id + 1, 2, 0, 0), /handle/);
  assert.throws(() => p.kvPut(id, 0, 0, 0, 0, 0), /writes/);
  assert.throws(() => psiserve_process.spawn(), /spawn/);
  p.startBlock(id, time);
  bytes.set([0, 1, 0]); // StatusRow primary key on this SDK pin.
  const size = p.kvGet(id, 2, 0, 3);
  assert(size > 0 && size < 65520);
  assert.equal(p.getResult(16, size, 0), size);
  const row = bytes.slice(16, 16 + size);
  assert.equal(p.getResult(16, 12, 1), size);
  assert.deepEqual(bytes.slice(16, 28), row.slice(1, 13));
  assert.equal(p.kvGet(id, 2, 0, 2), -1);
  assert.throws(() => p.kvGet(id, 2, -2, 5), /test buffer/);
  assert.throws(() => p.startBlock(id, 1), /Invalid new block time/);
  p.destroyChain(id);
  assert.throws(() => p.kvGet(id, 2, 0, 3), /handle/);
  assert.equal(stats.chains, 1);
  return row;
}
const { clock } = JSON.parse(read(fixture));
assert(Number.isInteger(clock) && clock > 0 && clock < 0xffffffff);
assert.deepEqual(compareStart(0), compareStart(clock + 1));
console.log("Fixture-derived start, isolated state and bounded access passed.");
let passed = 0;
for (const path of reactors) {
  const module = new WebAssembly.Module(read(path));
  const roster = JSON.parse(read(path + ".json"));
  const symbols = roster.map(
    ([file, name]) => "pside_test:" + file + ":" + name,
  );
  assert(symbols.length > 0);
  assert.equal(symbols.length, new Set(symbols).size);
  assert.deepEqual(
    symbols.slice().sort(),
    WebAssembly.Module.exports(module)
      .filter((x) => x.kind === "function" && x.name.startsWith("pside_test:"))
      .map((x) => x.name)
      .sort(),
  );
  for (const symbol of symbols) {
    const { runTest } = instantiateReactor(module, options);
    runTest(symbol);
    ++passed;
  }
}
console.log(passed, "Rust tests passed");
