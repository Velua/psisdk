// Maintainer acceptance test. Run against the application built by psidk,
// without serving any SDK files from a separate installation.
// PLAYWRIGHT_CORE and CHROME may identify an existing local test toolchain.
import assert from "node:assert/strict";
import {createReadStream, readdirSync, statSync} from "node:fs";
import {createServer} from "node:http";
import {createRequire} from "node:module";
import {extname, join, relative, resolve, sep} from "node:path";
import {safePath} from "../ide/files.mjs";

const [editor, sample] = process.argv.slice(2);
if (!editor) throw Error("Usage: node tests/hosted-pside.mjs PSIDE_RELEASE [DEVSTORE_RELEASE]");
const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || "playwright-core");
const types = {".mjs":"text/javascript", ".js":"text/javascript", ".wasm":"application/wasm",
  ".css":"text/css", ".svg":"image/svg+xml", ".html":"text/html", ".json":"application/json"};
function bundle(path) {
  const root=resolve(path), files=new Map();
  for (const item of readdirSync(root,{recursive:true,withFileTypes:true})) {
    if (item.isDirectory()) continue;
    assert(item.isFile(),"Only regular files in a built release");
    const file=join(item.parentPath,item.name);
    files.set(safePath(relative(root,file).split(sep).join("/")),file);
  }
  assert(files.has("psibase.json") && files.has("source/app.toml"),"Expected a release with source");
  return {root,files};
}
const ide=bundle(editor);
const fixture=sample && bundle(sample);
assert(ide.files.has("site/offline.js") && ide.files.has("site/units/network/sdk/unit-inventory.json"));

let address;
const server=createServer((req,res)=>{
  if (req.method!=="GET" || req.headers.host!==address) return res.writeHead(403).end();
  let path;
  try { path=decodeURIComponent(new URL(req.url,"http://"+address).pathname); }
  catch { return res.writeHead(400).end(); }
  if (path==="/") path="/index.html";
  const name="site"+path;
  const br=!ide.files.has(name) && ide.files.has(name+".br");
  const file=ide.files.get(br?name+".br":name);
  if (!file) return res.writeHead(404).end();
  res.writeHead(200,{"Content-Type":types[extname(path)] || "application/octet-stream",
    "Content-Length":statSync(file).size,...(br?{"Content-Encoding":"br"}:{})});
  createReadStream(file).pipe(res);
});

async function launch(page,url) {
  await page.goto(url);
  await page.waitForSelector("#state.ok, #state.error",{timeout:120000});
  assert.equal(await page.getAttribute("#state","class"),"ok",await page.textContent("#log"));
  console.log(await page.title(),await page.textContent("#state"));
}

async function verify(page,{root,files}) {
  // A directory picker keeps the incoming package separate from the HTTP
  // server's static root and works with all browser network access disabled.
  await page.evaluate(()=>{
    const input=document.createElement("input");
    input.id="test-release"; input.type="file"; input.webkitdirectory=true;
    document.body.appendChild(input);
  });
  const picker=page.locator("#test-release");
  await picker.setInputFiles(root,{timeout:120000});
  const result=await picker.evaluate(async input=>{
    const bundle=new Map();
    for(const f of input.files){
      const key=f.webkitRelativePath.split("/").slice(1).join("/");
      bundle.set(key,new Uint8Array(await f.arrayBuffer()));
    }
    const worker=new Worker("./worker.mjs",{type:"module"});
    try {
      return await new Promise((resolve,reject)=>{
        worker.onerror=e=>reject(Error(e.message));
        worker.onmessage=({data})=>{
          if(data.error)reject(Error(data.error));
          if(data.progress)console.log(data.progress);
          if(data.report){
            const {ok,summary,bundle,release,counts}=data.report;
            resolve({ok,summary,bundle,release,counts});
          }
        };
        worker.postMessage({seq:1,verify:{files:bundle},buildThreads:2},
          [...bundle.values()].map(v=>v.buffer));
      });
    } finally { worker.terminate(); }
  },undefined,{timeout:900000});
  console.log(JSON.stringify(result));
  assert(result.ok,result.summary);
  assert.equal(result.counts.matched,[...files.keys()].filter(p=>!p.startsWith("source/")).length);
}

async function saveRust(page) {
  return page.evaluate(async()=>{
    const reg=await navigator.serviceWorker.register("/offline.js",{scope:"/__pside_offline__/"});
    const worker=reg.active??reg.waiting??reg.installing;
    if (worker.state!=="activated") await new Promise((resolve,reject)=>{
      worker.addEventListener("statechange",()=>{
        if(worker.state==="activated")resolve();
        if(worker.state==="redundant")reject(Error("Offline install failed"));
      });
    });
    return new Promise((resolve,reject)=>{
      const channel=new MessageChannel();
      channel.port1.onmessage=({data})=>{
        if(data.error)reject(Error(data.error));
        if(data.needed)resolve(data.needed);
      };
      worker.postMessage({op:"save",group:"rust"},[channel.port2]);
    });
  });
}

await new Promise(ok=>server.listen(0,"127.0.0.1",ok));
address="127.0.0.1:"+server.address().port;
const origin="http://"+address;
let browser;
try {
  browser=await chromium.launch({executablePath:process.env.CHROME});
  const page=await browser.newPage();
  await page.route("**/*",route=>route.request().url().startsWith(origin+"/")
      ? route.continue() : route.abort());
  page.on("console",m=>{if(m.type()==="log")console.log(m.text())});
  await launch(page,origin+"/");
  await verify(page,ide);
  if (fixture) {
    const needed=await saveRust(page);
    assert.equal(needed.web,0);
    assert.equal(needed.rust,0);
    await page.context().setOffline(true);
    await launch(page,origin+"/__pside_offline__/");
    assert.equal(await page.evaluate(()=>navigator.onLine),false);
    await verify(page,fixture);
  }
} finally {
  await browser?.close();
  server.close();
}
