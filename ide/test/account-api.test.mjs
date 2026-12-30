import test from "node:test";
import assert from "node:assert/strict";
import {
  linkedAccounts,
  apiCatalog,
  apiSections,
  builtAccounts,
} from "../account-api.mjs";
import { projectInfo } from "../app-view.mjs";
import { consumer } from "./fixture-providers.mjs";
const enc = (s) => new TextEncoder().encode(s);
test("one project API per service even when exporting schema copies", () => {
  const schema = enc('{"schema":{"service":"tickets"}}');
  const docs = enc("checked project docs");
  const exported = enc("exported docs");
  const entries = [
    ["source/extra/service.schema.json", enc('{"schema":{"service":"extra"}}')],
    ["interfaces/tickets/service.schema.json", schema],
    ["interfaces/tickets/service.docs.json", exported],
  ];
  assert.equal(builtAccounts(new Map(entries))[0].docs, exported);
  entries.push(
    ["schema/tickets.json", schema],
    ["schema/tickets.docs.json", docs],
  );
  for (const rows of [entries, [...entries].reverse()]) {
    const result = builtAccounts(new Map(rows));
    assert.equal(result.length, 1);
    assert.equal(result[0].path, "schema/tickets.json");
    assert.equal(result[0].docs, docs);
  }
});
test("Tickets combines component, policy and Cargo dependencies, excluding local implementations", async () => {
  const files = await consumer("tickets");
  const { index, clients, issues } = await apiCatalog(files);
  assert.deepEqual(issues, []);
  const rows = linkedAccounts(files, projectInfo(files).parts, index);
  assert.deepEqual(rows.map((r) => r.name).sort(), [
    "accounts",
    "appstore",
    "home",
    "httpserver",
    "ipfs",
    "nft",
    "tokens",
    "transact",
  ]);
  for (const name of ["tokens", "nft", "appstore"]) {
    const row = rows.find((r) => r.name === name);
    assert(row.sources.includes("Cargo.toml"));
    const api = new Map(
      apiSections(index.accounts[name], clients.accounts[name]),
    );
    if (name === "appstore") {
      // There is a Cargo hint, but this project doesn't lock the provider.
      assert.equal(api.size, 0);
    } else {
      assert(api.get("Actions")?.length, name);
      assert.equal(api.has("Client"), false);
      assert.equal(index.accounts[name].handle,
        JSON.parse(new TextDecoder().decode(files.get("dependencies.lock"))).packages["deps/" + name].handle);
    }
    if (name === "tokens") {
      assert(api.get("Queries")?.length);
      assert(api.get("Live queries")?.length);
    }
  }
  assert(
    rows.find((r) => r.name === "nft").sources.includes("services/tickets.cpp"),
  );
  assert(rows.find((r) => r.name === "tokens").reason.includes("Wallet"));
  assert.deepEqual(rows.find((r) => r.name === "appstore").methods, [
    "listIfReady",
  ]);
  assert(
    index.accounts.tokens.actions.some(
      (entry) =>
        entry.name === "transfer" && entry.signature.includes("token_id"),
    ),
  );
});
test("new and imported projects follow edited account declarations, without matching ordinary Rust crates", () => {
  const f = new Map([
    [
      "app.toml",
      enc('account = "day"\n[dependencies]\n"new-account" = "Read events"\n"../bad" = "Unsafe"\nday = "Self"'),
    ],
    [
      "Cargo.toml",
      enc(
        '[dependencies]\nserde = "1"\n[package.metadata.psibase.dependencies]\nNft = "0.29.0"',
      ),
    ],
  ]);
  assert.deepEqual(
    linkedAccounts(f)
      .map((d) => d.name)
      .sort(),
    ["new-account", "nft"],
  );
  f.set("app.toml", enc("{"));
  assert.deepEqual(
    linkedAccounts(f)
      .map((d) => d.name)
      .sort(),
    ["nft"],
  );
  assert.deepEqual(apiSections(undefined, undefined), []);
});
