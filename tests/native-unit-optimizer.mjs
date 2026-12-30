// Model the native module loader with a deliberately non-idempotent
// optimizer. A second pass must be observable, even for tiny fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, copyFile, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

test('Units passes each native optimized buffer through once, by identity', async t => {
  const root = await mkdtemp(join(tmpdir(), 'psidk-optimizer-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const module = join(root, 'native-unit-optimizer.mjs');
  await copyFile(new URL('../native/src/unit-optimizer.mjs', import.meta.url), module);
  await mkdir(join(root, 'units'));
  await writeFile(join(root, 'units/cargo-opt.mjs'),
    'export const optimizeService = (bytes,level) => Uint8Array.of(...bytes,Number(level));');
  const {optimizedService, optimizeService} = await import(pathToFileURL(module));
  const wasm = Uint8Array.of(0,97,115,109,1,0,0,0);
  assert.throws(() => optimizedService(undefined), /Missing optimized/);
  assert.throws(() => optimizedService(wasm.slice(0,6)), /Missing optimized/);
  const product = optimizedService(wasm);
  const copy = wasm.slice();
  assert.deepEqual(await optimizeService(copy, '0'), Uint8Array.of(...wasm,0));
  assert.equal(await optimizeService(product), wasm);
  assert.deepEqual(await optimizeService(product, '2'), Uint8Array.of(...wasm,2));
});
