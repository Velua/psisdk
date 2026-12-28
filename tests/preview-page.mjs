// node tests/preview-page.mjs with Playwright Core and the two test browsers.
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createRequire} from "node:module";
import {resolve} from "node:path";
import {test} from "node:test";
const require = createRequire(process.env.PLAYWRIGHT_CORE
  ? resolve(process.env.PLAYWRIGHT_CORE, "package.json") : import.meta.url);
const engines = require("playwright-core");
const shell = "data:text/javascript;base64," +
  (await readFile(new URL("../ide/home-shell.mjs", import.meta.url))).toString("base64");

for (const engine of ["chromium", "webkit"]) {
  test(engine + " previews auxiliary scripts in order, offline, inside the frame", async () => {
    const browser = await engines[engine].launch({
      executablePath:engine === "chromium" ? process.env.CHROME : process.env.WEBKIT,
    });
    try {
      const page = await browser.newPage();
      const requests = [], errors = [];
      await page.route("**/*", route => {
        if (route.request().url() === "https://pside.test/")
          return route.fulfill({contentType:"text/html", body:"<!doctype html><body></body>"});
        requests.push(route.request().url());
        return route.abort();
      });
      await page.goto("https://pside.test/");
      await page.context().setOffline(true);
      page.on("pageerror", e => errors.push(e.message));
      const report = await page.evaluate(async mod => {
        const {previewPage} = await import(mod);
        const encode = value => new TextEncoder().encode(value);
        const html = `<!doctype html><html lang="de"><head>
          <script type="module" src="./app.js"></script>
          <script src='/preferences.js' data-live></script>
          <script defer src="settings/helper.mjs?rev=2"></script>
          <link rel="stylesheet" href="/theme/colors.css#test">
          <!-- <script src="other.js"></script> -->
          </head><body class="ready"><p>Test</p></body></html>`;
        const files = new Map([
          ["site/index.html",encode(html)],
          ["site/app.js",encode("throw Error('Wrong entry point')")],
          ["site/preferences.js",encode('window.pref = document.currentScript.hasAttribute("data-live")')],
          ["site/settings/helper.mjs",encode('document.body.dataset.helper = window.pref ? "ok" : "error"')],
          ["site/theme/colors.css",encode("p { color: rgb(15, 30, 45); }")],
          ["site/other.js",encode("throw Error('Unexpected script')")],
        ]);
        const entry = encode('document.body.dataset.module = window.pref ? "ok" : "error"');
        const b64 = data => btoa(String.fromCharCode(...data));
        const frame = document.createElement("iframe");
        frame.setAttribute("sandbox", "allow-scripts allow-forms");
        frame.srcdoc = previewPage(files, entry, b64);
        const unchecked = new Map(files);
        unchecked.set("site/index.html",encode(`<script src="//host.invalid/preferences.js"></script>
          <script src="../preferences.js"></script><script src="https://host.invalid/app.js"></script>
          <script src="%2fpreferences.js"></script><script src="missing.js"></script>`));
        const untouched = !previewPage(unchecked, entry, b64).includes(";base64,");
        document.body.append(frame);
        return {
          sandbox:frame.getAttribute("sandbox"),
          policy:frame.srcdoc.startsWith('<meta http-equiv="Content-Security-Policy"'),
          comments:frame.srcdoc.includes('<!-- <script src="other.js"></script> -->'),
          sourceUnchanged:new TextDecoder().decode(files.get("site/index.html")) === html,
          untouched,
        };
      }, shell);
      assert.deepEqual(report, {
        sandbox:"allow-scripts allow-forms", policy:true,
        comments:true, sourceUnchanged:true, untouched:true,
      });
      const frame = page.frameLocator("iframe");
      await frame.locator('html[lang=de] body.ready[data-module=ok][data-helper=ok]').waitFor({timeout:5000});
      assert.equal(await frame.locator("p").evaluate(p=>getComputedStyle(p).color),"rgb(15, 30, 45)");
      assert.equal(await page.evaluate(()=>window.pref), undefined);
      assert.deepEqual(errors, []);
      assert.deepEqual(requests, []);
    } finally { await browser.close(); }
  });
}

for (const engine of ["chromium", "webkit"]) {
  test(engine + " loads a static module graph with a signed-out Common API", async () => {
    const browser = await engines[engine].launch({
      executablePath: engine === "chromium" ? process.env.CHROME : process.env.WEBKIT,
    });
    try {
      const page = await browser.newPage();
      await page.context().setOffline(true);
      const errors = [];
      page.on("pageerror", e => errors.push(e.message));
      page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
      page.on("request", r => { if (/^https?:/.test(r.url())) errors.push(r.url()); });
      const report = await page.evaluate(async source => {
        const {previewPage} = await import(source);
        const inputs = {
          "site/index.html": `<link rel="modulepreload" href="/common/common-lib.js">
            <script src="/common/preferences.js"></script>
            <script type="module" src="js/start.js"></script>
            <script defer src="ui.js"></script>`,
          "site/js/start.js": `
            import { hello } from "./view.js";
            import "../shared/once.js";
            import { account, clientPlugin, dock, onlyInHome } from "/common/common-lib.js";
            let disabled = false;
            try { clientPlugin(); } catch { disabled = true; }
            window.output = dock.ready.then(async state => hello(
              !onlyInHome() && disabled && (await account.ready) === null &&
              !state.account && !state.supervisor && window.counter === 1));
          `,
          "site/js/view.js": 'export { hello } from "../shared/once.js";',
          "site/shared/once.js": `
            window.counter = (window.counter || 0) + 1;
            export const hello = ok => ok ? "Sign in" : "Failed";`,
          "site/ui.js": "window.output.then(text => document.body.textContent = text);",
        };
        const encode = data => new TextEncoder().encode(data);
        const b64 = data => btoa(String.fromCharCode(...data));
        const files = new Map(Object.entries(inputs).map(([k, v]) => [k, encode(v)]));
        const frame = document.createElement("iframe");
        frame.setAttribute("sandbox", "allow-scripts allow-forms");
        frame.srcdoc = previewPage(files, undefined, b64);
        document.body.append(frame);
        files.set("site/js/start.js", encode('import "./start.js";'));
        let cycle = false;
        try { previewPage(files, undefined, b64); } catch (e) { cycle = /cyclic/.test(e.message); }
        return {cycle,preloads:frame.srcdoc.includes("modulepreload")};
      }, shell);
      assert.deepEqual(report, {cycle:true,preloads:false});
      const frame = page.frameLocator("iframe");
      await frame.getByText("Sign in").waitFor({timeout:5000});
      assert.match(await frame.locator("html").getAttribute("data-scheme"), /^(dark|light)$/);
      assert.equal(await frame.locator("html").evaluate(() => window.origin),"null");
      assert.equal(await page.evaluate(() => window.output),undefined);
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}
