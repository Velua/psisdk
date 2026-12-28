import test from "node:test";
import assert from "node:assert/strict";
import { builtAccounts, projectService } from "../account-api.mjs";
import { generateDocs } from "../schema-docs.mjs";
import { readServiceDocs as readDocs } from "../doc-reference.mjs";
import { createHash } from "node:crypto";

const bytes = s => new TextEncoder().encode(s);
const json = value => bytes(JSON.stringify(value));
const schema = {service:"demo+1", types:{types:[]}, actions:{serveSys:{params:{value:{Object:{members:[]}}}}}};
const raw = json(schema);
const wrapped = json({schema});
const source = {path:"docs/demo-rpc.rs", language:"rust", data:bytes(
  "/// @action serveSys\n/// @brief Serve approved requests.\nfn serveSys() {}\n"
)};
const generated = await generateDocs(wrapped, [source]);
// Match unit-interfaces.mjs. The exported wrapper and deployed schema have
// different byte streams, so each has its own documentation digest.
const docs = json({...JSON.parse(new TextDecoder().decode(generated)),
  schemaSha256:createHash("sha256").update(raw).digest("hex")});
const path = "server/demo-query.schema.json";
const manifest = json({account:"demo",code:{"server/demo-query.wasm":"+1"}});

test("named deployment has priority and only attaches documentation for its exact bytes", async () => {
  const entries = [
    ["psibase.json", manifest],
    ["source/server/other.schema.json", json({...schema, service:"other"})],
    ["interfaces/demo+1/service.schema.json", wrapped],
    ["schema/demo-rpc.json", wrapped],
    [path, raw],
    ["schema/demo-rpc.docs.json", docs],
  ];
  for (const order of [entries, [...entries].reverse()]) {
    const rows = builtAccounts(new Map(order));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].path, path);
    assert.equal(rows[0].docs, docs);
    assert.equal((await projectService(rows[0])).actions[0].description, "Serve approved requests.");
  }
  const [row] = builtAccounts(new Map([[path, raw], ["schema/demo-query.docs.json", docs]]));
  assert.equal(row.docs, docs);
  assert.equal((await readDocs(docs, raw)).schemaSha256, "b75bcea31d092967a423bcbd911db351604e8e6a24f5b9a56517d39e238bc710");
});

test("absent, stale and differently wrapped schema notes cannot be attached", async () => {
  const [bare] = builtAccounts(new Map([[path, raw]]));
  assert.equal(bare.docs, undefined);
  assert.equal((await projectService(bare)).actions[0].name, "serveSys");
  await assert.rejects(readDocs(undefined, raw), /Missing/);
  await assert.rejects(readDocs(docs, wrapped), /does not match/);
  await assert.rejects(readDocs(docs, bytes(JSON.stringify(schema)+"\n")), /does not match/);
  await assert.rejects(projectService({...bare, docs:await generateDocs(wrapped,[source])}), /does not match/);
  await assert.rejects(readDocs(json({...JSON.parse(new TextDecoder().decode(docs)), service:"other"}), raw), /does not match/);
  assert.equal(builtAccounts(new Map([["psibase.json",manifest],[path,json({...schema,service:"foreign"})]])).length, 0);
});

test("primary, separate and combined query services show the right SDL", async () => {
  const primary = "server/demo.schema.json";
  const service = json({...schema,service:"demo"});
  const code = {"server/demo.wasm":"","server/demo-query.wasm":"+1"};
  const files = new Map([
    ["psibase.json",json({account:"demo",code})],
    [path,raw],[primary,service],
    ["schema/node.graphql",bytes("type Query { block: String }")],
    ["schema/schema.graphql",bytes("type Query { campaigns: Int }")],
  ]);
  const rows = new Map(builtAccounts(files).map(row=>[row.name,row]));
  assert.equal((await projectService(rows.get("demo"))).queries[0].name,"block");
  assert.equal((await projectService(rows.get("demo+1"))).queries[0].name,"campaigns");
  files.set("schema/schema.bin",bytes("client schema"));
  const cargo = new Map(builtAccounts(files).map(row=>[row.name,row]));
  assert.equal((await projectService(cargo.get("demo"))).queries[0].name,"block");
  assert.equal((await projectService(cargo.get("demo+1"))).queries.length,0);
  files.delete("schema/schema.bin");
  files.delete(path);
  files.set("psibase.json",json({account:"demo",code:{"server/demo.wasm":""}}));
  files.delete("schema/node.graphql");
  assert.equal((await projectService(builtAccounts(files)[0])).queries[0].name,"campaigns");
  assert.equal((await readDocs(generated,wrapped)).service,"demo+1");
});
