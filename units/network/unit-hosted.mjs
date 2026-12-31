// These frontends ship separate ES modules or custom approval routes. The
// SDK owns each recipe. No script or tool from the project runs at build time.
import { thinProject } from "../provider-packages.mjs";
const decoder = new TextDecoder("utf8", {fatal:true});
const encode = data => new TextEncoder().encode(JSON.stringify(data,null,2)+"\n");

// Profiles only select built-in operations. A project can neither supply
// a command nor substitute a compiler or a host-side module.
export function hostedUI(source, app) {
  if (!source.has("pages.json")) return false;
  const recipe=JSON.parse(decoder.decode(source.get("pages.json")));
  const switches=["offline","approval","sdk"];
  if (recipe?.format!==1 || !["modules","bundle"].includes(recipe.layout) ||
      Object.keys(recipe).some(k=>!["format","layout","api",...switches].includes(k)) ||
      switches.some(k=>Object.hasOwn(recipe,k) && typeof recipe[k]!=="boolean") ||
      (recipe.api !== undefined && (recipe.layout !== "bundle" ||
        typeof recipe.api !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,62}$/.test(recipe.api) ||
        !source.has("libraries/"+recipe.api+"/Cargo.toml"))) ||
      (recipe.sdk && !recipe.offline) || (recipe.layout==="bundle" && recipe.offline) ||
      (recipe.layout!=="bundle" && recipe.approval))
    throw Error("Invalid or unsupported site recipe in pages.json.");
  if (!app.pages?.entry?.startsWith("ui/") || !source.has(app.pages.entry) ||
      !source.has("appstore/developer.json") || !source.has("ui/index.html") ||
      !app.units.some(u=>u.role==="plugin" && u.source==="client-plugin"))
    throw Error("A module site requires a UI entry, developer record and client plugin.");
  return recipe;
}

function required(files,path) {
  const value=files.get(path);
  if (!value) throw Error("Missing project input "+path);
  return value;
}

async function compiledBundle(source,files,add,log,app,recipe) {
  const { compiledLiveSchema } = await import("../../app-live.mjs");
  const { buildAppStoreUI } = await import("../../appstore-web.mjs");
  const { emitModule } = await import("../../typecheck.mjs");
  const { binary,sdl } = await compiledLiveSchema(required(files,"client/client-plugin.wasm"));
  const schemaPath = (recipe.api ? "libraries/"+recipe.api : "client-plugin/api")+"/schema.bin";
  const published = required(source,schemaPath);
  if (published.length!==binary.length || published.some((v,i)=>v!==binary[i]))
    throw Error("Published live query schema differs from the compiled plugin. Refresh "+schemaPath+".");
  add("schema/live.bin",binary);
  add("schema/live.graphql",sdl);
  for (const [path,bytes] of await buildAppStoreUI(source,files,log,app)) add(path,bytes);
  if (!recipe.approval) return;
  for (const name of ["approve.html","approve.css"])
    add("site/"+name,required(source,"approval/"+name));
  add("site/approve.js",await emitModule("approval/approve.ts",required(source,"approval/approve.ts")));
}

