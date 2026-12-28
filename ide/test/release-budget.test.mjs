import test from "node:test";
import assert from "node:assert/strict";
import { ReleaseBudget, maxReleaseZip, ordinaryBytes, sdkFileBytes } from "../files.mjs";

test("ordinary site and snapshot bytes share the release limit", () => {
  const budget = new ReleaseBudget();
  budget.add("source/site/sdk/library", ordinaryBytes - 1);
  budget.add("site/app.js", 1);
  assert.equal(budget.finish(), ordinaryBytes);
  assert.throws(() => budget.add("source/file", 1), /64 MiB/);
});

test("the SDK budget needs bootstrap artifacts and a complete release snapshot", () => {
  const budget = new ReleaseBudget();
  assert.throws(() => budget.add("site/sdk/file", sdkFileBytes + 1), /128 MiB/);
  budget.add("site/units/sdk/file", ordinaryBytes + 1);
  assert.throws(() => budget.finish(), /64 MiB/);
  budget.add("psibase.json", 1);
  budget.add("site/sdk/rust/rustc.wasm.br", 1);
  budget.add("site/sdk/self-assets.json", 1);
  assert.equal(budget.finish(), ordinaryBytes + 4);
  assert.throws(() => budget.finish({snapshot: true}), /64 MiB/);
  budget.add("source/app.toml", 1);
  budget.add("source/pside.lock", 1);
  assert.equal(budget.finish({snapshot: true}), ordinaryBytes + 6);
  assert.throws(() => budget.finish({zipBytes: maxReleaseZip}), /overhead/);
  for (let i=0; i<7; ++i) budget.add("site/sdk/"+i, sdkFileBytes);
  budget.add("site/units/sdk/remainder", ordinaryBytes - 3);
  assert.throws(() => budget.add("site/sdk/one-more", 1), /1 GiB/);
  budget.add("source/ordinary", ordinaryBytes - 3);
  assert.throws(() => budget.add("site/app.js", 1), /64 MiB/);
  assert.equal(budget.finish({snapshot: true, zipBytes: maxReleaseZip}), 1088 * 1024 * 1024);
});
