import { checkSnapshot, materialize, packageEntries, subtree, verifyPackages } from "./provider-packages.mjs";
import { projectPlan } from './app-plan.mjs';
import { checkDependencies, dependencyTool } from "./dependency-reads.mjs";
import {
  resolveInterfaces,
  describeCheck,
  readLock,
} from "./interface-project.mjs";
import { vendorLibrary, libraryPlan } from "./project-libraries.mjs";
import { accountName, json } from "./interface-compat.mjs";

function pick(source, id) {
  accountName(id);
  for (const name of [
    "interfaces/" + id + "/service.schema.json",
    "contract.json",
    "deps/" + id + "/contract.json",
    "service/" + id + ".json",
    id + ".json",
    "service.schema.json",
  ])
    if (source.has(name)) return source.get(name);
  throw Error("No schema for @" + id + " in the selected folder");
}

// The native host passes immutable snapshots and writes any resulting tree.
// No SDK module gets filesystem access.
// Only an explicit public fetch uses this adapter. Yield batches to the
// native host and resume the very same materialization on the next VM call.
let active;
export function dependencies(values, tree, send) {
  if (!values.github) return execute(values, tree, send);
  return new Promise((resolve, reject) => {
    if (values.resume) {
      if (!active?.receive) throw Error("Unexpected GitHub response");
      Object.assign(active, {resolve, reject});
      const receive = active.receive;
      active.receive = null;
      receive(tree);
      return;
    }
    if (active || values.action !== "fetch") throw Error("Expected an explicit GitHub fetch");
    active = {resolve, reject};
    const batch = requests => new Promise(reply => {
      active.receive = data => reply(requests.map((_, i) => data.get(String(i))));
      active.resolve({githubRequests:requests});
    });
    execute(values, tree, send, batch).then(
      result => { active.resolve(result); active = null; },
      error => { active.reject(error); active = null; },
    );
  });
}
async function execute(values, tree, send, batch) {
  const {action}=values;
  const partition=prefix=>new Map([...tree].filter(([p])=>p.startsWith(prefix))
    .map(([p,b])=>[p.slice(prefix.length),b]));
  const input=partition('project/');
  const files = input.has("source/app.toml")
    ? new Map(
        [...input]
          .filter(([name]) => name.startsWith("source/"))
          .map(([name, b]) => [name.slice(7), b]),
      )
    : input;
  if (action === "cachePlan") return packageEntries(files).map(([mount,pin])=>[mount,pin.handle]);
  if (!files.has("app.toml") && !(action==="fetch" && files.has("dependencies.lock")))
    throw Error("Expected a project or source-bearing release.");
  if (action !== "fetch" && action !== "list") projectPlan(files);
  const source = values.source ? partition('source/') : null;
  const target = source
    ? {
        contract: async (id) => pick(source, id),
        plugin: async (id) => {
          const data =
            source.get(id + ".wasm") ??
            source.get(id + ".wasm.br") ??
            source.get("client/client-plugin.wasm");
          if (!data)
            throw Error(
              "Missing client plugin for @" + id + " in the selected folder",
            );
          return data;
        },
        querySchema: async (id) => {
          const data =
            source.get(id + ".bin") ?? source.get("schema/schema.bin");
          if (!data)
            throw Error(
              "Missing query schema for @" + id + " in the selected folder",
            );
          return data;
        },
      }
    : undefined;
  let report, output, message;
  if (action === "fetch") {
    if (values.snapshot || input.has("source/app.toml")) checkSnapshot(files);
    readLock(files);
    const cached=partition("cached/");
    const github=batch && (await import("./provider-github.mjs")).githubReader(batch);
    const load = async (pin,mount,path) => {
      const {handle}=pin;
      const found=subtree(cached,handle);
      if (found.size) return found;
      if (source) return subtree(source,handle);
      if (github) return github(pin,mount,path);
      if (!values.network) throw Error("Missing "+path+" at "+handle+". Run psidk deps fetch PROJECT with --source DIR, --github or --network URL.");
      const { readStore } = await import("./store-read.mjs");
      return (await readStore(values.network, handle)).files;
    };
    output = await materialize(files, load);
    message = "Verified "+packageEntries(files).length+" provider mounts in the shared dependency cache.";
  } else if (action === "vendor") {
    if (!source)
      throw Error(
        "Choose a library directory with --source and identify its --publisher.",
      );
    output = await vendorLibrary(files,source,values.publisher);
    message = "Vendored source library into a new project snapshot.";
  } else if (action === "check") {
    await libraryPlan(files);
    await resolveInterfaces(files, { partial: true });
    report = await checkDependencies(files, {
      target,
      network: values.network,
    });
    if (source) report.target = "Selected local snapshot";
    message = describeCheck(report);
  } else if (action === "export") {
    const id = accountName(values.account);
    const root = "interfaces/" + id + "/";
    output = new Map(
      [...input]
        .filter(([p]) => p.startsWith(root))
        .map(([p, b]) => [p.slice(root.length), b]),
    );
    if (!output.size)
      throw Error("Choose a built provider folder with interfaces for @" + id);
    message = "Exported interface @" + id;
  } else {
    const res = await dependencyTool(files, {
      ...values,
      action,
      from: source ? json(pick(source, values.account)) : undefined,
    });
    if (action === "list") {
      report = {
        ...readLock(files),
        resolvedLibraries: Object.fromEntries(await libraryPlan(files)),
      };
      message = JSON.stringify(report, null, 2);
    } else message = res.message;
    output = res.files ?? (values.out ? res.bindings : undefined);
  }
  // Newly authored exports (add/update/vendor) are also cache inputs.
  // Verify before handing any generated folder to the native store.
  let mounts;
  if (output && ["fetch","vendor","add","update","remove"].includes(action)) {
    if (action!=="fetch") await verifyPackages(output);
    mounts=packageEntries(output).map(([mount,pin])=>[mount,pin.handle]);
  }
  if (output) {
    if (!values.out)
      throw Error("Choose --out NEW_DIR for the resulting snapshot.");
    if(send) send(output);
  } else if (values.out)
    throw Error("This command prints a report. Omit --out.");
  return { report, message, mounts, files: send ? undefined : output };
}
