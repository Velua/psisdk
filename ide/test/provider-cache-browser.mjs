// node test/provider-cache-browser.mjs [chromium|webkit]
// A new context, no network or installed kit. Reload before hydrating.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { readFile } from "node:fs/promises";
const engine = process.argv[2] || "chromium";
const playwright = createRequire(process.env.PLAYWRIGHT_CORE
  ? resolve(process.env.PLAYWRIGHT_CORE, "package.json") : import.meta.url)("playwright-core");
const browser = await playwright[engine].launch();
try {
  const page = await browser.newPage();
  const origin = "http://127.0.0.1:9876/";
  const requests = [];
  await page.route("**/*", async route => {
    const url = route.request().url();
    if (url === origin) return route.fulfill({body:"<!doctype html>",contentType:"text/html"});
    const name = url.slice(origin.length);
    if (!url.startsWith(origin) || !/^(?:provider-cache|provider-packages|provider-cid|files)\.mjs$/.test(name)) {
      requests.push(url);
      return route.abort();
    }
    await route.fulfill({body:await readFile(new URL("../" + name, import.meta.url)), contentType:"text/javascript"});
  });
  await page.goto(origin);
  const state = await page.evaluate(async () => {
    const { folderHandle, thinProject } = await import("./provider-packages.mjs");
    const { primeProviders, openProviders, restoreProviders } = await import("./provider-cache.mjs");
    const enc = value => new TextEncoder().encode(value);
    const contents = new Uint8Array(1024*1024+4);
    contents.set([0,97,115,109]);
    const first = new Map([["module.wasm",contents],["config",enc("a")]]);
    const second = new Map([["module.wasm",contents],["config",enc("b")]]);
    const a = {publisher:"one",handle:await folderHandle(first)};
    const b = {publisher:"two",handle:await folderHandle(second)};
    const lock = packages => enc(JSON.stringify({format:1,packages}));
    const project = new Map([
      ["dependencies.lock",lock({"inputs/view":a,"libraries/view":a})],
      ["ui/templates/demo/app.toml",enc("")],
      ["ui/templates/demo/dependencies.lock",lock({"deps/two":b})],
    ]);
    const refused = async (fn,reason) => {
      try { await fn(); } catch (e) { if (e.message.includes(reason)) return; throw e; }
      throw Error("Expected " + reason);
    };
    await refused(()=>primeProviders(project,()=>first),"CID mismatch");
    await refused(()=>restoreProviders(project),"Missing offline dependency");
    if((await openProviders(project)).size!==3) throw Error("Invalid selection committed a partial import");
    let reads=0;
    const full = await primeProviders(project, pin=>{reads++;return pin.handle===a.handle?first:second;});
    if(reads!==2 || full.size!==9 || thinProject(full).size!==3) throw Error("Bad duplicate or nested mount");
    full.get("inputs/view/module.wasm").fill(1);
    await refused(()=>openProviders(full),"CID mismatch");
    await refused(()=>openProviders(new Map([...project,["inputs/view/config",enc("a")]])),"CID mismatch");
    const copy = await restoreProviders(project);
    if(copy.get("inputs/view/module.wasm")[0]!==0 || full.get("libraries/view/module.wasm")[0]!==0)
      throw Error("Cache or sibling view mutated");
    return {a,b};
  });
  await page.reload();
  const counts = await page.evaluate(async ({a,b})=>{
    const { workingProject, thinProject } = await import("./provider-packages.mjs");
    const { primeDirectoryCache, restoreProviders } = await import("./provider-cache.mjs");
    const enc = (v) => new TextEncoder().encode(v);
    const other = new Map([["dependencies.lock",enc(JSON.stringify({format:1,packages:{"inputs/other":a,"deps/two":b}}))]]);
    const full = await workingProject(other);
    if (full.size!==5 || thinProject(full).size!==1) throw Error("Persistent cache failed");
    const read = req => new Promise((ok,no)=>{req.onsuccess=()=>ok(req.result);req.onerror=()=>no(req.error)});
    const db = await read(indexedDB.open("pside-dependencies-v1"));
    const store = (name,mode="readonly")=>db.transaction(name,mode).objectStore(name);
    const folders = await read(store("directories").count());
    const objects = await read(store("objects").count());
    const id = (await read(store("directories").get(a.handle))).find(([name])=>name==="config")[1];
    await read(store("objects","readwrite").put(enc("x"),id));
    try { await restoreProviders(other); throw Error("Corrupt object accepted"); }
    catch (e) { if(!e.message.includes("Missing offline dependency")) throw e; }
    const selection=["module.wasm","config"].map(name=>{
      const bytes=full.get("inputs/other/"+name);
      return {webkitRelativePath:"exports/"+a.handle+"/"+name,size:bytes.length,arrayBuffer:async()=>bytes.buffer};
    });
    await primeDirectoryCache(selection);
    if((await restoreProviders(other)).size!==5)throw Error("Could not repair from explicit offline import");
    db.close();
    return {folders,objects};
  },state);
  assert.deepEqual(counts,{folders:2,objects:3});
  assert.deepEqual(requests,[]);
  console.log(engine, "verified atomic import, nested mounts, thin snapshots, shared file CIDs, reload, rejection and repair");
} finally {
  await browser.close();
}
