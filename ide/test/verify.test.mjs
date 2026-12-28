import { projectPlan } from "../app-plan.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readTree } from "../host.mjs";
import { fileURLToPath } from "node:url";
import { createProject } from "../project.mjs";
import { fingerprint } from "../files.mjs";
import { embedSchemas } from "../schema.mjs";
import {
  buildWithArtifacts,
  extractSource,
  verify,
  verifyBundle,
  withSource,
} from "../verify.mjs";

const encode = (value) => new TextEncoder().encode(value);
const json = (data) => JSON.parse(new TextDecoder().decode(data));
const row = (report, path) => report.files.find((f) => f.path === path);
const modify = (data) => {
  const bytes = data.slice();
  bytes[bytes.length - 1] ^= 1;
  return bytes;
};
const miniWasm = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
const project = await createProject("stage");
const release = (await buildWithArtifacts(project)).files;
const folder = withSource(project, release);

test("the app carries a complete Git-independent snapshot, rebuilt against the bundled SDK", async () => {
  assert.deepEqual(extractSource(folder), project);
  const report = await verifyBundle(folder);
  assert.equal(report.status, "verified", report.summary);
  assert.equal(report.ok, true);
  assert.equal(report.locked, true);
  assert.equal(report.source, await fingerprint(project));
  assert.equal(report.release, await fingerprint(release));
  assert.equal(report.sdk, json(project.get("pside.lock")).sdk);
  assert.equal(report.counts.generated, 6);
  for (const path of ["psibase.json", "site/_csp"])
    assert.equal(row(report, path).kind, "generated", path);
  assert.equal(report.counts.matched, release.size);
  assert.equal(row(report, "site/app.js").kind, "generated");
  assert.equal(row(report, "appstore/img/icon.svg").kind, "static");
  assert.ok(
    report.files.every((f) => f.expected === f.actual && f.status === "match"),
  );
  assert.deepEqual(await verify(project, release), report);
  const view = extractSource(folder);
  view.get("index.html")[0] ^= 1;
  assert.deepEqual(extractSource(folder), project);
});

test("an unlocked project can reproduce the bytes with this SDK", async () => {
  const snapshot = new Map(project);
  snapshot.delete("pside.lock");
  const r = await verifyBundle(withSource(snapshot, release));
  assert.equal(r.locked, false);
  assert.equal(r.status, "verified");
  assert.match(r.sdk, /^[a-f0-9]{64}$/);
});

test("each generated, copied, absent and extra file is checked in one run", async () => {
  const candidate = new Map(folder);
  const edits = [
    "site/app.js",
    "site/index.html",
    "site/THIRD-PARTY.txt",
    "profile.json",
    "appstore/img/screenshot-1.jpg",
  ];
  for (const p of edits) candidate.set(p, modify(candidate.get(p)));
  candidate.delete("site/app.css");
  candidate.set("client/extra.wasm", miniWasm);
  const r = await verifyBundle(candidate);
  assert.equal(r.ok, false);
  assert.equal(r.status, "mismatch");
  assert.equal(r.counts.changed, edits.length + 2);
  for (const p of edits) {
    const f = row(r, p);
    assert.equal(f.status, "changed");
    assert.notEqual(f.actual, f.expected);
  }
  assert.equal(row(r, "site/app.css").status, "missing");
  assert.equal(row(r, "client/extra.wasm").status, "unexpected");
});

test("a bundle cannot attest to source or a generated page by shipping a hash or prebuilt copy", async () => {
  const edited = new Map(folder);
  edited.set(
    "source/src/main.tsx",
    encode('throw new Error("never run user code")'),
  );
  const r = await verifyBundle(edited);
  assert.equal(r.status, "mismatch");
  assert.equal(row(r, "site/app.js").status, "changed");
  const external = await verify(project, edited);
  assert.equal(external.status, "mismatch");
  assert.equal(row(external, "source/src/main.tsx").status, "changed");
  edited.set("source/release/site/app.js", folder.get("site/app.js"));
  assert.match((await verifyBundle(edited)).summary, /Remove release\/site\/app.js|shadows generated/);
  const forged = new Map(folder);
  forged.set(
    "source/pside.lock",
    encode(
      JSON.stringify({
        ...json(forged.get("source/pside.lock")),
        sdk: "0".repeat(64),
      }),
    ),
  );
  // The lock takes precedence even when the project layout is invalid.
  forged.set("source/app.toml", encode("broken"));
  const fail = await verifyBundle(forged);
  assert.equal(fail.status, "unavailable");
  assert.match(fail.summary, /another SDK/);
});

test("unknown app, incomplete recipes, duplicate TOML keys and undeclared service inputs fail closed", async () => {
  for (const [input, context] of [
    [release, /No source/],
    [
      new Map([
        ["server/service.wasm", miniWasm],
        ["source/main.cpp", encode("int f();")],
      ]),
      /app.toml/,
    ],
    [
      new Map([
        ...folder,
        ["source/app.toml", encode('account="a"\naccount="b"\n')],
      ]),
      /duplicate|twice|already/i,
    ],
    [
      new Map([
        ...folder,
        ["source/app.toml", encode('account="stage"\nbuild="./unknown.js"\n')],
      ]),
      /build/i,
    ],
    [
      new Map([
        ...folder,
        ["source/psibase.json", encode('{"account":"stage","code":{"server/service.wasm":""}}')],
      ]),
      /Retired project input/,
    ],
    [
      new Map([
        ...folder,
        ["source/app.toml", encode('account="stage"\n[service]\nsource="missing"\n')],
      ]),
      /missing|service/i,
    ],
  ]) {
    const r = await verifyBundle(input);
    assert.equal(r.status, "unavailable", r.summary);
    assert.match(r.summary, context);
    assert.ok(r.files.every((f) => f.status === "unverified"));
  }
});