// Plain modules are emitted under their project-relative ES import names.
// Template files stay source data, even when the suffix is .ts.
export async function emitHostedModules(source,recipe,add) {
  const { emitModule } = await import("../../typecheck.mjs");
  for (const name of [...source.keys()].sort()) {
    if (!name.startsWith("ui/")) continue;
    const path=name.slice(3);
    const data=source.get(name);
    if (/^(?:sdk|units|__offline__)\//.test(path) || ["offline.js","_csp","_spa"].includes(path))
      throw Error("A project cannot override a generated SDK input "+name);
    if (recipe.sdk && /^(?:examples|templates)\//.test(path)) add("site/"+path,data);
    else if (/\.d\.[cm]?ts$/.test(path)) continue;
    else if (/\.(?:mts|tsx?)$/.test(path)) {
      const target=path.replace(/\.mts$/,".mjs").replace(/\.tsx?$/,".js");
      add("site/"+target,await emitModule(name,data));
    } else add("site/"+path,data);
  }
}

export async function finishHostedUI(source,app,files,log=()=>{}) {
  const account=app.account;
  const recipe=hostedUI(source,app);
  if (!recipe) return;
  const { releaseIdentity } = await import("../../release-git.mjs");
  const { pluginSchema,pssz,comments } = await import("../../client-schema.mjs");
  const text=path=>decoder.decode(required(source,path));
  const add=(path,bytes)=>{
    if (files.has(path) || !(bytes instanceof Uint8Array)) throw Error("Conflicting generated output "+path);
    files.set(path,bytes);
  };
  const doc=JSON.parse(text("appstore/developer.json"));
  if (doc.format!==1 || doc.snapshot || doc.documentation!=="README.md" || !source.has("README.md"))
    throw Error("Invalid developer record. The SDK supplies the source snapshot.");
  const portable=thinProject(source);
  const snapshot=await releaseIdentity(portable);
  files.set("appstore/developer.json",encode({...doc,snapshot}));
  const plugin=required(files,"client/client-plugin.wasm");
  const client=await pluginSchema(plugin);
  const api = recipe.api ? "libraries/"+recipe.api+"/src/" : "client-plugin/api/src/";
  const sources=[...source.keys()].filter(p=>p.endsWith(".rs") &&
    (p.startsWith("client-plugin/src/") || p.startsWith(api))).sort();
  add("schema/client.json",encode(client));
  add("schema/client-api.json",encode(pssz(client,comments(sources.map(text)))));
  if (recipe.layout==="bundle") return compiledBundle(source,files,add,log,app,recipe);
  await emitHostedModules(portable,recipe,add);
  const queries=[...source.keys()].filter(p=>/^client-plugin\/queries\/[a-z-]+\.graphql$/.test(p));
  if (queries.length!==1) throw Error("Expected one client plugin live query document.");
  const { liveArtifacts } = await import("../../app-live.mjs");
  for (const [path,bytes] of await liveArtifacts(plugin,source.get(queries[0]),!recipe.sdk))
    add(path,bytes);
  if (recipe.offline && !recipe.sdk) {
    const { offlineModules } = await import("../../self-host.mjs");
    add("site/icon.svg",required(source,"appstore/img/icon.svg"));
    await offlineModules(files,text("offline-worker.js"),text("ui/index.html"),add,account);
  }
  if (recipe.sdk) {
    const { sdkAssets, ideOffline } = await import("../../self-assets.mjs");
    const { localInput } = await import("../../project.mjs");
    required(files,"cli/cli.wasm");
    for (const name of ["files-handle.wasm","reader.wasm"]) add("site/"+name,await localInput(name));
    const assets=await sdkAssets(files,add,log,emitUnitSDK);
    await refreshStarterCatalog(files);
    await ideOffline(files,text("offline-worker.js"),text("ui/index.html"),assets);
  }
  log("Built "+account+" UI and live queries from "+snapshot.tree);
}

// Pin all units-specific sources and prepared inputs, including the next
// generation's inventory. Coalesce an aliased asset only after checking its
// decoded SDK digest. Relative ESM imports keep their physical paths.
export async function emitUnitSDK(emit,hashes) {
  const { localInput } = await import("../../project.mjs");
  const { safePath } = await import("../../files.mjs");
  const { sha256 } = await import("../../self-assets.mjs");
  const index="network/sdk/unit-inventory.json";
  const bytes=await localInput("units/"+index);
  const {format,profile,files,aliases,sdk}=JSON.parse(decoder.decode(bytes));
  if(format!==1 || profile!=="pside-units" || !/^[a-f0-9]{64}$/.test(sdk) ||
     !files || !aliases || Object.keys(files).length>2048 ||
     Object.hasOwn(files,index) || !files["network/sdk/units.lock"] ||
     !files["network/sdk/units-inputs.json"] || !files["network/unit-project.mjs"])
    throw Error("Invalid units SDK bootstrap inventory.");
  await emit("units/"+index,bytes);
  for (const path of Object.keys(files).sort()) {
    const digest=files[path];
    safePath(path);
    if (!/^[a-f0-9]{64}$/.test(digest)) throw Error("Invalid units digest "+path);
    if (path.startsWith("sdk/") && !/\.m?js$/.test(path) && Object.hasOwn(aliases,path)) {
      const target=safePath(aliases[path]);
      if (!target.startsWith("sdk/") || hashes.get(target)?.hash!==digest)
        throw Error("Mismatched shared SDK input "+path);
      continue;
    }
    const data=await localInput("units/"+path);
    if (await sha256(data)!==digest) throw Error("Mismatched units SDK input "+path);
    if (path==="network/sdk/units.lock" && JSON.parse(decoder.decode(data)).sdk!==sdk)
      throw Error("Units SDK inventory differs from installed profile.");
    await emit("units/"+path,data);
  }
}

// Only bundled starter copies target the newly produced driver bytes. Leave
// the developer's source and separately checked out projects untouched.
export function refreshStarterLocks(files) {
  for (const [path,bytes] of files) {
    if (!/^site\/(?:examples|templates)\/[A-Za-z0-9_-]+\/pside\.lock$/.test(path)) continue;
    const profile=JSON.parse(decoder.decode(bytes)).profile;
    const group=/^pside-(web|rust|cpp|cargo|self|units)$/.exec(profile)?.[1];
    if (!group) throw Error("Unknown starter SDK profile in "+path);
    const lock=group==="units" ? "site/units/network/sdk/units.lock" : "site/sdk/"+group+".lock";
    files.set(path,required(files,lock));
  }
}

// The assembled SDK may have different locks to the builder. Describe the
// hosted copy after re-locking, preserving the source snapshot and Git origin.
export async function refreshStarterCatalog(files, fingerprint) {
  refreshStarterLocks(files);
  const index="site/examples/index.json";
  if (!files.has(index)) return;
  fingerprint ??= (await import("../../files.mjs")).fingerprint;
  const catalog=JSON.parse(decoder.decode(files.get(index)));
  const seen=new Set();
  for (const item of catalog) {
    if (!/^[A-Za-z0-9_-]+$/.test(item.folder) || seen.has(item.folder) || !Array.isArray(item.files))
      throw Error("Invalid hosted starter catalog");
    seen.add(item.folder);
    const base="site/examples/"+item.folder+"/";
    const copy=new Map(item.files.map(name => [name,required(files,base+name)]));
    if (copy.size!==item.files.length || !copy.has("app.toml") ||
        [...files.keys()].some(name=>name.startsWith(base) && !copy.has(name.slice(base.length))))
      throw Error("Incomplete hosted starter catalog for "+item.folder);
    item.source={...item.source, fingerprint:await fingerprint(copy)};
  }
  files.set(index,encode(catalog));
}
