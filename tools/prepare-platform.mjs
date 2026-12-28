// Maintainer step. Compile library inputs in the same virtual filesystem as user crates.
// All three source trees must be reviewed before updating the SDK's input inventory.
import { readFileSync as read, readdirSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const [ide, pin, apps, tickets, dest] = process.argv.slice(2).map(p=>resolve(p));
if (!dest) throw Error("usage: node prepare-platform.mjs KIT/ide PIN APP_ROOT TICKETS OUTPUT");
const {cargoTools,lockedDriver}=await import(pathToFileURL(join(ide,"cargo-driver.mjs")));
const tools=await cargoTools();
const graph=JSON.parse(read(join(ide,"sdk/cargo/manifest.json")));
const units=new Map(), project=new Map(), deps=new Map(), provenance={};
for(const {path} of graph.files) {
  const key=/^\/deps\/(?:lib)?(\w+)(?:-[0-9a-f]+)?\.(rlib|wasm)$/.exec(path);
  if(key) {
    const name=key[2]==="rlib" ? key[1] : path.slice(6).split("-")[0];
    deps.set(name,deps.has(name)?null:path.slice(6));
  }
}
function add(dir,root,sub="src/lib.rs",cfg=[]) {
  const manifest=read(join(dir,"Cargo.toml"));
  const [doc]=tools.manifests([manifest.toString()]);
  const name=doc.package.name, externs={};
  for(const dep of Object.keys(doc.dependencies||{}).sort()){
    const alias=dep.replaceAll("-","_");
    const file=deps.get(alias);
    if(!file)throw Error(name+" needs a unique binding for "+alias);
    externs[alias]=file;
  }
  const entries={};
  function include(path,bytes) {
    const key=root+"/"+path;
    project.set(key,bytes);
    entries[key]=hash(bytes);
  }
  include("Cargo.toml",manifest);
  for(const path of readdirSync(dir,{recursive:true}).sort()) {
    if(!/^(?:src\/.*\.(?:rs|txt|md)|schema\.bin|apps\.txt)$/.test(path))continue;
    include(path,read(join(dir,path)));
  }
  if(sub.startsWith("../shared/")){
    const shared=resolve(dir,"../shared");
    for(const f of readdirSync(shared).sort())if(f.endsWith(".rs")){
      const key="Tickets/shared/"+f,bytes=read(join(shared,f));
      project.set(key,bytes);entries[key]=hash(bytes);
    }
  }
  const entry=sub.startsWith("../shared/")?"Tickets/"+sub.slice(3):root+"/"+sub;
  if(!project.has(entry))throw Error("Missing input "+entry);
  provenance[name]={sources:entries,externs};
  units.set(name,{root,entry,cfg,package:doc.package,types:["rlib"],externs});
  deps.set(name.replaceAll("-","_"),"@"+name);
}
const user=join(pin,"packages/user");
for(const path of ["Ipfs/core","Profiles/core","Profiles/service","Ipfs/service","Ipfs/query-service"]) add(join(user,path),path);
if (process.argv.includes("--desktop")) {
  add(join(pin,"rust/psibase_client_plugin"),"psibase_client_plugin","src/lib.rs",['feature="view"']);
  // These crates also link the runtime. They must agree on one crate ID.
  for (const path of ["ClientPicture","Nft/client-plugin/api","Tokens/client-plugin/api"])
    add(join(user,path),path);
  const input=join(pin,"rust/psibase_names/src");
  for(const path of readdirSync(input).sort()) if (/\.(rs|bin)$/.test(path)){
    const key="psibase_names/src/"+path,bytes=read(join(input,path));
    project.set(key,bytes);
    provenance.psibase_client_plugin.sources[key]=hash(bytes);
  }
}
add(join(user,'Ai/client-plugin/api'),'Ai/client-plugin/api');
add(join(pin,"packages/local/XFiles/client/api"),"XFiles/api");
add(join(user,"Ipfs/client-plugin/api"),"Ipfs/api");
for(const app of ["git","github","appstore"])add(join(apps,app,"client-plugin/api"),app+"/api");
add(join(tickets,"core"),"Tickets/core","../shared/tickets_types.rs");
const driver=await lockedDriver({projectRoot:"/work/sdk",graph,project,tools,units,log:console.log,source:()=>true});
const out={compilerSha256:graph.compilerSha256,target:graph.target,files:[],direct:{},bindings:{},provenance};
mkdirSync(join(dest,"files"),{recursive:true});
for(const name of units.keys()){
  const data=await driver.compile(name);
  const sha256=hash(data),symbol=name.replaceAll("-","_"),file="lib"+symbol+"-"+sha256.slice(0,16)+".rlib";
  out.files.push({path:"/deps/"+file,size:data.length,sha256});
  out.direct[symbol]=file;
  const version=units.get(name).package.version;
  out.bindings[symbol]=[{
    filename:file,
    version:typeof version==="string"?version:"0.29.0",
    features:symbol==="psibase_client_plugin"?["view","default"]:[],
  }];
  writeFileSync(join(dest,"files",sha256),data);
  writeFileSync(join(dest,"manifest.json"),JSON.stringify(out,null,2)+"\n");
  console.log(file,data.length);
}
