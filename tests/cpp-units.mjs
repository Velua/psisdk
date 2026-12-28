// node --test tests/cpp-units.mjs
import assert from "node:assert/strict";
import {test} from "node:test";
import {readFile} from "node:fs/promises";
import {prepareUnitCpp} from "../ide/unit-cpp.mjs";

const raw=await readFile(new URL("../units/sdk/cargo/cpp-targets.json",import.meta.url));
const {pins,targets}=JSON.parse(raw);
const bytes=t=>new TextEncoder().encode(t);
const read=async name=>{
  if (name==="sdk/cargo/psidk.json") return bytes(JSON.stringify(pins));
  assert.equal(name,"sdk/cargo/cpp-targets.json");
  return raw;
};
function source(account="accounts") {
  return new Map([
    ["app.toml",bytes('account = "'+account+'"\n[service]\nsource="services/Accounts.cpp"\n'+
      '[query]\nsource="services/RAccounts.cpp"\n[plugin]\nsource="client-plugin"\n')],
    ["client-plugin/Cargo.toml",bytes('[package]\nname="test-plugin"\nversion="1.0.0"\n')],
    ["client-plugin/src/lib.rs",bytes("// sample")],
    ["services/Accounts.cpp",bytes("PSIBASE_DISPATCH(SystemService::Accounts)")],
    ["services/RAccounts.cpp",bytes("PSIBASE_DISPATCH(SystemService::RAccounts)")],
    ["services/Rpc.cpp",bytes("// shared implementation")],
    ["native/tools/main.cpp",bytes("// excluded")],
  ]);
}
test("two prepared C++ targets use SDK headers and exclude unrelated native code",async()=>{
  const p=source();
  const {inputs,units}=await prepareUnitCpp(p,read);
  assert.deepEqual([...inputs.keys()],["services/Accounts.cpp","services/RAccounts.cpp","services/Rpc.cpp"]);
  assert.equal(units[0].file,"server/accounts.wasm");
  assert.equal(units[0].info.server,"accounts+1");
  assert.equal(units[1].file,"server/accounts-query.wasm");
  assert.equal(units[1].info.server,null);
  assert(units[1].info.schema.actions.serveSys);
  assert(new TextDecoder().decode(inputs.get("services/Accounts.cpp")).startsWith("#include <services/system/Accounts.hpp>"));
  assert.equal(new TextDecoder().decode(p.get("services/Accounts.cpp")),"PSIBASE_DISPATCH(SystemService::Accounts)");
});
test("reject drift in the compiler and platform pack pins",async()=>{
  for(const key of Object.keys(pins)){
    await assert.rejects(prepareUnitCpp(source(),async name=>
      name==="sdk/cargo/psidk.json"?bytes(JSON.stringify({...pins,[key]:"0".repeat(64)})):read(name)),/matching compiler/);
  }
});
test("the optional project ABI is a check only",async()=>{
  const p=source();
  const info={flags:[],server:"accounts+1",schema:structuredClone(targets.accounts.schema)};
  p.set("services/Accounts.json",bytes(JSON.stringify(info)));
  await prepareUnitCpp(p,read);
  delete info.schema.actions.init;
  p.set("services/Accounts.json",bytes(JSON.stringify(info)));
  await assert.rejects(prepareUnitCpp(p,read),/reference ABI/);
});
test("reject an unknown account, substituted dispatcher, and stale reference header",async()=>{
  await assert.rejects(prepareUnitCpp(source("example"),read),/Missing prepared/);
  const p=source();
  p.set("services/Accounts.cpp",bytes("PSIBASE_DISPATCH(SystemService::RAccounts)"));
  await assert.rejects(prepareUnitCpp(p,read),/Expected PSIBASE_DISPATCH/);
  p.set("services/Accounts.cpp",bytes("#undef PSIBASE_DISPATCH\nPSIBASE_DISPATCH(SystemService::Accounts)"));
  await assert.rejects(prepareUnitCpp(p,read),/override/);
  p.set("native/cpp/include/services/system/Accounts.hpp",bytes("stale"));
  await assert.rejects(prepareUnitCpp(p,read),/Stale native header/);
});
