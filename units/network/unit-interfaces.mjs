// The unit compiler and publisher use the same lock resolver and schema
// comparison. Compilation consults the pinned SDK snapshot, never the network.
import { projectPlan } from "../app-plan.mjs";
import { resolveInterfaces, checkDependencies, describeCheck } from "../interface-project.mjs";
import { libraryPlan } from "../project-libraries.mjs";
import { accountName, json, pack, sha256 } from "../interface-compat.mjs";
import { safePath } from "../files.mjs";
import { extractSchemas } from "../schema.mjs";
import { generateDocs } from "../schema-docs.mjs";

const check = (condition, message) => { if (!condition) throw Error(message); };
const order = ([a],[b]) => a < b ? -1 : a > b ? 1 : 0;

export async function validateUnitInterfaces(project, {target} = {}) {
  const resolved = await resolveInterfaces(project);
  const report = await checkDependencies(project, {target});
  check(report.ok, "Dependency check failed.\n" + describeCheck(report));
  return {...resolved, libraries: Object.fromEntries(await libraryPlan(project)), report};
}

// Hash the final binaries, including UI helpers. Do not let a source-supplied
// sidecar choose the schema or the module's account.
export async function emitUnitInterfaces(project, files, {target, log = () => {}} = {}) {
  const {app, deployment} = projectPlan(project);
  const {imports, libraries} = await validateUnitInterfaces(project, {target});
  const modules = {};
  const output = new Map();
  function add(path, data) {
    safePath(path);
    check(!files.has(path) && !output.has(path), "Duplicate generated file " + path);
    output.set(path, data);
  }
  for (const [path, data] of [...files].sort(order)) {
    if (path.startsWith("source/") || !path.endsWith(".wasm")) continue;
    modules[path] = await sha256(data);
    if (path.startsWith("server/") && path !== "server/nodelocal.wasm")
      check(Object.hasOwn(deployment.code ?? {}, path), "Undeclared service " + path);
  }
  for (const unit of app.units) {
    const path = unit.file;
    if (!Object.hasOwn(deployment.code ?? {},path)) continue;
    const account = accountName(app.account + deployment.code[path]);
    check(files.has(path), "Missing compiled service " + path);
    const embedded = extractSchemas(files.get(path)).get("service.schema.json");
    check(embedded, "Missing service schema in " + path);
    const {schema} = json(embedded);
    check(schema?.service === account, "Wrong service identity in " + path);
    const sidecar = path.replace(/\.wasm$/, ".schema.json");
    if (files.has(sidecar)) {
      const obj = json(files.get(sidecar));
      check(JSON.stringify(obj.schema ?? obj) === JSON.stringify(schema), "Schema differs from " + path);
    }
    const prefix = "interfaces/" + account + "/";
    const stem = account.replace(/\+1$/, "-rpc");
    const notes = "docs/" + stem + ".rs";
    const annotated = project.has(notes);
    const sources = annotated ? [{path:notes, language:"rust", data:project.get(notes)}] :
      [...project].filter(([key]) => key === unit.source ||
        (key.startsWith(unit.source + "/src/") && key.endsWith(".rs")))
        .sort(order).map(([path,data]) => ({path,language:unit.language,data}));
    const docs = await generateDocs(embedded, sources, project);
    check(!annotated || docs, "No API documentation in " + notes);
    if (docs) {
      if (annotated) {
        const records = json(docs).actions;
        for (const name of Object.keys(schema.actions)) {
          const row = records[name];
          check(row?.description && row.auth && row.returns,
            "Document " + account + "." + name + " including authorization and return value.");
        }
      }
      // The deployment schema may be unwrapped. The exact parsed schema,
      // including field order, was compared above. Bind each document to
      // the original bytes its reader will see, never to reserialized JSON.
      const deployed = files.get(sidecar);
      const published = deployed
        ? pack({...json(docs), schemaSha256: await sha256(deployed)})
        : docs;
      add("schema/" + stem + ".docs.json", published);
      add(prefix + "service.docs.json", docs);
      log("Docs  " + account + " · verified against the compiled service");
    }
    add(prefix + "service.schema.json", embedded);
    add(prefix + "interface.json", pack({
      format:1, account, module:path, wasm:modules[path],
      schema:await sha256(embedded),
    }));
  }
  if (Object.keys(imports).length || Object.keys(libraries).length)
    add("interfaces/imports.json", pack({format:1, modules, interfaces:imports, libraries}));
  // Validation above is atomic with respect to the destination.
  for (const [path, bytes] of output) files.set(path, bytes);
  return files;
}

