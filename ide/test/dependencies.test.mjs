import { projectPlan, readToml } from "../app-plan.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { consumer, withProviders } from "./fixture-providers.mjs";
import { projectInfo, selectImplementation } from "../app-view.mjs";
import { apiCatalog, linkedAccounts } from "../account-api.mjs";
import { dependencyPicker } from "../dependencies.mjs";
import { pinInterface } from "../interface-project.mjs";
import { createProject } from "../project.mjs";
import { sourceLayout } from "../layout.mjs";
import { validateCargo } from "../cargo.mjs";
import { buildWithArtifacts, verify, verifyBundle, withSource } from "../verify.mjs";

const encode = (s) => new TextEncoder().encode(s);
const read = (files, path = "psibase.json") =>
  JSON.parse(new TextDecoder().decode(files.get(path)));
const tickets = await consumer("tickets");
const catalog = await apiCatalog(await withProviders(tickets,await consumer("appstore"),"profiles"));
const picker = (files) =>
  dependencyPicker({ files, ...catalog, parts: projectInfo(files).parts });
const single = text => new Map([["app.toml", encode(text)], ["main.tsx", encode("export {};")]]);
const source = files => readToml(files.get("app.toml"));

test("Tickets edits are restricted to the runtime manifest for both implementations", async () => {
  const files = new Map(tickets);
  const before = new Map(files),
    m = picker(files);
  for (const account of ["tickets", "tickets+1", "tickets+255"])
    assert.throws(() => m.apply(account, "remove"), /external/);
  assert.throws(() => m.apply("appstore", "remove"), /required/);
  assert.throws(() => m.apply("tokens", "add"), /already/);
  assert.throws(() => m.apply("profiles", "add", "X".repeat(161)), /160/);
  assert.deepEqual(files, before);
  m.apply("profiles", "add", "  Help attendees find a seat  ");
  const after = source(files);
  assert.equal(after.dependencies.profiles, "Help attendees find a seat");
  assert.deepEqual(
    after.dependencies.nft,
    source(before).dependencies.nft,
  );
  assert.throws(() => m.apply("profiles", "remove"), /changed/);
  picker(files).apply("tokens", "remove");
  const linked = linkedAccounts(files, projectInfo(files).parts, catalog.index);
  assert(
    linked.some(
      (d) => d.name === "tokens" && !d.sources.includes("app.toml"),
    ),
  );
  picker(files).apply("profiles", "remove");
  assert(!Object.hasOwn(source(files).dependencies, "profiles"));
  for (const [path, data] of before)
    if (path !== "app.toml") assert.equal(files.get(path), data, path);
  for (const implementation of ["rust", "cpp"]) {
    selectImplementation(files, implementation);
    const inputs = sourceLayout(files);
    validateCargo(
      inputs,
      projectPlan(files).manifest,
      read(inputs, "release/psibase.json"),
    );
  }
});

const base = 'account = "hall" # keep this comment\r\n\r\n[pages]\r\nentry = "main.tsx"\r\n';
test("TOML edits preserve unrelated lines, inline comments and CRLF endings", () => {
  const input = base + '[dependencies]\r\n"nft" = "Read offers" # verified\r\n';
  const files = single(input);
  assert.throws(() => picker(files).apply("tokens", "add"), /purpose/);
  assert.equal(picker(files).apply("tokens", "add", 'Accept "payment"'), "app.toml");
  assert.deepEqual(source(files).dependencies, {nft:"Read offers", tokens:'Accept "payment"'});
  assert.match(new TextDecoder().decode(files.get("app.toml")), /\r\n"tokens" =/);
  picker(files).apply("tokens", "remove");
  assert.deepEqual(files, single(input));
  for (const name of ["ipfs"])
    assert.throws(() => picker(files).apply(name, "add", "Automatic"), /external/);
  const absent = single(base);
  picker(absent).apply("tokens", "add", "Accept payment");
  assert.equal(source(absent).dependencies.tokens, "Accept payment");
});

test("refuse invalid, ambiguous and stale edits without mutating the project", () => {
  for (const text of [
    "{}",
    "bad",
    base + "[dependencies]\nnft = 2",
    base + '[dependencies]\nnft = "one"\n"nft" = "two"',
    base + '[dependencies]\n"../bad" = "not an account"',
    base + '[dependencies]\ntokens = {reason = 4}',
    base + '[dependencies]\n__proto__ = "forbidden"',
  ]) {
    const files = single(text);
    assert.throws(() => picker(files), undefined, text);
    assert.deepEqual(files, single(text));
  }
  const files = single(base);
  const m = picker(files);
  assert.throws(() => m.apply("no-such-sdk-account", "add"));
  files.set("psibase.json", encode("{}"));
  assert.throws(() => picker(files), /Retired/);
  assert.throws(() => m.apply("tokens", "add"), /changed/);
});

test("a starter with a new dependency builds and verifies with the same SDK", async () => {
  const files = await pinInterface(await withProviders(await createProject("hall", "react"),tickets,"tokens"),
    {account:"tokens",methods:["getToken"]});
  picker(files).apply("tokens", "add", "Show balances");
  const built = await buildWithArtifacts(files);
  assert.equal(read(built.files).dependencies.tokens.reason, "Show balances");
  // The app snapshot must not include its provider. A bare Node test has
  // no IndexedDB or native cache, so supply the independently verified view.
  const bundle = withSource(files, built.files);
  const missing = await verifyBundle(bundle);
  assert.equal(missing.ok, false);
  assert.match(missing.summary, /Missing package deps\/tokens/);
  const report = await verify(files,bundle);
  assert(report.ok, report.summary);
});
