// The same assertions run inside Node, WebKit and Chromium.
export function cases(createReader, bytes) {
  let checks = 0
  function check(condition, label) {
    if (!condition) throw new Error('check failed: ' + label)
    checks++
  }
  const module = new WebAssembly.Module(bytes)
  check(WebAssembly.Module.imports(module).length === 0, 'module has no host imports')
  const read = createReader(module)
  const files = new Set([
    'service/Cargo.toml', 'client-plugin/Cargo.toml', 'site/index.html',
    'ui/main.ts', 'src/Q.cpp', 'src/z.cpp', 'src/a/f.cpp', 'src/.skip/m.cpp', 'src/.n.cpp',
    'src/main.rs', 'include/foo.hpp', 'libraries/manual/src/x.cpp', 'index252/Cargo.toml',
    'nodelocal/Cargo.toml', 'validate/Cargo.toml', 'cli/Cargo.toml', 'profile.json',
    'terms-of-service.md', 'appstore/icon.png', 'ui/approve.ts'
  ])
  const source = `
account = "shop"
name = "shop-store"
[plugin]
[index.252]
[nodelocal]
[validate]
[cli]
[query]
source = "src/"
uses = ["manual", "remote"]
stack-size = 32_768
[service]
[lib.remote]
handle = "bafybeihridvrm2nvexia4tedgnkw5k4bb3k56ee5v4g62s32fec2j3jodi"
locations = ["https://example.invalid/org/foo"]
include = "inc"
include-as = "foo"
sources = ["src/a.c"]
defines = ["NO_FLOAT=1"]
[pages]
entry = "ui/main.ts"
source = "site"
single-page = true
[pages.policy]
connect-src = "'self' example.invalid"
[dependencies]
tokens = 'shares "αβ" 🦀'
`
  const plan = read(new TextEncoder().encode(source), files)
  const { units, pages, libraries, dependencies, carried } = plan
  check(plan.account === 'shop' && plan.name === 'shop-store', 'account and project')
  check(units.map(u => u.role).join() === 'service,query,index.252,validate,nodelocal,plugin,cli', 'role order')
  check(units[0].language === 'rust' && units[0].source === 'service' && !units[0].sources.length, 'Rust folder')
  check(units[1].language === 'cpp' && units[1].sources.join() === 'src/Q.cpp,src/a/f.cpp,src/z.cpp', 'sorted non-hidden C++')
  check(units[1].ownHeaders === 'include' && units[1].stackSize === 32768, 'C++ settings')
  check(units[4].file === 'server/nodelocal.wasm' && units[5].file === 'client/client-plugin.wasm.br', 'non-code output names')
  check(pages.entry === 'ui/main.ts' && pages.source === 'site' && pages.singlePage, 'bundle and static files')
  check(pages.policy.includes("connect-src 'self' example.invalid;") && pages.policy.includes("default-src 'self';"), 'policy override')
  check(libraries[0].origin.folder === 'libraries/manual' && libraries[1].usedBy[0] === 'query', 'library users')
  const remote = libraries[1].origin
  check(remote.locations[0].endsWith('/org/foo') && remote.includeAs === 'foo' && remote.sources[0] === 'src/a.c'
    && remote.defines[0] === 'NO_FLOAT=1' && remote.handle === 'bafybeihridvrm2nvexia4tedgnkw5k4bb3k56ee5v4g62s32fec2j3jodi', 'pinned archive metadata')
  check(carried.join() === 'profile.json,terms-of-service.md,appstore', 'carried files')
  check(dependencies.map(d => d.account).join() === 'http,ipfs,setcode,tokens'
    && dependencies[0].byBuild && !dependencies[3].byBuild, 'dependency order and provenance')
  const manifest = JSON.parse(plan.manifest) // Final deployment artifact has a mandated JSON representation.
  check(plan.manifest.endsWith('\n') && manifest.dependencies.tokens.reason === 'shares "αβ" 🦀', 'exact UTF-8 and quoting')
  check(Object.keys(manifest.code).length === 4 && manifest.code['server/shop-store-index252.wasm'] === '+253'
    && manifest.code['server/shop-store-validate.wasm'] === '+255', 'only code appears in code map')
  check(!('install' in manifest) && !plan.modules.length && !plan.scripts.length, 'no step, module or script unless written')
  const steps = JSON.parse(read('account="x"\n[service]\n[[install]]\nmethod="init"\n[[install]]\nservice="tokens"\n'
    + 'method="open"\narguments={token="psi",seats=2,open=true,owners=["a"]}', files).manifest).install
  check(steps.length === 2 && steps[0].service === 'x' && steps[0].method === 'init' && !('arguments' in steps[0])
    && steps[1].service === 'tokens' && steps[1].method === 'open' && steps[1].arguments.token === 'psi'
    && steps[1].arguments.seats === 2 && steps[1].arguments.open === true && steps[1].arguments.owners[0] === 'a',
    'install steps reach the manifest in order')
  check(read('account="x"\n[service]\n[[install]]\nmethod="init"\narguments={t="a\\u2028b"}', files).manifest.includes('"a\\u2028b"'),
    'a character that moves the text around it is written by its number')
  const page = read('[pages]\nentry="ui/main.ts"\n[pages.scripts]\n"approve.js"="ui/approve.ts"\n[module.hash]\n'
    + 'handle="bafybeihridvrm2nvexia4tedgnkw5k4bb3k56ee5v4g62s32fec2j3jodi"', files)
  check(page.scripts.length === 1 && page.scripts[0].name === 'approve.js' && page.scripts[0].file === 'ui/approve.ts',
    'a script of the site besides the entry')
  check(page.modules.length === 1 && page.modules[0].name === 'hash' && page.modules[0].file === 'site/hash.wasm'
    && page.modules[0].built === null && page.modules[0].handle.startsWith('bafybei') && !page.modules[0].locations.length,
    'a wasm for the page named by its handle')
  check(JSON.parse(read('[pages]\n[dependencies]\nipfs="my own words"', files).manifest).dependencies.ipfs.reason === 'my own words',
    "an app's own sentence for a dependency the build writes")
  check(read('[pages]', files).pages.source === 'site', 'usual site folder')
  check(read('[pages]\nentry="ui/main.ts"', files).pages.source === null, 'entry does not include an implicit folder')
  check(read('account="x"\n[service]\nsource="src/Q.cpp"', files).units[0].sources.join() === 'src/Q.cpp', 'single C++ file')
  const cargo = read.cargo(`[package]
name = "shop-service"
[package.metadata.psibase]
stack-size = 65536
[lib]
path = "src/main.rs"
[dependencies]
serde = {version = "1", features = ["derive"], default-features = false}
[dependencies.local]
path = "../local"
[[test]]
name = "smoke"`)
  check(cargo.package.name === 'shop-service' && cargo.package.metadata.psibase['stack-size'] === 65536
    && cargo.lib.path === 'src/main.rs', 'Cargo package and lib')
  check(cargo.dependencies.serde.features[0] === 'derive' && cargo.dependencies.serde['default-features'] === false
    && cargo.dependencies.local.path === '../local' && cargo.test[0].name === 'smoke', 'Cargo tables')
  const errors = []
  function fault(doc, line, hint, fn = read) {
    try {
      fn(doc, files)
    } catch (e) {
      check(e.name === 'AppTomlError' && e.line === line && e.message.includes(hint),
        'expected line ' + line + ' with ' + hint + ', got ' + String(e))
      errors.push(e.message)
      return
    }
    throw new Error('Unexpected success: ' + doc)
  }
  fault(null, null, 'python3 convert.py')
  fault('# café\r\n[pages]\r\nbuild="yarn build"', 3, 'build')
  fault('[pages]\noutput="dist"', 2, 'output')
  fault('[pages]\nentry="ui/missing.ts"', 2, 'ui/missing.ts')
  fault('[pages]\nentry="../outside"', 2, 'inside')
  fault('[pages]\nentry="ui/main.ts"\n[pages.other]', 3, 'other')
  fault('account="x"\n[service]\nimplementation="rust"', 3, 'implementation')
  fault('account="x"\n[service]\nsource="src/main.rs"', 3, 'crate')
  fault('account="x"\n[service]\nuses=["serde"]', 3, 'Cargo.toml')
  fault('account="x"\n[service]\nstack-size=32', 3, 'Cargo.toml')
  fault('account="x"\n[query]\nsource="service"\n[service]', 2, 'one crate')
  fault('account="x"\n[service]\n[[install]]\nmethod="init"\nsender="alice"', 5, 'sender')
  fault('[pages]\n[[install]]\nmethod="init"', 2, 'account')
  fault('account="x"\n[service]\n[install]\nmethod="init"', 3, '[[install]]')
  fault('account="x"\n[service]\n[[install]]\nmethod="#kujd"', 4, 'by its name')
  fault('account="x"\n[service]\n' + '[[install]]\nmethod="init"\n'.repeat(17), 35, 'at most 16 install steps')
  fault('account="x"\n[service]\n[[install]]\nmethod="init"\narguments={fill="' + 'm'.repeat(4096) + '"}', 3, 'at most 4096')
  fault('account="x"\n[service]\n[[install]]\nmethod="init"\narguments={deep=[[[[[[[[[1]]]]]]]]]}', 5, '8 deep')
  fault('account="x"\n[service]\n[[install]]\nmethod="init"\narguments={n=1.5}', 5, 'no point and no exponent')
  fault('account="x"\n[service]\n' + '# a comment that only makes the description long\n'.repeat(1400), null, 'at most 65536')
  fault('account="x"\n[service]\n[dependencies]\n' + Array.from({length: 40}, (_, i) => 'app' + i + '="' + 'r'.repeat(500) + '"\n').join(''),
    null, 'at most 16384')
  fault('[pages]\n[pages.policy]\nimg-src="a;b"', 3, 'policy')
  fault('[index.253]', 1, '252')
  fault('[pages]\n[profiles]', 2, 'profiles')
  fault('[pages]\nentry="ui/main.ts"\nentry="ui/main.ts"', 3, 'twice')
  fault('[lib.example]\ngit="legacy"', 2, 'git')
  fault('[lib.example]\nsha256="legacy"', 2, 'sha256')
  fault('[lib.example]\nlocations="example"', 2, 'locations')
  fault('[lib.example]\nlocations=[]', 1, 'handle')
  check(!read(source.replace(/^locations = .*$/m, ''), files).libraries[1].origin.locations.length, 'optional locations')
  fault('[lib.example]\ncommit="main"', 2, 'commit')
  fault(new Uint8Array([10, 255]), 2, 'UTF-8')
  fault('[package]\nname= "x"\nname="y"', 3, 'Cargo.toml', read.cargo)
  check(read(source, [...files].reverse()).manifest === plan.manifest, 'reusable deterministic reader')
  return { checks, errors, plan, cargo }
}
