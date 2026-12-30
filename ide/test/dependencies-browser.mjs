// Run from a prepared kit with PSI_TEST_PROJECTS pointing at the app sources.
// The editor receives a real project folder and its own CID-pinned providers.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createTree, home } from "../host.mjs";
import { pinInterface } from "../interface-project.mjs";
import { createProject } from "../project.mjs";
import { consumer, withProviders } from "./fixture-providers.mjs";

const pw = createRequire(
  process.env.PLAYWRIGHT_CORE
    ? resolve(process.env.PLAYWRIGHT_CORE, "package.json")
    : import.meta.url,
)("playwright-core");
const source = await pinInterface(
  await withProviders(await createProject("hall","react"),await consumer("tickets"),"tokens","nft"),
  {account:"nft",methods:["getNft"]},
);
const root = await mkdtemp(resolve(tmpdir(),"dependencies-"));
const folder = resolve(root,"hall");
const server = spawn(process.env.PSIDK || resolve(home,"../psidk"),["web","--port","0"],{
  stdio:["ignore","pipe","inherit"]
});
try {
  const ready = new Promise((accept,reject)=>{
    let buffer="";
    server.on("error",reject);
    server.on("exit",code=>reject(Error("psidk web exited "+code)));
    server.stdout.on("data",data=>{
      buffer+=data;
      const url=buffer.match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0];
      if(url)accept(url);
    });
  });
  await createTree(folder,source);
  const url=await ready;
  for (const kind of ["chromium","webkit"]) {
    const browser=await pw[kind].launch({
      executablePath:kind==="chromium"?process.env.CHROME:process.env.WEBKIT,
    });
    try {
      const page=await browser.newPage({viewport:{width:1300,height:850}});
      page.setDefaultTimeout(15000);
      const errors=[];
      page.on("pageerror",err=>errors.push(err.message));
      await page.goto(url+"?explore");
      await page.click("#dev-close");
      await page.locator("#directory").setInputFiles(folder);
      await page.waitForFunction(()=>document.querySelector("#project").value.startsWith("user-"));
      const dialog=page.locator("#dependencies");
      const button=name=>dialog.getByRole("button",{name,exact:true});
      const open=async name=>{
        await page.click("#add-dependency");
        await dialog.getByRole("searchbox").fill("@"+name);
        await dialog.locator('[data-dependency="'+name+'"]').click();
      };
      const done=async()=>{
        await page.waitForFunction(()=>!document.querySelector("#dependencies[open]")||
          !!document.querySelector("#dependencies [role=alert]")?.textContent);
        assert.deepEqual((await dialog.locator('[role="alert"]').allTextContents()).filter(Boolean),[]);
        await dialog.waitFor({state:"detached"});
      };
      await open("tokens");
      await dialog.getByLabel("Purpose").fill("Accept payments");
      if(process.env.CHAIN_SHOTS)
        await page.screenshot({path:resolve(process.env.CHAIN_SHOTS,kind+"-dependency.png")});
      await button("Add declaration").click();
      await done();
      await page.locator('[data-account="tokens"]').waitFor();
      await page.locator("#account-api h2").filter({hasText:"@tokens"}).waitFor();
      await page.setViewportSize({width:375,height:695});
      await page.evaluate(()=>document.querySelector("#add-dependency").click());
      await button("In project · 2").click();
      await dialog.locator('[data-dependency="tokens"]').click();
      await dialog.getByText("Accept payments",{exact:true}).waitFor();
      assert(await dialog.evaluate(d=>d.scrollWidth<=d.clientWidth && d.clientHeight<=innerHeight));
      if(process.env.CHAIN_SHOTS)
        await page.screenshot({path:resolve(process.env.CHAIN_SHOTS,kind+"-dependency-small.png")});
      await page.keyboard.press("Escape");
      await page.setViewportSize({width:1300,height:850});
      await open("nft");
      await button("View API →").click();
      await done();
      await page.locator("#account-api h2").filter({hasText:"@nft"}).waitFor();
      await open("tokens");
      await dialog.getByLabel("Required methods").fill("getToken,transfer");
      await button("Add interface").click();
      await done();
      await open("tokens");
      await button("Check compatibility").click();
      await dialog.getByText(/@tokens · exact/).waitFor();
      await button("View bindings").click();
      const select=dialog.getByLabel("Generated file");
      await select.selectOption("rust/src/lib.rs");
      assert.match(await dialog.locator(".binding-view pre").textContent(),/fn getToken/);
      await select.selectOption("cpp/include/services/user/Tokens.hpp");
      assert.match(await dialog.locator(".binding-view pre").textContent(),/transfer/);
      await button("Close").click();
      await page.keyboard.press("Escape");
      await page.click("#build");
      await page.waitForFunction(()=>document.querySelector("#state").textContent!=="Building…");
      assert(await page.locator("#state.ok").count(),await page.locator("#log").textContent());
      await open("tokens");
      await button("Remove declaration").click();
      await done();
      // Removing the runtime purpose keeps the provider visible until unpinned.
      await open("tokens");
      await button("Unpin").click();
      await done();
      await page.waitForSelector('[data-account="tokens"]',{state:"detached"});
      assert.deepEqual(errors,[]);
      console.log(kind,"CID-backed dependency editing, API preview and build passed");
    } finally {
      await browser.close();
    }
  }
} finally {
  if(server.exitCode===null && server.kill())await once(server,"close");
  await rm(root,{recursive:true,force:true});
}
