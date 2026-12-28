// Maintainer command. Run against an installed SDK, never against an app.
// node tools/prepare-accounts.mjs /path/to/sdk/ide units/sdk/cargo/cpp-targets.json
import {readFile,writeFile} from "node:fs/promises";
import {join,resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {createHash} from "node:crypto";
import {gunzipSync} from "node:zlib";
import assert from "node:assert/strict";

const [root,destination]=process.argv.slice(2);
assert(root && destination, "Supply an installed SDK ide directory and a JSON destination");
const {runCppService}=await import(pathToFileURL(resolve(root,"cpp-service.mjs")));
const bytes=path=>readFile(join(root,"sdk",path));
const digest=data=>createHash("sha256").update(data).digest("hex");
const pins=JSON.parse(await bytes("cargo/psidk.json"));
const pack=await bytes("cpp/service.pack");
// The input recipe in ide/prepare-cpp-service.py fixes the Psibase and Psio pins.
// Recheck those exact binary inputs before running any compiler.
assert.deepEqual(pins,{
  "clang.wasm":"0cda841425f6881dadd5ec6fa08b78b2723ada24899959601f4a2819ddcfdf2f",
  "wasm-ld.wasm":"259aace4f92e118c9d274b933500f6b35bc7e5a23433bde0eccdfa564060b7c4",
  "service.pack":"4d2ee5e6d432a2e4e1eb788c631e7444f3c0ff13ba57f48a60c2c7e31cf9521a"
});
assert.equal(digest(pack),pins["service.pack"]);
const raw=gunzipSync(pack);
const headers={};
for(let i=0;i<raw.length;){
  const n=raw.readUInt32LE(i),size=raw.readUInt32LE(i+4);
  i+=8;
  const path=raw.toString("utf8",i,i+n);
  i+=n;
  if(/^include\/services\/system\/(R?Accounts|AccountIndex)\.hpp$/.test(path))
    headers[path]=digest(raw.subarray(i,i+size));
  i+=size;
}
assert.equal(Object.keys(headers).length,3);
const source="services/reflect.cpp";
const reflection=`#include <services/system/Accounts.hpp>
#include <services/system/RAccounts.hpp>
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
      return reflect<SystemService::Accounts>();
   }
   return reflect<SystemService::RAccounts>();
}
`;
const compiled=await runCppService({
  inputs:new Map([["work/"+source,new TextEncoder().encode(reflection)]]),
  source,lock:pins,debug:false,
  clang:("--target=wasm32-wasip1 -std=c++23 -fno-exceptions -fno-stack-protector -Os -flto=full "+
    "-DPSIO_EXCEPTIONS_ENABLED=0 -DPSIO_HAVE_SIMDJSON=0 -DPSIO_CODEC_ABORT_HANDLER=psibase_psio_codec_abort "+
    "-DCOMPILING_WASM -DCOMPILING_SERVICE -msign-ext -mnontrapping-fptoint -mbulk-memory -mwide-arithmetic "+
    "-mthread-model single -Werror=date-time -nostdinc -isystem /sdk/platform "+
    "-isystem /sdk/include/wasm32-wasip1/c++/v1 -isystem /sdk/clang -isystem /sdk/include/wasm32-wasip1 "+
    "-isystem /sdk/include -isystem /bindings -c /work/services/reflect.cpp -o /tmp/service.o").split(" "),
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
for(const [i,type] of ["Accounts","RAccounts"].entries()){
  const span=helper.pside_schema(i);
  const size=Number(span>>32n),offset=Number(span&0xffffffffn);
  assert(size>0 && size<1<<20);
  const buf=new Uint8Array(helper.memory.buffer,offset,size);
  const schema=JSON.parse(new TextDecoder("utf8",{fatal:true}).decode(buf));
  const service=i?"accounts+1":"accounts";
  assert.equal(schema.service,service);
  assert(schema.actions[i?"serveSys":"newAccount"]);
  targets[service]={role:i?"query":"service",type:"SystemService::"+type,
    header:"services/system/"+type+".hpp",schema};
}
await writeFile(destination,JSON.stringify({format:1,pins,headers,
  helper:digest(compiled),targets},null,2)+"\n");
console.log("Reflected",Object.keys(targets).join(", "),"from the pinned service headers.");
