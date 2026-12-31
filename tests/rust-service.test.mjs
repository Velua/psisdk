// PSI_EDITOR=/absolute/installed/ide node --test tests/rust-service.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const editor = process.env.PSI_EDITOR;
if (!editor) throw Error("Set PSI_EDITOR to the installed SDK ide directory.");
const { compileTests } = await import(pathToFileURL(resolve(editor, "test-compiler.mjs")));
const encode = text => new TextEncoder().encode(text);
const suite = {
  entry: "tests/web.ts",
  rustTests: { crates: ["issue"], packages: ["Tokens", "Issue"] },
};
const signature = `#[psibase::test_case(packages("Tokens", "Issue"))]
fn receives(
    chain: psibase::Chain,
) -> Result<(), psibase::Error> {
    Ok(())
}`;
function project(src = signature, spec = suite) {
  return new Map([
    ["app.toml", encode('account = "issue"\n[service]\nsource = "service"\n')],
    ["service/Cargo.toml", encode('[package]\nname = "issue"\nversion = "0.1.0"\n')],
    ["service/src/lib.rs", encode(src)],
    ["tests/suite.json", encode(JSON.stringify(spec))],
    ["tests/web.ts", encode("globalThis.ran = true;")],
  ]);
}
const discover = files => compileTests(files, { discover: true });
test("multiline Chain tests and ordinary tests are discoverable without compiling or changing the project", async () => {
  const files = project(signature + "\n#[test]\nfn ordinary() {}");
  const saved = structuredClone(files);
  const { outputs, rustTests } = await discover(files);
  assert.deepEqual(files, saved);
  assert.deepEqual([...outputs.keys()], ["rust-tests/issue.wasm.json"]);
  assert.deepEqual(rustTests, { crates: ["issue"], env: {
    PSIBASE_DATADIR: "/psibase", CARGO_PSIBASE_PACKAGE_PATH: "/project/packages", CARGO_PSIBASE_CODE_STORE: "/code-store",
  } });
  const roster = JSON.parse(new TextDecoder().decode(outputs.values().next().value));
  assert.deepEqual(roster.map(([f,n]) => f + ":" + n).sort(), ["lib.rs:ordinary","lib.rs:receives"]);
});
for (const [name,src,reason] of [
  ["unavailable package", signature.replace("Tokens","Other"), /Unexpected test packages/],
  ["wrong signature", signature.replace("psibase::Chain","u64"), /Unsupported Rust test signature/],
  ["ignored case", "#[ignore]\n" + signature, /Unsupported Rust test attribute/],
  ["duplicate export", signature + "\n" + signature, /Duplicate Rust test/],
  ["empty module", "pub fn no_tests() {}", /No Rust tests/],
]) test(name, () => assert.rejects(discover(project(src)), reason));
test("a clock setting, another project's package and repeated names are rejected before building", async () => {
  for (const patch of [{startBlock:1}, {startBlock:"0"}, {packages:["Tokens","Other"]}, {packages:["Issue","Issue"]},
    {packages:[]}, {crates:["issue","issue"]}]) {
    const m = { ...suite, rustTests: {...suite.rustTests,...patch} };
    await assert.rejects(discover(project(signature,m)), /Invalid rustTests|startBlock|own service/);
  }
  const zero = { ...suite, rustTests: {...suite.rustTests, startBlock:0} };
  assert.equal((await discover(project(signature, zero))).outputs.size, 1);
});
test("a case's entry makes its chain as the attribute does", async () => {
  const { reactorSource } = await import(pathToFileURL(resolve(editor, "test-compiler.mjs")));
  const text = reactorSource(project(), "issue", suite.rustTests).get("service/src/lib.rs");
  assert.match(text, /#\[export_name="pside_test:lib\.rs:receives"\] pub extern "C" fn __pside_receives\(\)/);
  assert.match(text, /let chain = psibase::Chain::test_chain\(\); chain\.install\(&psibase::Chain::test_registry\(\), &\["TestDefault"\.to_string\(\), "Tokens"\.to_string\(\), "Issue"\.to_string\(\)\]\)\?; receives\(chain\)/);
  assert.match(text, /\nfn receives\(\n    chain: psibase::Chain,\n\) -> Result<\(\), psibase::Error> \{/);
});