test("ambiguous tree spellings, shadow directories and nested snapshots are rejected", async () => {
  for (const path of [
    "site",
    "site/app.js.br",
    "sItE/nested.js",
    "source/src/Main.tsx",
    "SOURCE/README.md",
    "source",
    "../escape",
    "site/%2e%2e/x",
    "site//x",
    "site/./x",
    "site/question?a",
    "site/x#y",
    "site/a\\b",
    "site/" + "a".repeat(256),
  ]) {
    const r = await verifyBundle(new Map([...folder, [path, miniWasm]]));
    assert.equal(r.status, "unavailable", path);
    assert.equal(r.ok, false);
  }
  assert.throws(() => withSource(project, folder), /contains/);
  assert.throws(
    () =>
      withSource(
        new Map([...project, ["release/source/x", miniWasm]]),
        release,
      ),
    /reserved/,
  );
  assert.throws(
    () => withSource(new Map([...project, ["key.pem", miniWasm]]), release),
    /private/,
  );
});

test("a script or other opaque binary copied with both trees never counts as compiled", async () => {
  const extra = new Map(project);
  extra.set("app.toml", encode('account = "stage"\n[pages]\nsource = "site"\nentry = "src/main.tsx"\n'));
  extra.set("site/other.js", encode('throw new Error("never called")'));
  extra.set("site/image.jpg", miniWasm);
  extra.set(
    "site/service.wasm",
    embedSchemas(miniWasm, new Map([["rpc.bin", Uint8Array.of(1, 2)]])),
  );
  extra.set("site/rpc.bin", Uint8Array.of(1, 2));
  extra.set("schema/schema.graphql", encode("type Root { x: String }"));
  const b = withSource(extra, (await buildWithArtifacts(extra)).files);
  const r = await verifyBundle(b);
  assert.equal(r.status, "partial");
  assert.equal(r.ok, false);
  assert.equal(r.counts.unverified, 8);
  for (const path of [
    "site/other.js",
    "site/image.jpg",
    "site/service.wasm",
    "site/rpc.bin",
    "source/schema/schema.graphql",
  ])
    assert.equal(row(r, path).status, "unverified");
  assert.equal(row(r, "site/rpc.bin").embeddedIn, "site/service.wasm");
  b.set("site/rpc.bin", Uint8Array.of(2, 1));
  b.set("source/site/rpc.bin", Uint8Array.of(2, 1));
  const mismatch = await verifyBundle(b);
  assert.equal(mismatch.status, "mismatch");
  assert.match(row(mismatch, "site/rpc.bin").reason, /custom section/);
});

test("Tickets requires its source crate even when a prebuilt client is supplied", async () => {
  const app = await readTree(
    fileURLToPath(new URL("../examples/tickets/", import.meta.url)),
  );
  assert.equal(projectPlan(app).manifest.cargo, "tickets-v2");
  app.delete("client/tickets_plugin.rs");
  app.set("client/client-plugin.wasm", miniWasm);
  const report = await verifyBundle(withSource(app, new Map([["client/client-plugin.wasm", miniWasm]])));
  assert.equal(report.status, "unavailable", report.summary);
  assert.match(report.summary, /tickets_plugin.rs|client-plugin/);
  assert.equal(row(report, "client/client-plugin.wasm").status, "unverified");
});

for (const [kind, tool] of [
  ["cpp", "clang.wasm"],
  ["rust", "rustc.wasm"],
]) {
  test(
    "rebuild freestanding " + kind + " Wasm and compare each emitted artifact",
    {
      skip:
        !existsSync(new URL("../sdk/" + kind + "/" + tool, import.meta.url)) &&
        "Optional compiler pack unavailable",
    },
    async () => {
      const source = await createProject("concert", kind);
      const artifact = projectPlan(source).manifest.artifacts[0];
      assert.equal(artifact.kind, kind);
      assert.equal(artifact.path, "site/tables.wasm");
      const built = await buildWithArtifacts(source);
      assert.ok(WebAssembly.validate(built.files.get(artifact.path)));
      const result = await verifyBundle(withSource(source, built.files));
      assert.equal(result.status, "verified", result.summary);
      assert.equal(row(result, artifact.path).kind, "generated");
      built.files.set(artifact.path, modify(built.files.get(artifact.path)));
      const drift = await verify(source, built.files);
      assert.equal(drift.status, "mismatch");
      assert.equal(row(drift, artifact.path).status, "changed");
      source.set("services/duplicate.cpp", encode("int f();"));
      await assert.rejects(buildWithArtifacts(source), /one freestanding module/);
    },
  );
}

test("apply source publication rules to incoming snapshots too", async () => {
  const snapshot = new Map(folder);
  snapshot.set("source/example.pem", encode("example"));
  assert.equal((await verifyBundle(snapshot)).status, "unavailable");
  snapshot.delete("source/example.pem");
  snapshot.set("source/schema.json", encode("{}"));
  assert.equal((await verifyBundle(snapshot)).status, "partial");
});
