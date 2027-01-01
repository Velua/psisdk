// node --test tests/unit-roles.mjs
import assert from "node:assert/strict";
import {test} from "node:test";
import {pathToFileURL} from "node:url";
import {resolve} from "node:path";
import {registerHooks} from "node:module";
import {ideOffline,sha256} from "../ide/self-assets.mjs";

// pack_units places the common app-plan source immediately above network/.
const base = new URL("../units/network/units.mjs",import.meta.url);
const hook = registerHooks({resolve(id,context,next) {
  if (context.parentURL===new URL("../units/network/unit-hosted.mjs",import.meta.url).href && id==="../provider-packages.mjs")
    return {shortCircuit:true,url:new URL("../ide/provider-packages.mjs",import.meta.url).href};
  // Markdown ships with the SDK asset pack. Tree grouping must work without
  // invoking it in the source checkout.
  if (!process.env.PSI_EDITOR && id==="./sdk/deps/markdown.js" && context.parentURL?.endsWith("/doc-markdown.mjs"))
    return {shortCircuit:true,url:"data:text/javascript,export function parse(){throw Error('Unexpected Markdown rendering')}"};
  if (context.parentURL===new URL("../units/project.mjs",import.meta.url).href && id==="./files.mjs")
    return {shortCircuit:true,url:new URL("../ide/files.mjs",import.meta.url).href};
  return context.parentURL === base.href && id === "../app-plan.mjs"
    ? {shortCircuit:true,url:new URL("../ide/app-plan.mjs",import.meta.url).href}
    : next(id,context);
}});
const {refreshStarterLocks} = await import("../units/network/unit-hosted.mjs");
const {unitPlan} = await import(base);
const {bytes}=await import("../units/sdk/input.mjs");
const {projectInfo,applicationGroups}=await import(process.env.PSI_EDITOR ? pathToFileURL(resolve(process.env.PSI_EDITOR,"app-view.mjs")).href : "../ide/app-view.mjs");
hook.deregister();
const enc = value => new TextEncoder().encode(value);
const app = body => new Map([["app.toml",enc('account="sample"\n'+body)]]);
function crate(files,path,name,body="") {
  files.set(path+"/Cargo.toml",enc('[package]\nname="'+name+'"\nversion="1.0.0"\n'+body));
  files.set(path+"/src/lib.rs",enc("// test"));
}
const graph = {files:[]};

test("resolve server roles, validator, plugin and named local imports",()=>{
  const files=app(`[service]
source="rust/service"
[query]
source="rust/query"
[index.1]
source="rust/index"
[validate]
source="rust/proof"
[plugin]
source="client-plugin"`);
  crate(files,"rust/service","book");
  crate(files,"rust/query","reader",'[dependencies]\nindexer={path="../index"}');
  crate(files,"rust/index","indexer",'[dependencies]\nledger={path="../service",package="book"}');
  crate(files,"rust/proof","validator",'[dependencies]\nbook={path="../service"}');
  crate(files,"client-plugin","chooser",'[dependencies]\nbook={path="../rust/service"}');
  const plan=unitPlan(files,graph);
  const roles=Object.fromEntries(plan.map(u=>[u.role,u]));
  assert.equal(roles.service.account,"sample");
  assert.equal(roles.query.account,"sample+1");
  assert.equal(roles["index.1"].account,"sample+2");
  assert.equal(roles["index.1"].output,"server/sample-index1.wasm");
  assert.equal(roles["index.1"].externs.ledger,"@book");
  assert.equal(roles.validate.account,"sample+255");
  const info=projectInfo(files);
  assert.equal(info.parts.find(p=>p.role==="index.1").account,"sample+2");
  assert.equal(info.parts.find(p=>p.role==="verify").account,"sample+255");
  const groups=new Map(applicationGroups(files,null,info));
  assert.equal(groups.get("Services").find(p=>p.role==="Index 1").name,"@sample+2");
  assert.equal(roles.plugin.externs.book,"@book");
  assert(plan.indexOf(roles.service)<plan.indexOf(roles["index.1"]));
  assert(plan.indexOf(roles["index.1"])<plan.indexOf(roles.query));
});

