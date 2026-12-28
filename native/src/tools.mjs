import { projectPlan } from './app-plan.mjs';
// Adapters for the SDK's pinned validators, code generators and browser compilers.
// The native driver chooses the stage and owns filesystem I/O and the build graph.
import {prepareDeployment,serviceLayout,recipe,copyTree,metadata,opaqueInput,simpleAsset,withSource} from './verify.mjs';
import {sourceLayout} from './layout.mjs';
import {profile} from './provenance.mjs';
import {generateBindings} from './interface-bindings.mjs';
import {resolveInterfaces} from './interface-project.mjs';
import {libraryPlan,groupLibraries,headerFiles} from './project-libraries.mjs';
import {accountName,pack} from './interface-compat.mjs';
import {embedSchemas,extractSchemas,verifySchemas} from './schema.mjs';
import {generateDocs} from './schema-docs.mjs';
import {fingerprint} from './files.mjs';
import {createProject,localInput} from './project.mjs';

const {ops}=Deno.core, enc=new TextEncoder(), dec=new TextDecoder('utf8',{fatal:true});
const read=b=>dec.decode(b), json=b=>JSON.parse(read(b));
const log=(...a)=>console.log(...a);
const input=()=>new Map(JSON.parse(ops.op_keys()).map(k=>[k,ops.op_get(k,false)]));
const send=tree=>{for(const [k,v] of tree)ops.op_put(k,v)};
const sha=async b=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',b)),x=>x.toString(16).padStart(2,'0')).join('');
let original, source, project, manifest, app, imports, libraries, schemas, tools, cargo, release;
function add(path,data){
  if(release.has(path))throw Error('Conflicting generated output '+path);
  release.set(path,data);
}
const actions={
  async network(args){return (await import('./network-native.mjs')).network(args,input(),send)},
  async agent(args){return (await import('./native-agent.mjs')).run(args,input(),send)},
  async chainTest({script}){
    const entropy=ops.op_get('entropy',false),previous=globalThis.crypto;
    let at=0;
    globalThis.crypto={...previous,getRandomValues(bytes){
      if(!(bytes instanceof Uint8Array)||at+bytes.length>entropy.length)throw Error('Test entropy exhausted');
      bytes.set(entropy.subarray(at,at+=bytes.length));
      return bytes;
    }};
    try{return await (await import('./sdk/test-chain.mjs')).execute(script)}
    finally{globalThis.crypto=previous}
  },
  async audit(args){return (await import('./audit-cli.mjs')).auditCLI(args, async()=>input())},
  async deps(args){return (await import('./native-deps.mjs')).dependencies(args,input(),send)},
  async profile(){
    const files=input();
    return projectPlan(files).manifest.format==='units-v1' ? 'units' : profile(files);
  },
  async appInfo(){
    const {manifest,deployment}=projectPlan(input());
    return {name:manifest.name || deployment.account};
  },
  async identity(){
    const {releaseIdentity}=await import('./release-git.mjs');
    return {...await releaseIdentity(original),files:await fingerprint(original)};
  },
  async create({account,template}){send(await createProject(account,template))},
  async select(language){
    const files=input();
    (await import('./app-view.mjs')).selectImplementation(files,language);
    send(files);
  },
  async unitPlan(){return (await import('./native-units.mjs')).plan(log,send)},
  async unitLink({debug}){(await import('./native-units.mjs')).link(input(),debug,send)},
  async unitFinish(recipe){await (await import('./native-units.mjs')).finish(input(),recipe,send)},
  async validate(){
    original=copyTree(input());
    if(projectPlan(original).manifest.format==='units-v1') {
      if (!original.has('pside.lock')) throw Error('Run psidk lock PROJECT before building this Rust units project.');
      if (metadata(original,'pside.lock').profile!=='pside-units') throw Error('pside.lock does not match app.toml');
      return (await import('./native-units.mjs')).validate(original);
    }
    source=sourceLayout(original);
    manifest=recipe(source);
    app=metadata(source,'release/psibase.json');
    const kind=profile(original);
    const lock=json(await localInput('sdk/'+kind+'.lock'));
    if(original.has('pside.lock')){
      const required=metadata(source,'pside.lock');
      for(const k of ['format','profile','sdk','handle'])if(required[k]!==lock[k])throw Error('SDK differs from pside.lock');
    }
    const copied=[], opaque=[], prebuilt=[];
    for(const [p,b] of source){
      if(p.startsWith('release/')){
        const path=p.slice(8);
        if(['psibase.json','site/_csp','site/_spa'].includes(path)) continue;
        if(manifest.selfHost&&path==='appstore/developer.json')continue;
        copied.push(path);
        if(!simpleAsset(path,b))prebuilt.push(path);
      }else if(opaqueInput(p,b,manifest))opaque.push(p);
    }
    return {manifest,account:app.account,profile:kind,sdk:lock.sdk,locked:original.has('pside.lock'),copied,prebuilt,opaque,selfApp:manifest.selfHost?.app};
  },
  async resolve(){
    const deps=await resolveInterfaces(source);
    imports=deps.imports;
    libraries=await libraryPlan(source);
    project=new Map([...source,...deps.generated]);
  },
  async cargo(){
    const {profile,validateCargo}=await import('./cargo.mjs');
    const {isCargoSource,resolveUnits,cargoTools}=await import('./cargo-driver.mjs');
    validateCargo(project,manifest,app);
    cargo=profile(manifest);
    tools=await cargoTools();
    const graph=json(await localInput('sdk/cargo/manifest.json'));
    const units=await resolveUnits(project,graph,tools);
    const workspace=graph.files.find(x=>x.path==='/work/Cargo.toml');
    const pkg=tools.manifests([read(await localInput('sdk/cargo/files/'+workspace.sha256))])[0].workspace.package;
    send([...project].filter(([p])=>isCargoSource(p)));
    const {modules,externs,generator}=cargo;
    return {modules:Object.entries(modules),externs,generator,units:Object.fromEntries(units),pkg,hack:graph.crates.tickets.externs.psibase_user_workspace_hack};
  },
  async schemas(){
    schemas=await cargo.generate(tools.schema(input().get('generator')));
    for(const path of cargo.paths)if(!schemas.get(path)?.length)throw Error('Missing generated '+path);
    send(schemas);
  },
  async cpp(){
    const headers=generateBindings(schemas.get('schema/'+app.account+'.json'));
    for(const [k,v] of headers)if(k.startsWith('cpp/include/'))ops.op_put('bindings/generated/'+k.slice(12),v);
    for(const [k,v] of project){
      const dep=k.match(/^(deps\/[^/]+\/cpp\/include|libraries\/[^/]+\/include)\/(.+)$/);
      if(dep||/^(services|shared)\/.*\.(cpp|hpp|hh|h|inc|tpp)$/.test(k))ops.op_put('work/'+k,v);
      if(dep?.[1].startsWith('deps/'))ops.op_put('bindings/generated/'+dep[2],v);
    }
  },
  async link(){for(const [k,v] of input())ops.op_put(k,tools.service(v))},
  async embed(){
    for(const [name,data] of input()){
      const path=cargo.modules[name];
      const code=path.startsWith('server/')?tools.finish(data):tools.client(data);
      const records=new Map(Object.entries(cargo.interfaces[name]).map(([k,p])=>[k,schemas.get(p)]));
      const output=embedSchemas(code,records);
      verifySchemas(output,records);
      ops.op_put(path,output);
    }
  },
  async single({kind,path,debug}){
    const code=project.get(path);
    if(!code)throw Error('Missing '+path);
    read(code);
    if(kind==='cpp'){
      ops.op_put(debug?'work/'+path:'work/main.cpp',code);
      for(const [p,data] of headerFiles(project))ops.op_put('work/'+p,data);
      return [];
    }
    ops.op_put(debug?'work/'+path:'work/lib.rs',code);
    const groups=groupLibraries(project);
    for(const [id,lib] of libraries)if(lib.rust)
      for(const [p,data] of groups.get(id))if(p.endsWith('.rs'))ops.op_put('work/libraries/'+id+'/'+p,data);
    return [...libraries];
  },
  async web(){
    const {build}=await import('./engine.mjs');
    const modules=input();
    const out=await build(new Map([...project,...(schemas??[])]),log,(_,p)=>modules.get(p));
    release=out.files;
    if(schemas)for(const [p,v]of schemas)add(p,v);
    for(const {source,path,schemas:folder} of manifest.artifacts??[]){
      const wasm=modules.get(source);add(path,wasm);
      if(folder)for(const [name,b] of extractSchemas(wasm))add(folder+'/'+name,b);
    }
  },
  async hostedPlan(){
    const id=manifest.selfHost.app, store=id==='appstore';
    if (!json(await localInput('sdk/self-inputs.json')).includes('sdk/cargo/app-rust.json'))
      throw Error('This SDK lacks the platform libraries for this self-build. Select a matching platform SDK.');
    const api=store?await import('./appstore-rust.mjs'):await import('./app-rust.mjs');
    const spec=store?await api.buildAppStoreRust(source,log,app.account):await api.buildAppRust(id,source,log,app.account);
    tools=spec.tools;
    send(spec.project);
    const record=spec.graph.files.find(x=>x.path==='/work/Cargo.toml');
    const pkg=tools.manifests([read(await localInput('sdk/cargo/files/'+record.sha256))])[0].workspace.package;
    const helpers={};
    if(store){
       helpers.appstore_schema=read(api.reflection);
       helpers.appstore_live=read(api.liveReflection);
    }else if(id==='git')helpers.git_schema=api.reflection;
    return {files:spec.graph.files,units:Object.fromEntries([...spec.units].map(([name,u])=>[name,{name,...u}])),pkg,helpers};
  },
  async hostedSchemas(){
    const modules=input();
    // The validated schema codecs consume helpers compiled by the native graph.
    const driver={tools,units:new Map([['git',{externs:{}}],['appstore',{externs:{}}]]),helper:name=>modules.get(name)};
    if(manifest.selfHost.app==='git'){
       const records=new Map();
       await (await import('./app-rust.mjs')).buildServices(driver,app.account,records,log);
       send(records);
    }else send(await (await import('./appstore-rust.mjs')).reflect(driver));
  },
  async hostedLink(){
    for(const [k,v]of input()){
       const data=k.startsWith('server/')?tools.service(v):k.startsWith('site/')?v:tools.client(v);
       ops.op_put(k,data);
    }
  },
  async hosted(){
    const artifacts=input();
    for(const [k,v]of artifacts)if(k.endsWith('.wasm')&&k.startsWith('server/'))artifacts.set(k,tools.finish(v));
    release=(await (await import('./self-host.mjs')).buildHosted(source,manifest,log,artifacts)).files;
  },
  async docs(){
    for(const [path,code] of [...release]){
      const target=manifest.artifacts?.find(a=>a.path===path&&a.schemas);
      if(!target&&!(schemas&&/^server\/.+\.wasm$/.test(path)))continue;
      const embedded=extractSchemas(code).get('service.schema.json');
      if(!embedded)continue;
      const slot=target?null:serviceLayout(path,app.account);
      const account=slot?.account;
      const schemaPath=target?target.schemas+'/service.schema.json':slot.schema;
      if(!release.has(schemaPath)||await sha(release.get(schemaPath))!==await sha(embedded))throw Error('Embedded schema mismatch '+schemaPath);
      const parts=target?[{source:target.source,language:target.kind}]:manifest.components.filter(p=>p.account===account&&(['query','verify','types'].includes(p.role)||p.role==='service'&&p.language===manifest.implementation));
      const docs=await generateDocs(embedded,parts.map(p=>({path:p.source,language:p.language,data:project.get(p.source)})),project);
      if(docs)add(schemaPath.replace(/\.json$/,'.docs.json'),docs);
    }
  },
  async interfaces(){
    const modules={};
    for(const [path,code] of [...release]){
      if(!path.endsWith('.wasm'))continue;
      modules[path]=await sha(code);
      const artifact=manifest.artifacts?.find(a=>a.path===path&&a.schemas);
      if(!path.startsWith('server/')&&!artifact)continue;
      const embedded=extractSchemas(code).get('service.schema.json');
      if(!embedded)continue;
      const schema=json(embedded), account=accountName((schema.schema??schema).service);
      if(path.startsWith('server/')&&serviceLayout(path,app.account).account!==account)throw Error('Wrong service identity in '+path);
      const prefix='interfaces/'+account+'/';
      add(prefix+'service.schema.json',embedded);
      const docs=release.get('schema/'+account.replace(/\+1$/,'-rpc').replace(/\+255$/,'-validate')+'.docs.json')??release.get(artifact?.schemas+'/service.schema.docs.json');
      if(docs)add(prefix+'service.docs.json',docs);
      const exports=generateBindings(embedded,{vectors:true});
      for(const [name,data] of exports)add(prefix+name,data);
      add(prefix+'interface.json',pack({format:1,account,module:path,wasm:modules[path],schema:await sha(embedded),bindings:await fingerprint(exports)}));
    }
    if(cargo)await prepareDeployment(release,app);
    if(Object.keys(imports).length||libraries.size)add('interfaces/imports.json',pack({format:1,modules,interfaces:imports,libraries:Object.fromEntries(libraries)}));
  },
  async append(){const modules=input();if(cargo)for(const path of Object.values(cargo.modules))add(path,modules.get(path))},
  async types(){
    const result=await (await import('./typecheck.mjs')).checkTypes(source,release);
    if(!result.ok)throw Error(result.message);
    log(result.message);
  },
  async finish(){send(withSource(original,release))}
};
globalThis.callTool=async(op,args)=>ops.op_put('',enc.encode(JSON.stringify(await actions[op](args)??null)));
