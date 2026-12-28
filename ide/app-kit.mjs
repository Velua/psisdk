// Host-independent candidate. Only the injected Wasm reader interprets TOML.
// No app commands, ambient filesystem reads, URL resolution or project hooks.
const enc = new TextEncoder()
export function inside(root,relative) {
  if (!relative || relative.startsWith('/') || /[\\:\0]/.test(relative)) throw Error('Invalid project path '+relative)
  const parts = root ? root.split('/') : []
  for (const part of relative.split('/')) {
    if (part==='..') {
      if (!parts.pop()) throw Error('Path leaves project: '+relative)
    } else if (part!=='.' && part!=='') parts.push(part)
  }
  return parts.join('/')
}
export function readApp(read, files) {
  if (!files.has('app.toml')) throw Error('Missing app.toml. Migrate the source with the SDK converter (tools/convert.py).')
  for (const key of files.keys()) {
    if (!key || inside('',key)!==key) throw Error('Invalid project path '+key)
    if (/^(?:pside\.json|psibase\.json|build-profiles\.json)$/.test(key)) throw Error('Retired project input '+key+' must be removed.')
  }
  return read(files.get('app.toml'),files.keys())
}
export function planProject(read, files, {profile='release',prepared,app=readApp(read,files)}={}) {
  if (!['debug','release'].includes(profile)) throw Error('Use debug or release.')
  const rust=[],seen=new Map(),active=new Set()
  const roles=new Map(app.units.filter(u=>u.language==='rust').map(u=>[u.source,u.role]))
  function visit(root) {
    if (active.has(root)) throw Error('Cyclic dependency at '+root)
    if (seen.has(root)) return seen.get(root)
    active.add(root)
    const key=root+'/Cargo.toml'
    if (!files.has(key)) throw Error('Missing '+key)
    const pkg=read.cargo(files.get(key))
    const name=pkg.package?.name
    if (!name || typeof name!=='string' || !/^[A-Za-z0-9_-]+$/.test(name)) throw Error('Missing or invalid package name in '+key)
    if (pkg.package.build || files.has(root+'/build.rs') || pkg['build-dependencies']) throw Error('Unsupported build hook in '+key)
    const lib=inside(root,pkg.lib?.path??'src/lib.rs')
    if (!files.has(lib)) throw Error('Missing library source '+lib)
    const dependencies=[]
    for (const [label,spec] of Object.entries(pkg.dependencies??{})) {
      if (spec.git) throw Error('No network dependency resolution for '+label+' in '+key)
      if (spec.path) {
        const local=visit(inside(root,spec.path))
        if (local!==(spec.package||label)) throw Error(label+' resolves to '+local+' in '+key)
      } else if (prepared && !prepared.has((spec.package||label).replaceAll('-','_'))) {
        throw Error('Crate '+label+' in '+key+' is not in the prepared SDK set.')
      }
      dependencies.push(label)
    }
    if (rust.some(u=>u.name===name)) throw Error('Duplicate package '+name)
    rust.push({root,name,role:roles.get(root)??'library',dependencies})
    seen.set(root,name)
    active.delete(root)
    return name
  }
  for (const folder of roles.keys()) visit(folder)
  return {...app,profile,rust}
}
export function staticOutput(app, files) {
  const out = new Map([['psibase.json',enc.encode(app.manifest)]])
  for (const [k,v] of files) {
    if (app.carried.some(path=>k===path||k.startsWith(path+'/'))) out.set(k,v)
    const src=app.pages?.source
    if (src && k.startsWith(src+'/')) {
      const path=k.slice(src.length+1)
      if (['_csp','_spa'].includes(path)) throw Error('Set site policy and single-page in app.toml only.')
      out.set('site/'+path,v)
    }
  }
  if (app.pages) {
    out.set('site/_csp',enc.encode(app.pages.policy))
    if (app.pages.singlePage) out.set('site/_spa',new Uint8Array())
  }
  return out
}
// Called only with a prepared store. Hints are never followed in a build.
export async function pinnedLibraries(app,cache,core) {
  const verified=new Map()
  for (const lib of app.libraries){
    const pin=lib.origin
    if(pin.kind!=='outside')continue
    const bytes=cache.get(pin.handle)
    if(!(bytes instanceof Uint8Array)) throw Error('Prepare '+lib.name+' '+pin.handle+' before building offline.')
    const snapshot=Uint8Array.from(bytes)
    await core.verify(pin,snapshot)
    verified.set(lib.name,snapshot)
  }
  return verified
}