test("activate only requested dependencies and unify features from later consumers",()=>{
  const files=app('[service]\nsource="rust/service"\n[plugin]\nsource="client-plugin"');
  crate(files,"rust/service","book",'[dependencies]\nshared={path="../shared",default-features=false}');
  crate(files,"client-plugin","chooser",'[dependencies]\nshared={path="../rust/shared",features=["use-logs"],default-features=false}');
  crate(files,"rust/shared","shared",`[features]
default=["dep:unprepared"]
use-logs=["dep:local-logs","unprepared?/extended"]
[dependencies]
local-logs={path="../local",optional=true}
unprepared={version="1",optional=true}`);
  crate(files,"rust/local","local-logs");
  const plan=unitPlan(files,graph);
  assert.deepEqual(plan.map(u=>u.name),["local-logs","shared","book","chooser"]);
  assert.deepEqual(plan[1].cfg,['feature="use-logs"']);
  assert.equal(plan[1].externs.local_logs,"@local-logs");
  assert(!Object.hasOwn(plan[1].externs,"unprepared"));
});

test("check prepared binding against requested version, features and Rust alias",()=>{
  const files=app("[plugin]");
  crate(files,"client-plugin","chooser",`[dependencies]
local-api={package="ipfs-core",version="^0.3.1",features=["view"]}`);
  const name="libipfs_core-0123456789abcdef.rlib";
  const bound={filename:name,features:["view"],version:"0.3.3"};
  const graph={files:[{path:"/deps/"+name},{path:"/deps/libipfs_core.rlib"}],bindings:{ipfs_core:[bound]}};
  assert.equal(unitPlan(files,graph)[0].externs.local_api,name);
  bound.version="0.4.1";
  assert.throws(()=>unitPlan(files,graph),/No unique SDK binding/);
  bound.version="0.3.3"; bound.features=[];
  assert.throws(()=>unitPlan(files,graph),/No unique SDK binding/);
  delete graph.bindings.ipfs_core;
  assert.throws(()=>unitPlan(files,graph),/ambiguous/);
});

test("reject cycles, escapes, client imports and build hooks",()=>{
  const files=app('[service]\nsource="rust/book"\n[plugin]');
  crate(files,"client-plugin","chooser",'[dependencies]\nbook={path="../rust/book"}');
  crate(files,"rust/book","book",'[dependencies]\nchooser={path="../../client-plugin"}');
  assert.throws(()=>unitPlan(files,graph),/Cyclic/);
  crate(files,"client-plugin","chooser");
  assert.throws(()=>unitPlan(files,graph),/linkable/);
  crate(files,"rust/book","book",'[dependencies]\nchooser={path="../../../chooser"}');
  assert.throws(()=>unitPlan(files,graph),/leaves project/);
  crate(files,"rust/book","book");
  files.set("rust/book/build.rs",enc(""));
  assert.throws(()=>unitPlan(files,graph),/build hook/);
});

test("a worker cdylib must be explicit and cannot replace an existing page",()=>{
  const files=app('[service]\nsource="rust/service"\n[pages]\nsource="site"');
  files.set("site/index.html",enc("example"));
  crate(files,"rust/service","book");
  const worker=name=>'[package.metadata.pside]\nworker="'+name+'"\n[lib]\ncrate-type=["cdylib"]';
  crate(files,"rust/miner","miner",worker("miner"));
  assert.equal(unitPlan(files,graph).find(u=>u.role==="worker").output,"site/miner.wasm");
  const group=new Map(applicationGroups(files)).get("User Interface");
  assert.equal(group.find(p=>p.role==="Web worker").path,"rust/miner/src/lib.rs");
  crate(files,"rust/fork","fork",worker("Miner"));
  assert.throws(()=>unitPlan(files,graph),/overwrite/);
  crate(files,"rust/fork","fork",worker("../miner"));
  assert.throws(()=>unitPlan(files,graph),/Invalid page worker/);
});

test("a test-chain library mounts a project-locked kit without shadowing its source",()=>{
  const files=app("[plugin]");
  crate(files,"client-plugin","chooser",'[dependencies]\nsimulator={path="../runtime"}');
  crate(files,"runtime","simulator",'[package.metadata.pside]\ntest-kit="sandbox"');
  assert.throws(()=>unitPlan(files,graph),/Expected a locked test kit/);
  files.set("dependencies.lock",enc(JSON.stringify({packages:{"inputs/sandbox":{}}})));
  assert.throws(()=>unitPlan(files,graph),/Missing locked test kit/);
  files.set("inputs/sandbox/services.json",enc("{}"));
  files.set("inputs/sandbox/app+255.z",enc("test"));
  assert.equal(unitPlan(files,graph)[0].kit,"inputs/sandbox/");
  files.set("inputs/sandbox/other.wasm",enc("test"));
  assert.throws(()=>unitPlan(files,graph),/Invalid test kit input/);
  files.delete("inputs/sandbox/other.wasm");
  files.set("runtime/kit/services.json",enc("{}"));
  assert.throws(()=>unitPlan(files,graph),/must not override/);
});

