// Provider maintainer command. Run offline on a reviewed source export.
// node tools/prepare-cpp.mjs /path/to/sdk/ide /path/to/export /tmp/reflected.json
import {readFile,writeFile,readdir} from "node:fs/promises";
import {join,resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {createHash} from "node:crypto";
import assert from "node:assert/strict";

const [root,provider,destination]=process.argv.slice(2);
assert(root && provider && destination, "Supply an installed SDK ide directory, provider export and JSON destination");
const {runCppService}=await import(pathToFileURL(resolve(root,"cpp-service.mjs")));
const bytes=path=>readFile(join(root,"sdk",path));
const digest=data=>createHash("sha256").update(data).digest("hex");
const pins=JSON.parse(await bytes("cargo/psidk.json"));
const config=JSON.parse(await readFile(join(provider,"cpp-targets.json")));
const entries=Object.entries(config.targets);
assert.equal(entries.length,2);
const [account,primary]=entries.find(([,target])=>target.role==="service")??[];
assert.match(account,/^[a-z][a-z0-9-]{0,23}$/);
const query=config.targets[account+"+1"];
assert.equal(query?.role,"query");
const headers={};
const inputs=new Map();
async function visit(dir) {
  const children=await readdir(join(provider,dir),{withFileTypes:true});
  for(const item of children.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)) {
    const path=dir+"/"+item.name;
    if(item.isDirectory()){
      assert.match(item.name,/^[A-Za-z0-9_-]+$/);
      await visit(path);
    }else {
      assert(item.isFile() && /^[A-Za-z0-9_-]+\.hpp$/.test(item.name),"Unexpected header "+path);
      const data=await readFile(join(provider,path));
      assert(data.length<=4*1024*1024,"Oversized header "+path);
      headers[path]=digest(data);
      inputs.set("work/inputs/"+account+"/"+path,data);
    }
  }
}
await visit("include");
for(const target of [primary,query]) {
  assert.match(target.type,/^[a-zA-Z_][a-zA-Z0-9_]*(?:::[a-zA-Z_][a-zA-Z0-9_]*)*$/);
  assert(Object.hasOwn(headers,"include/"+target.header),"Missing "+target.header);
}
const source="services/reflect.cpp";
const reflection=`#include <${primary.header}>
#include <${query.header}>
#include <psibase/schema.hpp>
extern "C" void __wasm_call_ctors();
template<typename Service> uint64_t reflect() {
    auto schema = psibase::ServiceSchema::make<Service>(Service::service);
    auto text = new std::string(psio::to_ijson(schema));
    return (uint64_t(text->size())<<32) | uint32_t(text->data());
}
extern "C" uint64_t pside_schema(uint32_t index) {
   if(index==0) {
      __wasm_call_ctors();
      return reflect<${primary.type}>();
   }
   return reflect<${query.type}>();
}
`;
inputs.set("work/"+source,new TextEncoder().encode(reflection));
const compiled=await runCppService({
  inputs,
  source,lock:pins,debug:false,
  clang:("--target=wasm32-wasip1 -std=c++23 -fno-exceptions -fno-stack-protector -Os -flto=full "+
    "-DPSIO_EXCEPTIONS_ENABLED=0 -DPSIO_HAVE_SIMDJSON=0 -DPSIO_CODEC_ABORT_HANDLER=psibase_psio_codec_abort "+
    "-DCOMPILING_WASM -DCOMPILING_SERVICE -msign-ext -mnontrapping-fptoint -mbulk-memory -mwide-arithmetic "+
    "-mthread-model single -Werror=date-time -nostdinc -isystem /sdk/platform "+
    "-isystem /sdk/include/wasm32-wasip1/c++/v1 -isystem /sdk/clang -isystem /sdk/include/wasm32-wasip1 "+
    "-isystem /sdk/include -isystem /bindings -isystem /work/inputs/"+account+"/include -c /work/services/reflect.cpp -o /tmp/service.o").split(" "),
  ld:("--stack-first --threads=1 --lto-O2 --no-entry --export=pside_schema -z stack-size=65536 "+
    "--no-merge-data-segments --strip-all /tmp/service.o -L/sdk/lib -lpsibase-service-base -lpsibase "+
    "-lpsibase-service-verbose-abort -lcrypto -lz -lc++ -lc++abi-replacements -lc-simple-malloc "+
    "-lpsibase-service-wasi-polyfill /sdk/lib/rt.a -o /tmp/service.wasm").split(" ")
},console.log);
const mod=await WebAssembly.compile(compiled);
assert.deepEqual(WebAssembly.Module.imports(mod),[{module:"env",name:"abortMessage",kind:"function"}]);
const {exports:helper}=await WebAssembly.instantiate(mod,{
  env:{abortMessage(){throw Error("Service schema reflection aborted.");}}
});
const targets={};
for(const [i,{role,type,header}] of [primary,query].entries()){
  const span=helper.pside_schema(i);
  const size=Number(span>>32n),offset=Number(span&0xffffffffn);
  assert(size>0 && size<1<<20);
  const buf=new Uint8Array(helper.memory.buffer,offset,size);
  const schema=JSON.parse(new TextDecoder("utf8",{fatal:true}).decode(buf));
  const service=i?account+"+1":account;
  assert.equal(schema.service,service);
  assert(schema.actions && (!i || schema.actions.serveSys));
  targets[service]={role,type,header,schema};
}
await writeFile(destination,JSON.stringify({format:1,pins,headers,
  helper:digest(compiled),targets},null,2)+"\n",{flag:"wx"});
console.log("Reflected",Object.keys(targets).join(", "),"from the pinned service headers.");
