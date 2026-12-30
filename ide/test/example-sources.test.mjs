import { readToml } from "../app-plan.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { exampleSource } from "../example-source.mjs";
import { localInput } from "../project.mjs";
import { fingerprint } from "../files.mjs";
import { selectImplementation } from "../app-view.mjs";

const bytes = text => new TextEncoder().encode(text);
const sample = new Map([
  ["app.toml", bytes('account = "sample"\n\n[service]\n\n[query]\nsource = "query-service"\n\n[plugin]\n\n[pages]\nentry = "ui/main.tsx"\n')],
  ["Cargo.toml", bytes("[workspace]")],
  ["services/sample.cpp", bytes("// alternate source")],
  ["ui/main.tsx", bytes("export {}")],
  ["README.md", bytes("Demo")],
]);
for (const folder of ["service", "query-service", "client-plugin", "client-plugin/api", "core"]) {
  sample.set(folder + "/Cargo.toml", bytes('[package]\nname = "demo"'));
  sample.set(folder + "/src/lib.rs", bytes("// source"));
}
const item = {
  folder: "sample", name: "Sample", files: [...sample.keys()],
  source: {fingerprint: await fingerprint(sample), commit: "a".repeat(40)},
};
const read = async path => sample.get(path.slice("examples/sample/".length))?.slice();

test("platform installation has no bundled app checkout, optional sources require a fingerprint", async () => {
  assert.deepEqual(JSON.parse(new TextDecoder().decode(await localInput("examples/index.json"))), []);
  assert.deepEqual(await exampleSource(item, read), sample);
  assert.deepEqual(await exampleSource({...item, source: {fingerprint: item.source.fingerprint}}, read), sample);
});

test("implementation selection only edits the project copy and returning to Rust is exact", async () => {
  const files = await exampleSource(item, read);
  const original = new Map(files);
  selectImplementation(files, "cpp");
  assert.deepEqual([...files.keys()].filter(p => files.get(p) !== original.get(p)), ["app.toml"]);
  assert.equal(readToml(files.get("app.toml")).service.source, "services/sample.cpp");
  selectImplementation(files, "rust");
  assert.deepEqual(files, original);
  files.clear();
  assert.deepEqual(await exampleSource(item, read), original);
});

test("a partial or modified cached example is refused before opening a project", async () => {
  const modified = async name => name.endsWith("/README.md") ? new Uint8Array() : read(name);
  await assert.rejects(exampleSource(item, modified), /match/);
  await assert.rejects(exampleSource({...item, files:item.files.slice(1)}, read), /match/);
  await assert.rejects(exampleSource({...item, source:undefined}, read), /match/);
  await assert.rejects(exampleSource({...item, source:{...item.source, commit:"main"}}, read), /match/);
  await assert.rejects(exampleSource({...item, files:[...item.files, item.files[0]]}, read), /match/);
  await assert.rejects(exampleSource({...item, files:["../index.html"]}, read), /Invalid project path/);
});