test("generated SDK bindings accept a sibling ./ path without accepting traversal",async()=>{
  assert.deepEqual(await bytes("./cargo/cpp-targets.json"),await bytes("cargo/cpp-targets.json"));
  for(const path of ["../reader.wasm","./../reader.wasm","/swc.wasm","./../../app.toml"])
    await assert.rejects(bytes(path),/Invalid project path/);
});

test("starter copies move to the generated kit without changing the source lock",()=>{
  const prior=enc('{"profile":"pside-web","sdk":"old"}');
  const fresh=enc('{"profile":"pside-web","sdk":"new"}');
  const out=new Map([
    ["site/sdk/web.lock",fresh],["site/examples/sample/pside.lock",prior],
    ["site/templates/react/pside.lock",prior],["source/ui/templates/react/pside.lock",prior],
  ]);
  refreshStarterLocks(out);
  assert.equal(out.get("site/templates/react/pside.lock"),fresh);
  assert.equal(out.get("site/examples/sample/pside.lock"),fresh);
  assert.equal(out.get("source/ui/templates/react/pside.lock"),prior);
  out.set("site/templates/other/pside.lock",enc('{"profile":"../escape"}'));
  assert.throws(()=>refreshStarterLocks(out),/Unknown starter/);
});

test("offline inventory names decoded binaries once and includes the bootstrap modules",async()=>{
  const out=new Map([
    ["site/sdk/rust/rustc.wasm.br",enc("compressed")],["site/reader.wasm",enc("reader")],
    ["site/files-handle.wasm",enc("files")],["site/units/network/unit-project.mjs",enc("exports")],
  ]);
  const hashes=new Map();
  for(const [name,data] of [["sdk/rust/rustc.wasm","raw"],["units/network/unit-project.mjs","exports"]])
    hashes.set(name,{hash:await sha256(enc(data)),size:data.length});
  await ideOffline(out,"// worker",'<head><script type="module" src="desk.mjs"></script>',hashes);
  const code=new TextDecoder().decode(out.get("site/offline.js")).split("\n")[0];
  const {files}=JSON.parse(code.slice("const BUILD = ".length,-1));
  assert.deepEqual(files.map(row=>row[0]),["files-handle.wasm","reader.wasm","sdk/rust/rustc.wasm","units/network/unit-project.mjs"]);
  assert.equal(files[2][2],3);
  assert.equal(files[2][3],"rust");
});

test("Application View includes both prepared C++ server units and Rust clients",()=>{
  const files=app('[service]\nsource="services/Accounts.cpp"\n[query]\nsource="services/RAccounts.cpp"\n[plugin]');
  files.set("services/Accounts.cpp",enc("//service"));
  files.set("services/RAccounts.cpp",enc("//query"));
  crate(files,"client-plugin","chooser");
  const info=projectInfo(files);
  assert.equal(info.service?.language,"cpp");
  assert.equal(info.entry,"services/Accounts.cpp");
  assert.equal(info.parts.find(p=>p.role==="query").account,"sample+1");
  assert.equal(info.parts.find(p=>p.role==="plugin").language,"rust");
});

test("hosted examples can reopen after the SDK replaces their build lock", async () => {
  const { refreshStarterCatalog } = await import("../units/network/unit-hosted.mjs");
  const { fingerprint } = await import("../ide/files.mjs");
  const { exampleSource } = await import("../ide/example-source.mjs");
  const starter = new Map([["app.toml", enc('account = "hello"')],
    ["pside.lock",enc('{"profile":"pside-web","sdk":"old"}')]]);
  const fresh = enc('{"profile":"pside-web","sdk":"new"}');
  const name = "site/examples/index.json";
  const files = new Map([["site/sdk/web.lock", fresh],
    [name,enc(JSON.stringify([{folder:"hello",files:[...starter.keys()],source:{fingerprint:await fingerprint(starter)}}]))],
    ...[...starter].map(([key,value])=>["site/examples/hello/"+key,value])]);
  await refreshStarterCatalog(files,fingerprint);
  const [entry] = JSON.parse(new TextDecoder().decode(files.get(name)));
  const restored = await exampleSource(entry, async path=>files.get("site/"+path));
  assert.equal(restored.get("pside.lock"),fresh);
  assert.notEqual(entry.source.fingerprint,await fingerprint(starter));
  files.set("site/examples/hello/missing",enc("hidden"));
  await assert.rejects(refreshStarterCatalog(files,fingerprint), /Incomplete hosted/);
});

