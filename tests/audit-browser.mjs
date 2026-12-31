// Maintainer check against an installed SDK. This runs the real CLI, HTTP
// server, module worker and file picker. Set PLAYWRIGHT_CORE if needed.
import assert from "node:assert/strict";
import {spawn, execFileSync} from "node:child_process";
import {writeFileSync, mkdirSync, mkdtempSync, copyFileSync, rmSync} from "node:fs";
import {createRequire} from "node:module";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";

if (!process.argv[2]) throw Error("Usage: node tests/audit-browser.mjs SDK_DIRECTORY");
const {chromium, webkit} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || "playwright-core");
const kit = resolve(process.argv[2]), binary = join(kit, "psidk");
const root = mkdtempSync(join(tmpdir(), "psidk-audit-")), project = join(root, "example");
const env = {...process.env, PSIDK_HOME: kit, PSIDK_DEPENDENCY_CACHE: join(root, "cache")};

async function check(engine, url, expected) {
  const browser = await engine.launch({headless: true});
  try {
    const page = await browser.newPage({serviceWorkers: "block"});
    const errors = [], origin = new URL(url).origin;
    page.on("pageerror", err => errors.push(String(err)));
    await page.route("**/*", route => {
      if (new URL(route.request().url()).origin === origin) return route.continue();
      errors.push("Unexpected external request");
      return route.abort();
    });
    await page.goto(url + "?explore", {waitUntil: "domcontentloaded"});
    await page.waitForFunction(() => document.querySelector("#state")?.textContent === "Ready");
    await page.click("#dev-close");
    await page.click("#open");
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.click("#op-folder")]);
    await chooser.setFiles(project);
    await page.waitForFunction(() => document.querySelector("#project").value.startsWith("user-") &&
      document.querySelector("#state").textContent === "Ready");
    for (const width of [1300, 375]) {
      await page.setViewportSize({width, height: 820});
      await page.click(width > 810 ? "#audit" : "#mobile-audit");
      const finding = page.locator(".audit-finding");
      await finding.waitFor();
      assert.match(await page.textContent("#audit-summary"), /0 blocking · 1 warning/);
      assert.equal(await finding.locator("strong").textContent(),
        expected.severity + " · " + expected.rule + " · " + expected.path + ":" + expected.line);
      assert.equal(await finding.locator("span").textContent(), expected.message);
      await finding.click();
      assert.equal(await page.textContent("#filename"), expected.path);
      assert.equal(await page.locator("#source").evaluate(el => el.selectionStart), "[package]\n".length);
      console.log(engine.name(), width, expected.path, "line", expected.line);
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

let proc;
try {
  mkdirSync(join(project, "rust/api/src"), {recursive: true});
  mkdirSync(join(project, "site"));
  copyFileSync(join(kit, "ide/templates/react/pside.lock"), join(project, "pside.lock"));
  writeFileSync(join(project, "app.toml"),
    'account = "example"\n[pages]\nsource = "site"\n[dependencies]\n"ledger" = "Reads payment history."');
  writeFileSync(join(project, "site/index.html"), "<p>Test</p>");
  writeFileSync(join(project, "rust/api/Cargo.toml"), '[package]\nname = "ledger-client-api"\n');
  writeFileSync(join(project, "rust/api/src/lib.rs"), "pub fn demo() {}\n");
  const report = JSON.parse(execFileSync(binary, ["audit", project, "--json"], {env, encoding: "utf8"}));
  assert.equal(report.count, 1);
  assert.equal(report.findings[0].rule, "provider-crate");
  assert.equal(report.findings[0].line, 2);
  proc = spawn(binary, ["web", "--port", "0"], {env, stdio: ["ignore", "pipe", "inherit"]});
  const url = await new Promise((accept, reject) => {
    proc.once("error", reject);
    proc.once("exit", code => reject(Error("psidk web stopped with code " + code)));
    let message = "";
    proc.stdout.on("data", bytes => {
      message += bytes;
      const match = message.match(/http:\/\/127\.0\.0\.1:\d+\//);
      if (match) accept(match[0]);
    });
  });
  for (const engine of [chromium, webkit]) await check(engine, url, report.findings[0]);
} finally {
  proc?.kill("SIGTERM");
  rmSync(root, {recursive: true, force: true});
}
