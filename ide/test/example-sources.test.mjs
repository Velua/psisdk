import { readToml } from "../app-plan.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { exampleSource } from "../example-source.mjs";
import { localInput } from "../project.mjs";
import { home, readTree } from "../host.mjs";
import { fingerprint } from "../files.mjs";
import { selectImplementation } from "../app-view.mjs";

const catalog = JSON.parse(new TextDecoder().decode(await localInput("examples/index.json")));
const item = catalog.find((p) => p.folder === "tickets");

test("Tickets offline cache is the full pinned checkout, with the upstream lock and tests", async () => {
  assert.equal(item.source.repository, "https://github.com/gofractally/tickets");
  assert.match(item.source.commit, /^[0-9a-f]{40}$/);
  const files = await exampleSource(item);
  assert.deepEqual(files, await readTree(resolve(home, "examples/tickets")));
  assert.equal(await fingerprint(files), item.source.fingerprint);
  for (const name of ["app.toml", "tests/suite.json", "tests/chain.json", "tests/home.json",
                      "services/tickets.rs", "services/tickets.cpp", "AGENTS.md", "LICENSE"])
    assert.ok(files.has(name), name);
  assert.deepEqual(files.get("pside.lock"), await localInput("sdk/cargo.lock"));
});

test("implementation selection only edits the project copy and returning to Rust is exact", async () => {
  const files = await exampleSource(item);
  const original = new Map(files);
  selectImplementation(files, "cpp");
  assert.deepEqual([...files.keys()].filter(p => files.get(p) !== original.get(p)), ["app.toml"]);
  assert.equal(readToml(files.get("app.toml")).service.source, "services/tickets.cpp");
  selectImplementation(files, "rust");
  assert.deepEqual(files, original);
  files.clear();
  assert.deepEqual(await exampleSource(item), original);
});

test("a partial or modified cached example is refused before opening a project", async () => {
  const read = async name => name.endsWith("/README.md") ? new Uint8Array() : localInput(name);
  await assert.rejects(exampleSource(item, read), /pinned|match/);
  await assert.rejects(exampleSource({...item, files:item.files.slice(1)}), /match/);
  await assert.rejects(exampleSource({...item, source:undefined}), /match/);
  await assert.rejects(exampleSource({...item, files:[...item.files, item.files[0]]}), /match/);
  await assert.rejects(exampleSource({...item, files:["../index.html"]}), /Invalid project path/);
});
