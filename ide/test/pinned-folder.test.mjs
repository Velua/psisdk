import assert from "node:assert/strict";
import test from "node:test";
import { chosenFolder } from "../pinned-folder.mjs";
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
