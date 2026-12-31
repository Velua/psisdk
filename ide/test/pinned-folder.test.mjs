import assert from "node:assert/strict";
import test from "node:test";
import { chosenFolder, networkFolder, networkPage } from "../pinned-folder.mjs";
import { guestCrate } from "../platform.mjs";
import { testerFile } from "../tester.mjs";

// What a folder picker hands over: each file with its path from the folder's parent.
const pick = (...paths) => paths.map(path => ({ name: path.split("/").at(-1), webkitRelativePath: path }));
const wrong = "not the folder";

test("a chosen folder is the files directly inside it, by name", () => {
  const files = chosenFolder(pick("t/index.json", "t/psitestw.wasm", "t/Tokens.psi"), testerFile, 4, wrong);
  assert.deepEqual([...files.keys()], ["index.json", "psitestw.wasm", "Tokens.psi"]);
  assert.equal(files.get("Tokens.psi").webkitRelativePath, "t/Tokens.psi");
  assert.equal(chosenFolder([], testerFile, 4, wrong).size, 0);
});

test("a folder inside it, a name twice, a name the lock's kind does not hold or one file too many is refused", () => {
  for (const paths of [
    ["t/index.json", "t/more/Tokens.psi"],
    ["index.json"],
    ["t/index.json", "t/index.json"],
    ["t/index.json", "t/.DS_Store"],
    ["t/index.json", "t/abi.json"],
    ["t/index.json", "t/psitestw.wasm", "t/A.psi", "t/B.psi", "t/C.psi"],
  ]) assert.throws(() => chosenFolder(pick(...paths), testerFile, 4, wrong), { message: wrong }, paths.join(" "));
  // A platform's folder holds its manifest and libraries of Psibase, and no package.
  const platform = name => name === "abi.json" || guestCrate(name);
  assert.equal(chosenFolder(pick("p/abi.json", "p/libpsibase-7c12e19a869fc23d.rlib"), platform, 3, wrong).size, 2);
  assert.throws(() => chosenFolder(pick("p/abi.json", "p/Tokens.psi"), platform, 3, wrong), { message: wrong });
});

test("only the page a network serves as its PsiDE is a network's page", () => {
  for (const host of ["pside.example.net", "pside.devchain.localhost:8793", "pside.localhost:8080"])
    assert.equal(networkPage({ host }), true, host);
  for (const host of ["127.0.0.1:8080", "localhost:8080", "home.example.net", "example.net", "pside", ""])
    assert.equal(networkPage({ host }), false, host);
  // Node has no location: neither has a program that only checks a folder.
  assert.equal(networkPage(), false);
});

// A file store that answers as a network's does: a folder listing by its
// handle, 200 names a page, and a file's bytes by the file's own handle.
const origin = "https://pside.example.net";
const folder = "bafybei" + "a".repeat(51) + "a";
const id = n => "bafkrei" + String.fromCharCode(97 + n).repeat(51) + "a";
function store(entries, bytes, change = {}) {
  const asked = [];
  globalThis.location = { host: "pside.example.net", origin };
  globalThis.fetch = async (url, options) => {
    const at = new URL(url);
    asked.push(at.pathname + at.search);
    assert.equal(at.origin, origin);
    assert.equal(options.credentials, "same-origin");
    assert.equal(options.redirect, "error");
    const name = at.pathname.replace("/proxy/ipfs/ipfs/", "");
    if (name === folder) {
      const after = at.searchParams.get("after");
      const from = after ? entries.findIndex(e => e.name === after) + 1 : 0;
      const page = entries.slice(from, from + 200);
      return new Response(JSON.stringify({ id: folder, count: entries.length, entries: page,
        hasNextPage: from + 200 < entries.length, endCursor: page.at(-1)?.name ?? "", ...change }));
    }
    return bytes.has(name) ? new Response(bytes.get(name)) : new Response("", { status: 404 });
  };
  return asked;
}
const file = (name, n, size) => ({ name, kind: "file", size, type: "", handle: id(n), encoding: "" });
const limit = name => testerFile(name) ? 16 : 0;
const missing = "Choose the folder.";

