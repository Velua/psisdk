import { projectPlan } from "../app-plan.mjs";
import {projectInfo} from "../app-view.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createProject, localInput } from "../project.mjs";
import { profile, checkSDK } from "../provenance.mjs";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fingerprint } from "../files.mjs";
import { home, readTree, createTree } from "../host.mjs";
const decode = (bytes) => new TextDecoder().decode(bytes);
for (const [kind, language, module] of [
  ["react", "web", null],
  ["rust", "rust", "services/my_7_app.rs"],
  ["cpp", "cpp", "services/my_7_app.cpp"],
]) {
  test("starter " + kind + " has the right inputs", async () => {
    const account = module ? "my-7-app" : "hall";
    const p = await createProject(account, kind);
    assert.equal(profile(p), language);
    const {manifest, deployment} = projectPlan(p);
    for (const path of ["pside.json", "psibase.json", "release/psibase.json", "ui/_csp"])
      assert(!p.has(path), path);
    assert(p.has("app.toml"));
    assert(deployment.site["content-policy"]);
    assert.equal(
      deployment.account,
      account,
    );
    const placeholder = /__(?:ACCOUNT|MODULE|APP)__/;
    for (const [path, bytes] of p) {
      assert.doesNotMatch(path, placeholder);
      assert.doesNotMatch(decode(bytes), placeholder, path);
    }
    assert.deepEqual([...p.keys()], [...p.keys()].sort());
    const paths = module
      ? [
          module,
          "ui/My7App.tsx",
          "ui/style.css",
          "ui/index.html",
          "appstore/listing.md",
          "appstore/profile.json",
          "appstore/terms.md",
          "appstore/icon.svg",
          "appstore/banner.svg",
          "appstore/screenshots/screenshot-1.jpg",
          "tests/listing.test.mjs",
          "tests/project.test.mjs",
          "tests/ui.json",
        ]
      : [
          "src/main.tsx",
          "appstore/listing.md",
          "appstore/img/icon.svg",
          "appstore/img/banner.svg",
          "appstore/img/screenshot-1.jpg",
          "test/listing.test.mjs",
          "terms-of-service.md",
          "test/project.test.mjs",
        ];
    for (const path of ["README.md", "AGENTS.md", ...paths])
      assert(p.has(path), path);
    assert.match(decode(p.get("AGENTS.md")), /Home iframe/);
    const entry = decode(p.get(manifest.entry));
    assert.match(entry, /<h1>/);
    assert.doesNotMatch(entry, /<header>.*(?:Dinner planner|Round tables|Launch checklist)/s);
    if (module) {
      assert.equal(manifest.entry, "ui/My7App.tsx");
      assert.equal(manifest[language], module);
      assert.equal(manifest.artifacts[0].source, module);
      assert.deepEqual(projectInfo(p).parts, [
        { role: "module", account, language, source: module },
        {
          role: "ui",
          account,
          language: "tsx",
          source: manifest.entry,
        },
      ]);
      assert(![...p.keys()].some((path) => /^(src|release|test)\//.test(path)));
    }
    assert.equal(
      decode(p.get("pside.lock")),
      decode(await localInput("sdk/" + language + ".lock")),
    );
  });
}
test("do not load unrecognized project names or templates", async () => {
  for (const account of [
    "x-foo",
    "../x",
    "Y",
    "test--app",
    "myapp-",
    "",
    "a".repeat(25),
  ])
    await assert.rejects(createProject(account));
  await assert.rejects(createProject("alpha", "../bad"));
});
test("a change to a compiler input requires a different lock", async () => {
  const files = await createProject("hall");
  await checkSDK(files);
  await assert.rejects(
    checkSDK(files, (name) =>
      name === "engine.mjs" ? new Uint8Array([55]) : localInput(name),
    ),
    /differs/,
  );
});
test("psidk binds a release to the source snapshot and a fresh rebuild", async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), "pside-release-"));
  t.after(() => rm(tmp, { force: true, recursive: true }));
  const src = join(tmp, "hall"),
    out = join(tmp, "out"),
    record = out + ".pside.json";
  await createTree(src, await createProject("hall"));
  const run = (program, args) =>
    execFileSync(program, args, {
      cwd: tmp,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  const cli = (...args) => run(process.env.PSIDK_BIN || join(home, "..", "psidk"), args);
  cli("build", src, "--out", out, "--release");
  const report = JSON.parse(cli("verify", out, "--record", record, "--report", "json"));
  assert(report.ok && report.locked);
  const r = JSON.parse(await readFile(record, "utf8"));
  assert.match(r.source.commit, /^[a-f0-9]{40}$/);
  assert.equal(r.source.files, await fingerprint(await readTree(src)));
  const all = await readTree(out);
  assert.equal(r.release, await fingerprint(all));
  r.release = "0".repeat(64);
  await writeFile(record, JSON.stringify(r));
  assert.throws(() => cli("verify", out, "--record", record), /differs/);
  await writeFile(join(src, "README.md"), "uncommitted");
  const edited = join(tmp, "edited");
  cli("build", src, "--out", edited);
  assert.equal(
    await readFile(join(edited, "source/README.md"), "utf8"),
    "uncommitted",
  );
  await assert.rejects(readFile(edited + ".pside.json"), { code: "ENOENT" });
});
