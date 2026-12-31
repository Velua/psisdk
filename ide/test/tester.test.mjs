import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { base32, fileNode, folderNode } from "../provider-cid.mjs";
import { readTesterLock, testerFile, testerFiles, testerLock, testerModule, verifyTester } from "../tester.mjs";
import { testPackage } from "../test-package.mjs";

const encode = s => new TextEncoder().encode(s);
const json = v => encode(JSON.stringify(v));
const text = b => new TextDecoder().decode(b);
// The smallest module: a tester folder's module only has to be one.
const module = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);

async function fixture(change = () => {}) {
  const tree = new Map([
    ["index.json", json([{name:"Tokens", file:"Tokens.psi"}, {name:"Accounts", file:"Accounts.psi"}])],
    [testerModule, module],
    ["Accounts.psi", encode("accounts")],
    ["Tokens.psi", encode("tokens")],
  ]);
  change(tree);
  return tree;
}

test("tester lock rejects missing, ambiguous and unrecognized fields", async () => {
  const pin = await testerLock(await fixture());
  assert.deepEqual(readTesterLock(json(pin)), pin);
  for (const value of [undefined, encode(""), json({...pin, format:2}), json({...pin, extra:true}),
    json({...pin, handle:"invalid"}), json({handle:pin.handle}),
    encode('{"format":2,' + JSON.stringify(pin).slice(1))])
    assert.throws(() => readTesterLock(value));
});

test("a tester folder is its module and the packages its index lists, by the folder's handle", async () => {
  const tree = await fixture();
  const pin = await testerLock(tree);
  const nodes = [];
  for (const [name, bytes] of tree) nodes.push({...await fileNode(bytes), name:encode(name)});
  assert.equal(pin.handle, base32((await folderNode(nodes)).cid));
  const {module:found, packages} = await verifyTester(pin, tree);
  assert.equal(found, tree.get(testerModule));
  assert.deepEqual([...packages.keys()].sort(), ["Accounts.psi", "Tokens.psi", "index.json"]);
  assert.deepEqual(testerFiles(tree.get("index.json")), ["index.json", testerModule, "Accounts.psi", "Tokens.psi"]);
});

test("a tester folder with another file set, other bytes or no module is refused", async () => {
  const pin = await testerLock(await fixture());
  await assert.rejects(verifyTester(pin, await fixture(t => t.delete("Tokens.psi"))), /file set/);
  await assert.rejects(verifyTester(pin, await fixture(t => t.set("Extra.psi", encode("x")))), /file set/);
  await assert.rejects(verifyTester(pin, await fixture(t => t.set("Tokens.psi", encode("other")))), /CID mismatch/);
  await assert.rejects(verifyTester(pin, await fixture(t => t.set("Tokens.psi", new Uint8Array()))), /Missing or oversized/);
  await assert.rejects(testerLock(await fixture(t => t.set(testerModule, encode("no module")))), /not a module/);
  await assert.rejects(verifyTester({...pin, abi:"0".repeat(64)}, await fixture()), /tester\.lock/);
  for (const index of [[], {}, [{file:"../Tokens.psi"}], [{file:"Tokens.psi"}, {file:"Tokens.psi"}], [{file:"tokens.wasm"}]])
    assert.throws(() => testerFiles(json(index)));
  for (const name of ["index.json", testerModule, "Tokens.psi"]) assert.equal(testerFile(name), true);
  for (const name of ["abi.json", "Tokens.psi.br", "a/Tokens.psi", ".psi", "tool.mjs"]) assert.equal(testerFile(name), false);
});

// The entries of a stored archive, read back from its directory.
function entries(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), end = bytes.length - 22;
  assert.equal(view.getUint32(end, true), 0x06054b50);
  const out = new Map();
  let at = view.getUint32(end + 16, true);
  for (let i = 0; i < view.getUint16(end + 10, true); i++) {
    assert.equal(view.getUint32(at, true), 0x02014b50);
    assert.equal(view.getUint16(at + 10, true), 0);
    const size = view.getUint32(at + 24, true), name = view.getUint16(at + 28, true), local = view.getUint32(at + 42, true);
    const path = text(bytes.subarray(at + 46, at + 46 + name));
    assert.equal(view.getUint32(local, true), 0x04034b50);
    const data = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    out.set(path, bytes.subarray(data, data + size));
    at += 46 + name;
  }
  return out;
}

const release = (code = {"server/psi.wasm":"", "server/r-psi.wasm":"+1"}) => new Map([
  ["psibase.json", json({account:"psi", code})],
  ["server/psi.wasm", module], ["server/psi.schema.json", json({service:"psi"})],
  ["server/r-psi.wasm", Uint8Array.of(...module, 0)], ["server/r-psi.schema.json", json({service:"psi+1"})],
]);

