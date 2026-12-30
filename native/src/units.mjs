import {optimizedService} from './native-unit-optimizer.mjs';
import {validateUnitInterfaces,emitUnitInterfaces} from "./units/network/unit-interfaces.mjs";
import {hostedUI,finishHostedUI} from './units/network/unit-hosted.mjs';
import { projectPlan } from './app-plan.mjs';
// The SDK's own source checker and web compiler run inside the restricted
// isolate. The Rust host schedules all compiler, helper and optimizer jobs.
import {site, withSource} from './units/network/unit-project.mjs';
import {checkSDK} from './units/network/provenance.mjs';
import {unitPlan, compileUnits, reflectionSource} from './units/network/units.mjs';
import {cargoTools, isCargoSource} from './units/network/unit-driver.mjs';
import {localInput} from './units/network/project.mjs';
import {stampProfile} from './units/build-profiles.mjs';
const decode=b=>new TextDecoder('utf8',{fatal:true}).decode(b);
const read=async name=>JSON.parse(decode(await localInput(name)));
let source, release, tools, graph;
export async function validate(files){
  const sdk=await checkSDK(files);
  const {account,files:staticFiles}=await site(files);
  source=files;
  release=staticFiles;
  // The web compiler rewrites site/index.html in place.
  const {app, manifest} = projectPlan(source);
  const copied = [...staticFiles].filter(([path, bytes]) => {
    if (manifest.web && path === 'site/index.html') return false;
    if (path==='appstore/developer.json' && hostedUI(source,app)) return false;
    const key = app.pages?.source && path.startsWith('site/')
      ? app.pages.source + path.slice(4) : path;
    return source.get(key) === bytes;
  }).map(([path]) => path);
  const providers=files.has("dependencies.lock") ? JSON.parse(decode(files.get("dependencies.lock"))).packages ?? {} : {};
  return {account,providers,shipsSdk:!!hostedUI(source,app)?.sdk,profile:'units',sdk,locked:true,copied,prebuilt:[],opaque:[]};
}
export async function plan(log,send,platform){
  graph=(await import('./platform.mjs')).assemblePlatform(await read('sdk/cargo/manifest.json'),platform);
  await validateUnitInterfaces(source);
  const units=unitPlan(source,graph);
  const {app,manifest}=projectPlan(source);
  if(manifest.web!==undefined && !hostedUI(source,app)){
    const {buildUnitWeb}=await import('./units/network/unit-web.mjs');
    await buildUnitWeb(source,release,log);
  }
  tools=await cargoTools();
  const workspace=graph.files.find(f=>f.path==='/work/Cargo.toml');
  const pkg=tools.manifests([decode(await localInput('sdk/cargo/files/'+workspace.sha256))])[0].workspace.package;
  const inputs=new Map([...source].filter(([path])=>isCargoSource(path)));
  for(const unit of units)for(const path of unit.files){
    if(path.endsWith('/schema.bin')){
      const {loadSchema}=await import('./units/sdk/pql/pql-prepare.js');
      loadSchema(source.get(path));
    }
    inputs.set(path,source.get(path));
  }
  let cpp;
  if (manifest.cppUnits?.length) {
    const {prepareUnitCpp}=await import('./units/unit-cpp.mjs');
    const prepared=await prepareUnitCpp(source);
    cpp=prepared.units.map(({role,source})=>({role,source}));
    for(const [path,bytes] of prepared.inputs)inputs.set('__psidk_cpp__/'+path,bytes);
  }
  send(inputs);
  return {units,pkg,reflectionSource,cpp};
}
export function link(modules,debug,send){
  for(const [path,wasm] of modules)send([[path,tools.service(wasm,debug)]]);
}
export async function finish(products,recipe,send){
  // Run the pinned driver's reflection, schema checks and ABI checks on
  // native job results. All files and dependencies were mounted by Rust.
  const result=await compileUnits(source,{
    tools,units:new Map(),root:'/work/application',fs:{writeFile(){}},
    debug:recipe.name==='debug',
    compile:name=>products.get('module/'+name),
    kitModule:name=>products.get('kit/'+name),
    helper:name=>products.get('schema/'+name),
    service:name=>recipe.name==='debug'
      ? products.get('linked/'+name)
      : optimizedService(products.get('optimized/'+name)),
    cpp:role=>products.get('cpp/'+role)
  },graph);
  for(const [path,data] of result){
    if(release.has(path))throw Error('Conflicting generated output '+path);
    release.set(path,data);
  }
  await finishHostedUI(source,projectPlan(source).app,release);
  await emitUnitInterfaces(source,release);
  stampProfile(release,source,recipe);
  send(withSource(source,release));
}
