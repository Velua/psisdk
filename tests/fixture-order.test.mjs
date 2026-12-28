// Run with PSI_EDITOR=/path/to/installed/ide node --test fixture-order.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";

const directory = process.env.PSI_EDITOR;
const compiler = directory
  ? pathToFileURL(resolve(directory, "test-compiler.mjs"))
  : new URL("../test-compiler.mjs", import.meta.url);
const { compileTests } = await import(compiler.href);

const input = 'import { answer } from "./dep";\nglobalThis.probe = answer;\n';
const files = [
  ["tests/suite.json", JSON.stringify({
    entry: "tests/web.ts",
    mount: { "src/entry.ts": "mount" },
    preamble: { "src/entry.ts": "// fixture preamble" },
  })],
  ["src/dep.ts", "export const answer = 42;"],
  ["src/entry.ts", input],
  ["tests/web.ts", `
    import { mount } from "../src/entry";
    import raw from "../src/entry.ts?raw";
    import data from "../src/entry.ts?bytes";
    import existed from "../pside-test-raw/0.js?exists";
    const before = globalThis.probe;
    mount();
    globalThis.result = {raw, data, existed, before, after: globalThis.probe};
  `],
].map(([path, content]) => [path, new TextEncoder().encode(content)]);

for (const [order, entries] of [["source first", files], ["importer first", [...files].reverse()]]) {
  test(order, async (t) => {
    const project = new Map(entries);
    const { code } = await compileTests(project);
    // Only run our own fixture. Do not execute an application's test bundle in Node.
    const context = {atob};
    runInNewContext(new TextDecoder().decode(code), context, {timeout: 1000});
    const {raw, data, existed, before, after} = context.result;
    await t.test("raw reads the original input", () => assert.equal(raw, input));
    await t.test("bytes read the original input", () => assert.equal(new TextDecoder().decode(data), input));
    await t.test("exists excludes generated modules", () => assert.equal(existed, false));
    await t.test("mount remains explicit", () => {
      assert.equal(before, undefined);
      assert.equal(after, 42);
      assert.equal(new TextDecoder().decode(project.get("src/entry.ts")), input);
    });
  });
}
