import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parseGraphqlSchema } from "../sdk/pql/index.js";

const json = async (path) =>
  JSON.parse(await readFile(new URL("../" + path, import.meta.url), "utf8"));
const pins = await json("prepare-client-api.lock.json");
const { format, accounts } = await json("sdk/client-api.json");
if (process.env.PSIDE_GIT_CLIENTS || accounts.git) {
  const release = process.env.PSIDE_GIT_CLIENTS
    ? JSON.parse(await readFile(process.env.PSIDE_GIT_CLIENTS, "utf8"))
    : await json("git-clients.lock.json");
  for (const [key, name] of [["git","Git"], ["github","Github"], ["pside","PsiDE"], ...(release.appstore ? [["appstore","AppStore"]] : [])]) {
    pins[key]=[name,release[key].sha256];
  }
}

test("client API reference is tied to reviewed plugins and only exposes reachable types", () => {
  assert.equal(format, 1);
  assert.deepEqual(Object.keys(accounts), Object.keys(pins));
  for (const [account, entry] of Object.entries(accounts)) {
    assert.equal(entry.account, account);
    assert.deepEqual([entry.package, entry.sha256], pins[account]);
    assert(entry.methods.length, account);
    const keys = entry.methods.map((m) => m.interface + "." + m.name);
    assert.equal(new Set(keys).size, keys.length, account);
    assert(!entry.methods.some((m) => m.name === "login"), account);
    for (const t of entry.types) {
      assert(!t.name.startsWith("table."), t.name);
      assert(t.signature, t.name);
      assert.doesNotMatch(t.signature, /@\d+/);
    }
    if (entry.live.length) {
      const fields = parseGraphqlSchema(entry.sdl).definitions.find(
        (t) => t.name === "Query",
      ).fields;
      assert.deepEqual(
        entry.live.map((f) => f.name),
        fields.map((f) => f.name),
      );
      assert.match(entry.liveSha256, /^[a-f0-9]{64}$/);
      assert(entry.methods.some((m) => m.name === "live"));
    }
  }
});

test("native and component clients preserve arguments, results and live fields", () => {
  const method = (app, name) =>
    accounts[app].methods.find((m) => m.name === name);
  assert.deepEqual(method("tokens", "create").args, [
    { name: "precision", type: "u8" },
    { name: "max_issued", type: "String" },
  ]);
  assert.equal(method("tokens", "create").result, "Receipt");
  assert.match(method("tokens", "create").description, /precision/);
  assert.equal(
    accounts.tokens.live.find((f) => f.name === "balancesOf").args[0].type,
    "[Int!]!",
  );
  assert.equal(method("nft", "offers").result, "Connection<Offer>");
  assert.equal(method("ipfs", "app_request").interface, "ipfs.apps");
  assert.equal(method("accounts", "set_code").result, "Option<String>");
  assert.equal(method("home", "settings_read").result, "Option<Vec<u8>>");
  assert.equal(method("appstore", "app").result, "Option<AppPage>");
  assert.equal(
    method("transact", "add-action-to-transaction").interface,
    "transact:plugin/api",
  );
  assert.equal(accounts.transact.kind, "wit");
});

test("the NFT plugin adds incoming offers to the caller's transaction", () => {
  const nft = accounts.nft.methods;
  assert.deepEqual(nft.map(m => m.name), ["offers", "accept", "offer"]);
  assert.deepEqual(nft.find(m => m.name === "accept").args,
    [{ name: "tx", type: "u64" }, { name: "id", type: "u32" }, { name: "memo", type: "String" }]);
});

test("only advertise clients available from this chain's packages", () => {
  assert.deepEqual(Object.keys(accounts).sort(), Object.keys(pins).sort());
  for (const name of ["ai", "pside", "git", "github"]) {
    assert.equal(name in accounts, name in pins);
  }
});
