import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {auditProject, auditRelease} from "../ide/audit-project.mjs";
import {folderHandle} from "../ide/provider-packages.mjs";

const bytes = value => typeof value === "string" ? new TextEncoder().encode(value) : value;
const tree = files => new Map(Object.entries(files).map(([path,b]) => [path, bytes(b)]));
const project = files => tree({
  "app.toml": 'account = "example"\n[pages]\nsource = "site"\n[dependencies]\n"ledger" = "Reads payment history."',
  "site/index.html": "<p>Test</p>",
  ...files,
});
const manifest = name => '[package]\nname = "' + name + '"\n';

test("provider crate names require an actual dependency and preserve the line to inspect", async () => {
  const report = await auditProject(project({
    "rust/api/Cargo.toml": manifest("local-ledger-client-api"),
    "rust/own/Cargo.toml": manifest("example-client-api"),
    "rust/other/Cargo.toml": manifest("helper-core"),
    "fixtures/ledger/Cargo.toml": manifest("ledger-service"),
    "rust/ledger-cli-view/Cargo.toml": manifest("ledger-cli-view"),
  }));
  assert.deepEqual(report.findings.map(f=>[f.rule,f.path,f.line]), [["provider-crate","rust/api/Cargo.toml",2]]);
  assert.equal(report.blocking,0);
  assert.match(report.findings[0].message,/Check for local changes/);
});

test("authenticated exports catch exact provider copies and reject mismatches", async () => {
  const code = "// reusable implementation\n".repeat(25);
  const schema = new Uint8Array(64).fill(255);
  const handle = await folderHandle(tree({"src/lib.rs":code, "schema.bin":schema}));
  const files = project({
    "dependencies.lock": JSON.stringify({format:1,packages:{"libraries/ledger-api":{publisher:"ledger",handle}}}),
    "libraries/ledger-api/src/lib.rs": code,
    "libraries/ledger-api/schema.bin":schema,
    "rust/payment/src/lib.rs":code,
    "rust/special/src/lib.rs":code.replace("reusable","modified"),
    "tests/example/src/lib.rs":code,
    "rust/payment/query.bin":schema,
    "rust/private.key/schema.bin":schema,
  });
  const report = await auditProject(files);
  assert.deepEqual(report.findings.map(f=>[f.rule,f.path]),[
    ["provider-copy","rust/payment/query.bin"],["provider-copy","rust/payment/src/lib.rs"],
  ]);
  assert.match(report.findings[0].message,/libraries\/ledger-api\/schema.bin/);
  const thin = new Map([...files].filter(([path])=>!path.startsWith("libraries/")));
  await assert.rejects(auditProject(thin),/Missing package libraries\/ledger-api.*psidk deps fetch/);
  files.set("libraries/ledger-api/schema.bin",new Uint8Array(64));
  await assert.rejects(auditProject(files),/CID mismatch/);
});

test("binary schema copies span batches, tests and authored JS keep their usual treatment", async () => {
  const same = new Uint8Array(128).fill(195);
  const files = project({
    "a/query.bin":same, "z/schema.bin":same, "b/schema.bin":new Uint8Array(128),
    "tests/schema.bin":same, "ui/old.js":"const old = true;",
  });
  for(let i=0; i<80; ++i) files.set("src/f"+i+".ts",bytes("export const value = "+i));
  const result = await auditProject(files);
  assert.deepEqual(result.findings.map(f=>[f.rule,f.path]),[
    ["typescript-required","ui/old.js"],["schema-copy","z/schema.bin"],
  ]);
  assert.equal(result.blocking,1);
});

test("release warnings only pair provider exports with identical deployed contracts", () => {
  const records = {
    "server/a.schema.json":'{"name":"example"}',
    "server/b.schema.json":'{"name":"example"}',
    "schema/a.docs.json":'{"schemaSha256":"one","docs":"Test"}',
    "schema/schema.bin":new Uint8Array([0,255]),
    "schema/live.bin":new Uint8Array([1,255]),
    "schema/schema.graphql":"a",
    "client-plugin/api/schema.graphql":"b",
    "source/schema/schema.graphql":"a",
  };
  assert.equal(auditRelease(tree(records)).count,0);
  const report = auditRelease(tree({
    ...records,
    "client-plugin/api/schema.bin":new Uint8Array([0,255]),
    "interfaces/a/service.schema.json":'{"schema":{"name":"example"}}',
    "interfaces/a/service.docs.json":'{"schemaSha256":"two","docs":"Test"}',
  }));
  assert.equal(report.count,3);
  assert.ok(report.findings.every(f=>f.generated && f.rule==="release-schema-copy"));
});

test("native audit uses the editor modules, with no second ruleset", async () => {
  const command = await readFile(new URL("../native/src/project/audit-cli.mjs",import.meta.url),"utf8");
  const load = command.replaceAll('from "./', 'from "' + new URL("../ide/",import.meta.url).href);
  const {auditCLI} = await import("data:text/javascript," + encodeURIComponent(load));
  const files = tree({"schema/schema.bin":"foo", "client-plugin/api/schema.bin":"foo"});
  const result = await auditCLI(["--release","dist","--json"], async()=>files);
  assert.deepEqual(JSON.parse(result.text),auditRelease(files));
  assert.equal(result.code,0);
  assert.equal((await auditCLI(["--release","--migrate-deployed","dist"])).code,2);
});

test("only manifest-only native crates pointing to verified external source are exempt", async () => {
  const library = "pub fn expose() {}";
  const handle = await folderHandle(tree({"src/lib.rs":library}));
  const files = project({
    "dependencies.lock": JSON.stringify({format:1,packages:{"libraries/ledger-client-api":{publisher:"ledger",handle}}}),
    "libraries/ledger-client-api/src/lib.rs": library,
    "rust/api/Cargo.toml":manifest("ledger-client-api") + '[lib]\npath = "../../libraries/ledger-client-api/src/lib.rs"',
  });
  assert.equal((await auditProject(files)).count,0);
  files.set("rust/api/src/lib.rs", bytes(library));
  assert.equal((await auditProject(files)).findings[0].rule,"provider-crate");
  files.delete("rust/api/src/lib.rs");
  files.set("rust/api/Cargo.toml",bytes(manifest("ledger-client-api") +
    '[lib]\npath = "../../libraries/ledger-client-api/src/missing.rs"'));
  assert.equal((await auditProject(files)).findings[0].rule,"provider-crate");
});
