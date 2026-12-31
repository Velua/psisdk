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
    {packages:[]}, {crates:["issue","issue"]}, {pages:true}, {pages:"../Issue"}, {pages:"Issue"}, {pages:"Tokens"}]) {
    const m = { ...suite, rustTests: {...suite.rustTests,...patch} };
    await assert.rejects(discover(project(signature,m)), /Invalid rustTests|startBlock|own service/);
  }
  const zero = { ...suite, rustTests: {...suite.rustTests, startBlock:0} };
  assert.equal((await discover(project(signature, zero))).outputs.size, 1);
});
test("a case may name the project's package with its pages, where the suite names one", async () => {
  const { reactorSource } = await import(pathToFileURL(resolve(editor, "test-compiler.mjs")));
  const withPages = { ...suite, rustTests: {...suite.rustTests, pages:"IssuePages"} };
  const src = signature + "\n" + signature.replace('"Issue"', '"IssuePages"').replace("fn receives", "fn serves");
  const files = project(src, withPages);
  const roster = JSON.parse(new TextDecoder().decode((await discover(files)).outputs.get("rust-tests/issue.wasm.json")));
  assert.deepEqual(roster.map(([, n]) => n).sort(), ["receives", "serves"]);
  // (each case's chain installs what its own attribute names)
  const text = reactorSource(files, "issue", withPages.rustTests).get("service/src/lib.rs");
  const installs = name => text.slice(text.indexOf("fn __pside_" + name)).match(/chain\.install\(&psibase::Chain::test_registry\(\), &\[([^\]]*)\]\)/)[1];
  assert.equal(installs("receives"), '"TestDefault".to_string(), "Tokens".to_string(), "Issue".to_string()');
  assert.equal(installs("serves"), '"TestDefault".to_string(), "Tokens".to_string(), "IssuePages".to_string()');
  // (not named by the suite, or named beside the project's own: refused)
  await assert.rejects(discover(project(src)), /Unexpected test packages/);
  await assert.rejects(discover(project(signature.replace('"Issue"', '"Issue", "IssuePages"'), withPages)), /Unexpected test packages/);
});
test("a case's entry makes its chain as the attribute does", async () => {
  const { reactorSource } = await import(pathToFileURL(resolve(editor, "test-compiler.mjs")));
  const text = reactorSource(project(), "issue", suite.rustTests).get("service/src/lib.rs");
  assert.match(text, /#\[export_name="pside_test:lib\.rs:receives"\] pub extern "C" fn __pside_receives\(\) \{ fn create_chain\(\) -> Result<psibase::Chain, psibase::Error> \{/);
  assert.match(text, /let chain = psibase::Chain::test_chain\(\); chain\.install\(&psibase::Chain::test_registry\(\), &\["TestDefault"\.to_string\(\), "Tokens"\.to_string\(\), "Issue"\.to_string\(\)\]\)\?; Ok\(chain\) \}/);
  assert.match(text, /Err\(e\) => panic!\("test \{\} failed with \{:\?\}", "receives", e\) \}; if let Err\(e\) = receives\(chain\) \{ panic!\("test \{\} failed with \{:\?\}", "receives", e\); \} \}\n/);
  assert.match(text, /\nfn receives\(\n    chain: psibase::Chain,\n\) -> Result<\(\), psibase::Error> \{/);
});
test("a case is written as the attribute allows: any return, the chain or nothing", async () => {
  const { reactorSource } = await import(pathToFileURL(resolve(editor, "test-compiler.mjs")));
  const mark = '#[psibase::test_case(packages("Tokens", "Issue"))]\n';
  const src = "type Outcome = Result<(), psibase::Error>;\n" +
    mark + "fn alias(chain: psibase::Chain) -> Outcome {\n    Ok(())\n}\n" +
    mark + "fn short(mut chain: Chain) -> Outcome {\n    Ok(())\n}\n" +
    mark + "fn silent(chain: psibase::Chain) {}\n" +
    mark + "fn alone() -> Outcome {\n    Ok(())\n}\n";
  const files = project(src);
  const roster = JSON.parse(new TextDecoder().decode((await discover(files)).outputs.get("rust-tests/issue.wasm.json")));
  assert.deepEqual(roster.map(([, n]) => n), ["alias", "short", "silent", "alone"]);
  const text = reactorSource(files, "issue", suite.rustTests).get("service/src/lib.rs");
  assert.match(text, /if let Err\(e\) = alias\(chain\) \{ panic!/);
  assert.match(text, /if let Err\(e\) = short\(chain\) \{ panic!/);
  assert.match(text, /Err\(e\) => panic!\("test \{\} failed with \{:\?\}", "silent", e\) \}; silent\(chain\); \}\n/);
  assert.match(text, /fn __pside_alone\(\) \{ if let Err\(e\) = alone\(\) \{ panic!\("test \{\} failed with \{:\?\}", "alone", e\); \} \}\nfn alone\(\) -> Outcome \{/);
  assert.match(text, /\nfn short\(mut chain: Chain\) -> Outcome \{/);
});
test("a project may have chain cases and a test worker of a library", async () => {
  const files = project(signature, { ...suite, worker: { library: "rules", output: "site/tests.wasm" }, artifacts: ["site/tests.wasm"] });
  files.set("service/Cargo.toml", encode('[package]\nname = "issue"\nversion = "0.1.0"\n[dependencies]\nrules = { path = "../rules" }\n'));
  files.set("rules/Cargo.toml", encode('[package]\nname = "rules"\nversion = "0.1.0"\n'));
  files.set("rules/src/lib.rs", encode("#[test]\nfn adds() {}"));
  const { outputs } = await discover(files);
  assert.deepEqual([...outputs.keys()].sort(), ["rust-tests/issue.wasm.json", "site/tests.wasm.json"]);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(outputs.get("site/tests.wasm.json"))), [["lib.rs", "adds"]]);
});