test("a source's include_str! of a project file makes that file the unit's; nothing outside the project is named",()=>{
  const files=app('[service]\nsource="rust/service"');
  crate(files,"rust/service","book");
  crate(files,"rust/wire","wire");
  files.set("rust/service/src/lib.rs",enc([
    'const A:&str=include_str!("../../wire/vectors/one.json");',
    'const B:&str=include_str!( "notes/two.txt" , );',
    'const AGAIN:&str=include_str!("../../wire/vectors/one.json");',
    'const GONE:&str=include_str!("../../wire/vectors/none.json");',
    'const OUT:&str=include_str!("../../../../etc/passwd");',
    'const ROOT:&str=include_str!("/etc/passwd");',
  ].join("\n")));
  files.set("rust/wire/vectors/one.json",enc("{}"));
  files.set("rust/wire/vectors/unnamed.json",enc("{}"));
  files.set("rust/service/src/notes/two.txt",enc("two"));
  files.set("etc/passwd",enc("a project file of that name, which no path above reaches"));
  assert.throws(()=>unitPlan(files,graph),/Only Rust source files are allowed under rust\/service\/src/);
  files.delete("rust/service/src/notes/two.txt");
  const [unit]=unitPlan(files,graph);
  assert.deepEqual(unit.files.toSorted(),["rust/service/src/lib.rs","rust/wire/vectors/one.json"]);

  files.set("rust/wire/vectors/one.json",Uint8Array.of(0xff,0xfe));
  assert.throws(()=>unitPlan(files,graph),/is not UTF-8: rust\/wire\/vectors\/one\.json/);
  // (A module that is in no crate's folder: only the include names it.)
  files.set("rust/service/src/lib.rs",enc('const M:&[u8]=include_str!("../../../data/out.wasm").as_bytes();'));
  files.set("data/out.wasm",enc("x"));
  assert.throws(()=>unitPlan(files,graph),/binary inputs are unavailable in Rust units: data\/out\.wasm/);
  files.set("rust/service/src/lib.rs",enc("// no include"));
  assert.equal(unitPlan(files,graph).length,1);
});

test("a test build reads the release's file where a source takes in text at a path the release has; a unit's own files stay the project's",async()=>{
  const {mountUnit}=await import(base);
  const text=bytes=>new TextDecoder().decode(bytes);
  const files=app('[service]\nsource="rust/service"');
  crate(files,"rust/service","book");
  files.set("rust/service/src/lib.rs",enc([
    '#[cfg(pside_test)] const PAGE:&str=include_str!("../../../site/index.html");',
    'const NOTE:&str=include_str!("../../../docs/note.txt");',
  ].join("\n")));
  files.set("site/index.html",enc("the page's source"));
  files.set("docs/note.txt",enc("a note"));
  const [unit]=unitPlan(files,graph);
  assert.deepEqual(unit.files.toSorted(),["docs/note.txt","rust/service/src/lib.rs","site/index.html"]);
  const mounted=async release=>{
    const fs=new Map();
    await mountUnit({root:"/work",fs:{writeFile:(path,bytes)=>fs.set(path,text(bytes))}},unit,files,release);
    return fs;
  };
  // An ordinary build: the project's text.
  assert.equal((await mounted()).get("/work/site/index.html"),"the page's source");
  // A test build: the page as it was built, at the path the source names.
  const release=new Map([["site/index.html",enc("the page as built")],["site/app.js",enc("x")],
    ["rust/service/src/lib.rs",enc("a release never stands for a unit's own source")]]);
  const fs=await mounted(release);
  assert.equal(fs.get("/work/site/index.html"),"the page as built");
  assert.equal(fs.get("/work/docs/note.txt"),"a note");
  assert.match(fs.get("/work/rust/service/src/lib.rs"),/include_str/);
  // (What the unit does not name is not the mount's to write.)
  assert.equal(fs.has("/work/site/app.js"),false);
});
