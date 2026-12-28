// These frontends ship separate ES modules or custom approval routes. The
// SDK owns each recipe. No script or tool from the project runs at build time.
const entries = new Map([
  ["git", "ui/app.ts"], ["github", "ui/app.ts"],
  ["appstore", "ui/src/main.tsx"], ["pside", "ui/desk.mts"]
]);
const decoder = new TextDecoder("utf8", {fatal:true});
const encode = data => new TextEncoder().encode(JSON.stringify(data,null,2)+"\n");

export function hostedUI(source,app) {
  if (!source.has("appstore/developer.json") || !entries.has(app.account)) return false;
  if (app.pages?.entry!==entries.get(app.account) || !source.has("ui/index.html") ||
      !app.units.some(u=>u.role==="plugin" && u.source==="client-plugin"))
    throw Error("Expected a self-hosted module entry and client-plugin for "+app.account+".");
  return true;
}

function required(files,path) {
  const value=files.get(path);
  if (!value) throw Error("Missing project input "+path);
  return value;
}

async function compiledAppStore(source,files,add,log) {
  const { compiledLiveSchema } = await import("../../app-live.mjs");
  const { buildAppStoreUI } = await import("../../appstore-web.mjs");
  const { emitModule } = await import("../../typecheck.mjs");
  const { binary,sdl } = await compiledLiveSchema(required(files,"client/client-plugin.wasm"));
  const published = required(source,"client-plugin/api/schema.bin");
  if (published.length!==binary.length || published.some((v,i)=>v!==binary[i]))
    throw Error("App Store query schema differs from the compiled plugin. Refresh client-plugin/api/schema.bin.");
  add("schema/live.bin",binary);
  add("schema/live.graphql",sdl);
  for (const [path,bytes] of await buildAppStoreUI(source,files,log)) add(path,bytes);
  for (const name of ["approve.html","approve.css"])
    add("site/"+name,required(source,"approval/"+name));
  add("site/approve.js",await emitModule("approval/approve.ts",required(source,"approval/approve.ts")));
}

// Plain modules are emitted under their project-relative ES import names.
// Template files stay source data, even when the suffix is .ts.
export async function emitHostedModules(source,account,add) {
  const { emitModule } = await import("../../typecheck.mjs");
  for (const name of [...source.keys()].sort()) {
    if (!name.startsWith("ui/")) continue;
    const path=name.slice(3);
    const data=source.get(name);
    if (/^(?:sdk|units|__offline__)\//.test(path) || ["offline.js","_csp","_spa"].includes(path))
      throw Error("A project cannot override a generated SDK input "+name);
    if (account==="pside" && /^(?:examples|templates)\//.test(path)) add("site/"+path,data);
    else if (/\.d\.[cm]?ts$/.test(path)) continue;
    else if (/\.(?:mts|tsx?)$/.test(path)) {
      const target=path.replace(/\.mts$/,".mjs").replace(/\.tsx?$/,".js");
      add("site/"+target,await emitModule(name,data));
    } else add("site/"+path,data);
  }
}

export async function finishHostedUI(source,app,files,log=()=>{}) {
  const account=app.account;
  if (!hostedUI(source,app)) return;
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
  const snapshot=await releaseIdentity(source);
  files.set("appstore/developer.json",encode({...doc,snapshot}));
  const plugin=required(files,"client/client-plugin.wasm");
  const client=await pluginSchema(plugin);
  const sources=[...source.keys()].filter(p=>/^client-plugin\/(?:api\/)?src\/.+\.rs$/.test(p)).sort();
  add("schema/client.json",encode(client));
  add("schema/client-api.json",encode(pssz(client,comments(sources.map(text)))));
  if (account==="appstore") return compiledAppStore(source,files,add,log);
  await emitHostedModules(source,account,add);
  const queries=[...source.keys()].filter(p=>/^client-plugin\/queries\/[a-z-]+\.graphql$/.test(p));
  if (queries.length!==1) throw Error("Expected one client plugin live query document.");
  const { liveArtifacts } = await import("../../app-live.mjs");
  for (const [path,bytes] of await liveArtifacts(plugin,source.get(queries[0]),account!=="pside"))
    add(path,bytes);
  if (account==="git") {
    const { gitOffline } = await import("../../self-host.mjs");
    add("site/icon.svg",required(source,"appstore/img/icon.svg"));
    await gitOffline(files,text("offline-worker.js"),text("ui/index.html"),add);
  }
  if (account==="pside") {
    const { sdkAssets, ideOffline } = await import("../../self-assets.mjs");
    const { localInput } = await import("../../project.mjs");
    required(files,"cli/cli.wasm");
    for (const name of ["files-handle.wasm","reader.wasm"]) add("site/"+name,await localInput(name));
    const assets=await sdkAssets(files,add,log,emitUnitSDK);
    refreshStarterLocks(files);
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