test("a project's test package holds its services as a package does, with the folder's index", async () => {
  const folder = await testPackage("Psi", release());
  assert.deepEqual([...folder.keys()], ["Psi.psi", "index.json"]);
  const archive = folder.get("Psi.psi"), files = entries(archive);
  assert.deepEqual([...files.keys()],
    ["meta.json", "service/psi.json", "service/psi.wasm", "service/psi/1.json", "service/psi/1.wasm"]);
  const meta = JSON.parse(text(files.get("meta.json")));
  assert.deepEqual(meta, {name:"Psi", version:"0.0.0", scope:"network", description:"Psi, built for its tests",
    depends:[], accounts:["psi", "psi+1"], services:["psi", "psi+1"], exports:[]});
  assert.deepEqual(JSON.parse(text(files.get("service/psi.json"))), {flags:[], server:"psi+1", schema:{service:"psi"}});
  assert.deepEqual(JSON.parse(text(files.get("service/psi/1.json"))), {flags:[], server:null, schema:{service:"psi+1"}});
  assert.deepEqual(files.get("service/psi/1.wasm"), Uint8Array.of(...module, 0));
  const [entry, ...rest] = JSON.parse(text(folder.get("index.json")));
  assert.equal(rest.length, 0);
  assert.deepEqual(entry, {...meta, file:"Psi.psi",
    sha256:createHash("sha256").update(archive).digest("hex"), ipfs:base32((await fileNode(archive)).cid)});
  assert.deepEqual((await testPackage("Psi", release())).get("Psi.psi"), archive);
});

test("a project's test package sends its install steps, in their order, as its account", async () => {
  const steps = [{service:"psi", method:"init"},
    {service:"tokens", method:"create", arguments:{precision:4, maxSupply:"1000000"}}];
  const with_ = install => {
    const files = release();
    files.set("psibase.json", json({...JSON.parse(text(files.get("psibase.json"))), install}));
    return files;
  };
  const files = entries((await testPackage("Psi", with_(steps))).get("Psi.psi"));
  assert.deepEqual([...files.keys()], ["meta.json", "script/postinstall.json",
    "service/psi.json", "service/psi.wasm", "service/psi/1.json", "service/psi/1.wasm"]);
  assert.deepEqual(JSON.parse(text(files.get("script/postinstall.json"))), [
    {sender:"psi", service:"psi", method:"init", data:{}},
    {sender:"psi", service:"tokens", method:"create", data:{precision:4, maxSupply:"1000000"}}]);
  // (no step, no script: the package of an app without steps is as before)
  assert.deepEqual((await testPackage("Psi", with_([]))).get("Psi.psi"), (await testPackage("Psi", release())).get("Psi.psi"));
  for (const bad of [{}, [{method:"init"}], [{service:"psi", method:""}], [{service:"psi", method:"init", sender:"root"}],
    [{service:"psi", method:"init", arguments:[1]}], ["init"]])
    await assert.rejects(testPackage("Psi", with_(bad)), /Invalid install steps/);
});

test("a suite that names a package with the app's pages gets a second one, with the app's folder", async () => {
  const built = release();
  built.set("psibase.json", json({...JSON.parse(text(built.get("psibase.json"))), install:[{service:"psi", method:"init"}]}));
  built.set("site/index.html", encode("<!doctype html>"));
  built.set("site/_spa", encode(""));
  built.set("client/client-plugin.wasm", module);
  const folder = await testPackage("Psi", built, {pages:"PsiPages"});
  assert.deepEqual([...folder.keys()], ["Psi.psi", "PsiPages.psi", "index.json"]);
  // (the project's own package is as it is without the second)
  assert.deepEqual(folder.get("Psi.psi"), (await testPackage("Psi", built)).get("Psi.psi"));
  const own = entries(folder.get("Psi.psi")), files = entries(folder.get("PsiPages.psi"));
  assert.equal([...own.keys()].some(path => path.startsWith("site/")), false);
  // (the same services and steps, and the whole release under the account's name:
  // psibase.json at the folder's top makes it an app's)
  assert.deepEqual([...files.keys()], [...own.keys(), ...[...built.keys()].map(path => "site/psi/" + path).sort()]);
  for (const [path, bytes] of own) if (path !== "meta.json") assert.deepEqual(files.get(path), bytes);
  for (const [path, bytes] of built) assert.deepEqual(files.get("site/psi/" + path), bytes);
  const meta = JSON.parse(text(files.get("meta.json")));
  assert.deepEqual(meta, {...JSON.parse(text(own.get("meta.json"))), name:"PsiPages", description:"PsiPages, built for its tests"});
  const index = JSON.parse(text(folder.get("index.json")));
  assert.deepEqual(index.map(entry => [entry.name, entry.file, entry.sha256]), ["Psi", "PsiPages"].map(name =>
    [name, name + ".psi", createHash("sha256").update(folder.get(name + ".psi")).digest("hex")]));
  for (const pages of ["Psi", "../Psi", "", true])
    await assert.rejects(testPackage("Psi", built, {pages}), /package name|name of its own/);
});

test("a service alone has no server, and a wrong release is refused", async () => {
  const files = entries((await testPackage("Psi", release({"server/psi.wasm":""}))).get("Psi.psi"));
  assert.deepEqual([...files.keys()], ["meta.json", "service/psi.json", "service/psi.wasm"]);
  assert.equal(JSON.parse(text(files.get("service/psi.json"))).server, null);
  await assert.rejects(testPackage("Psi", release({})), /no service/);
  await assert.rejects(testPackage("Psi", release({"server/psi.wasm":"", "server/r-psi.wasm":""})), /service accounts/);
  await assert.rejects(testPackage("Psi", release({"server/psi.wasm":"+256"})), /service accounts/);
  await assert.rejects(testPackage("Psi", release({"server/absent.wasm":""})), /Missing service module/);
  await assert.rejects(testPackage("Psi", release({"server/r-psi.wasm":""})), /another account/);
  await assert.rejects(testPackage("../Psi", release()), /package name/);
});