test("a network's PsiDE reads a pinned folder from that network's files, by its handle", async t => {
  t.after(() => { delete globalThis.location; delete globalThis.fetch; });
  const bytes = new Map([[id(0), new Uint8Array([1, 2, 3])], [id(1), new Uint8Array(16).fill(7)]]);
  const asked = store([file("index.json", 0, 3), file("Tokens.psi", 1, 16)], bytes);
  const files = await networkFolder(folder, limit, 4, missing);
  assert.deepEqual([...files.keys()].sort(), ["Tokens.psi", "index.json"]);
  assert.deepEqual([...files.get("index.json")], [1, 2, 3]);
  assert.equal(files.get("Tokens.psi").length, 16);
  assert.deepEqual(asked, ["/proxy/ipfs/ipfs/" + folder + "?first=200&after=",
    "/proxy/ipfs/ipfs/" + id(0), "/proxy/ipfs/ipfs/" + id(1)]);
});

test("a folder of more names than a page is read page after page", async t => {
  t.after(() => { delete globalThis.location; delete globalThis.fetch; });
  const entries = [], bytes = new Map();
  for (let n = 0; n < 201; n++) {
    entries.push({ ...file("P" + String(n).padStart(3, "0") + ".psi", 0, 1), handle: id(n % 26) });
    bytes.set(id(n % 26), new Uint8Array([9]));
  }
  const asked = store(entries, bytes);
  assert.equal((await networkFolder(folder, limit, 255, missing)).size, 201);
  assert.equal(asked[1], "/proxy/ipfs/ipfs/" + folder + "?first=200&after=P199.psi");
});

test("an answer that is not the folder of this kind is refused before its files are asked for", async t => {
  t.after(() => { delete globalThis.location; delete globalThis.fetch; });
  const good = [file("index.json", 0, 3)];
  const bytes = new Map([[id(0), new Uint8Array([1, 2, 3])]]);
  const cases = [
    [[file("index.json", 0, 3), file("abi.json", 1, 3)], {}, 4],           // a name of another kind
    [[file("index.json", 0, 17)], {}, 4],                                    // more bytes than its kind allows
    [[file("index.json", 0, 0)], {}, 4],                                     // an empty file
    [[{ ...file("index.json", 0, 3), kind: "folder" }], {}, 4],              // a folder inside
    [[{ ...file("index.json", 0, 3), encoding: "br" }], {}, 4],              // stored in another form
    [[{ ...file("index.json", 0, 3), handle: "bafkreitooshort" }], {}, 4],   // no file handle
    [[file("index.json", 0, 3), file("index.json", 0, 3)], {}, 4],           // a name twice
    [[file("index.json", 0, 3), file("A.psi", 0, 3)], {}, 1],                // one file too many
    [good, { id: id(5) }, 4],                                                // another folder's listing
    [good, { hasNextPage: true, endCursor: "elsewhere" }, 4],                // a page that leads nowhere
  ];
  for (const [entries, change, most] of cases) {
    const asked = store(entries, bytes, change);
    await assert.rejects(networkFolder(folder, limit, most, missing),
      { message: /^This network's files did not give the folder \(.+\)\. Choose the folder\.$/ });
    assert.equal(asked.length, 1, JSON.stringify(entries));
  }
});

test("a file of more or fewer bytes than the folder lists, or one the network does not hold, is refused", async t => {
  t.after(() => { delete globalThis.location; delete globalThis.fetch; });
  for (const [held, words] of [
    [new Uint8Array(4), /more bytes than the folder lists/],
    [new Uint8Array(2), /fewer bytes than the folder lists/],
    [undefined, /HTTP 404/],
  ]) {
    store([file("index.json", 0, 3)], new Map(held ? [[id(0), held]] : []));
    await assert.rejects(networkFolder(folder, limit, 4, missing), { message: words });
  }
  // The folder itself: a network that does not hold it.
  globalThis.fetch = async () => new Response("", { status: 404 });
  await assert.rejects(networkFolder(folder, limit, 4, missing),
    { message: "This network's files did not give the folder (HTTP 404). Choose the folder." });
});
