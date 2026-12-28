// Verification utility only. Extract a read-only snapshot into target/, without
// checking out, editing, configuring or building in the psibase tree.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { createReader } from '../../../ide/reader.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
if (!process.argv[2]) throw Error('Pass the Psibase git checkout as argument.')
const repo = resolve(process.argv[2])
const sha = '8816592cb489119680efa758d715ec80da942f3b'
const read = createReader(readFileSync(join(root, '../../ide/reader.wasm')))
const projects = [
  ['examples/todo', 'site/src/todo.ts'],
  ['packages/system/AuthAny'],
  ['packages/system/AuthDelegate', 'ui/src/main.ts'],
  ['packages/system/VerifyBr1'],
  ['packages/system/VerifyK1'],
  ['packages/user/BrotliSvc'],
  ['packages/user/Permissions', 'ui/src/main.tsx']
]
const target = join(root, 'target')
mkdirSync(target, {recursive: true})
const scratch = mkdtempSync(join(target, 'ref-'))
const cwd = join(scratch, 'rust/app-build')
const bytes = file => readFileSync(join(cwd, file))
const text = file => bytes(file).toString('utf8')
const write = (path, data) => writeFileSync(join(cwd, path), data)

try {
  const archive = execFileSync('git', ['-C', repo, 'archive', sha,
    'rust/app-build/src/lib.rs', 'rust/app-build/src/manifest.rs', 'rust/app-build/src/plan.rs',
    'rust/app-build/tests/app_toml.rs', 'CMakeLists.txt', 'packages/user/Ipfs/query-service/src/site.rs',
    ...projects.map(([project]) => project)], {maxBuffer: 16 * 1024 * 1024})
  execFileSync('tar', ['-xf', '-', '-C', scratch], {input: archive})
  for (const [file, sum] of [
    ['lib', '08de416a3def8644e31d9728a85099f4ec1a4cff4dc96e0c8e546b3417156029'],
    ['plan', '6426266536c113b0413f3832e55029e3a3409014a511c85c39cd0192d1b422f5'],
    ['manifest', '4b822c2de7a72d2eb13787673812b35e1c3e95867d3936c7a56a41b25d288559']
  ]) assert.equal(createHash('sha256').update(bytes('src/'+file+'.rs')).digest('hex'), sum)
  assert.deepEqual(bytes('src/manifest.rs'), readFileSync(join(root, 'src/manifest.rs')))
  // Compile the original reader, plan, manifest and tests. Omit unrelated build
  // modules, so testing requires only the TOML dependencies in our offline lock.
  const lib = text('src/lib.rs')
  write('src/lib.rs', 'mod manifest; mod plan; pub use manifest::manifest; pub use plan::plan;\n' +
    lib.slice(lib.indexOf('use std::fmt;')))
  for (const name of ['Cargo.toml', 'Cargo.lock']) {
    write(name, readFileSync(join(root, name), 'utf8').replace('app-reader-preview', 'app-build'))
  }
  write('src/main.rs', `
    fn main() {
        let dir = std::env::args_os().nth(1).unwrap();
        let app = app_build::read(std::path::Path::new(&dir)).unwrap();
        print!("{}", app_build::manifest(&app));
    }
  `)
  const env = {...process.env, CARGO_TARGET_DIR: join(target, 'native-reference')}
  execFileSync('cargo', ['test', '--locked', '--offline', '--test', 'app_toml', '--quiet'],
    {cwd, env, stdio:'inherit'})
  for (const [project, entry] of projects) {
    const dir = join(scratch, project)
    const app = readFileSync(join(dir, 'app.toml'), 'utf8')
    const files = readdirSync(dir, {recursive: true, withFileTypes: true}).filter(f => f.isFile())
      .map(f => join(f.parentPath, f.name).slice(dir.length + 1))
    const expected = execFileSync(join(env.CARGO_TARGET_DIR, 'debug/app-build'), [dir])
    if (entry) assert.throws(() => read(app, files), {line: app.split('\n').findIndex(x => x.startsWith('build = ')) + 1})
    // Deliberate migration of three command-built pages, in memory only.
    const source = entry ? app.replace(/^build = .*\noutput = .*$/m, 'entry = "' + entry + '"') : app
    // Two C++ descriptions still have the previous archive keys. Test the
    // manifest only, with a sample handle from Ipfs/FORMAT.md as a parser
    // fixture. This is deliberately never used as an archive or fetched.
    const migrated = source.replace(/^git = .*\ncommit = .*\nsha256 = .*$/m,
      'handle = "bafybeihridvrm2nvexia4tedgnkw5k4bb3k56ee5v4g62s32fec2j3jodi"')
    if (migrated !== source) assert.throws(() => read(source, files), /git/)
    const plan = read(migrated, files)
    assert.deepEqual(Buffer.from(plan.manifest), expected, project)
    if (entry) assert.equal(plan.pages.entry, entry)
    for (const unit of plan.units.filter(u => u.language === 'rust')) {
      assert.ok(read.cargo(readFileSync(join(dir, unit.source, 'Cargo.toml'))).package.name)
    }
    if (project === 'examples/todo') assert.deepEqual(expected, readFileSync(join(dir, 'psibase.json')))
    console.log(project, expected.length, createHash('sha256').update(expected).digest('hex'))
  }
} finally {
  rmSync(scratch, {recursive: true, force: true})
}
