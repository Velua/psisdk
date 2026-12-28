import { projectPlan } from "../app-plan.mjs";
export const reflectionSource = `
use application::service_wasm_interface::psibase::ToServiceSchema;
type Service = application::service_wasm_interface::Wrapper;
#[no_mangle]
pub extern "C" fn pside_schema(_:u32)->u64 {
    let bytes = psio::to_ijson(&Service::schema()).into_bytes();
    let data = Box::leak(bytes.into_boxed_slice());
    ((data.len() as u64)<<32)|(data.as_ptr() as u64)
}
`;
// A source-only, dependency-ordered Rust graph compiled by the SDK's
// in-memory driver. No Cargo discovery, project hooks or native execution.
const decoder = new TextDecoder("utf8", { fatal: true });
const json = (bytes) => JSON.parse(decoder.decode(bytes));
const encode = (value) => new TextEncoder().encode(JSON.stringify(value) + "\n");
const check = (ok, message) => {
  if (!ok) throw Error(message);
};
const symbol = (name) => name.replaceAll("-", "_");
const validName = (name) =>
  typeof name === "string" && name.length <= 63 && /^[a-z][a-z0-9]*(?:[_-][a-z0-9]+)*$/.test(name);
const validRoot = (path) =>
  typeof path === "string" &&
  path.length <= 192 &&
  /^[a-zA-Z0-9][a-zA-Z0-9_-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9_-]*)*$/.test(path);
const clients = { plugin: "client/client-plugin.wasm", cli: "cli/cli.wasm" };

// Each prepared file and this manifest are covered by the profile lock.
// Additional versions must be exported explicitly, including the active
// feature set. A transitive compiler input is not an implicit alternative.
function libraries(graph) {
  const files = new Map();
  for (const {path} of graph.files) {
    const m = /^\/deps\/(lib([a-z][a-z0-9_]*)(?:-[0-9a-f]{16})?\.rlib)$/.exec(path);
    if (m) {
      if (!files.has(m[2])) files.set(m[2], new Set());
      files.get(m[2]).add(m[1]);
    }
  }
  return (dep, consumer) => {
    const name = symbol(dep.package), versions = files.get(name);
    const info = dep.label + " in " + consumer;
    const bound = Object.hasOwn(graph.bindings ?? {},name) ? graph.bindings[name] : undefined;
    if (bound === undefined) {
      check(versions?.size === 1, "Unknown or ambiguous dependency " + info + ". Use a prepared SDK library or a local path.");
      return [...versions][0];
    }
    if (typeof bound === "string") {
      check(versions?.has(bound), "Invalid SDK binding " + info);
      return bound;
    }
    check(Array.isArray(bound), "Invalid SDK binding " + info);
    const compatible = bound.filter(({filename,features,version}) =>
      versions?.has(filename) && Array.isArray(features) && dep.features.every(f=>features.includes(f)) &&
      matchesVersion(dep.version, version));
    check(compatible.length === 1, "No unique SDK binding for " + info + " (" +
      [dep.version, ...dep.features].filter(Boolean).join(", ") + ")");
    return compatible[0].filename;
  };
}

// Match the exact and partial caret requirements used by the prepared
// profiles. Unsupported ranges require a new reviewed binding.
function matchesVersion(requirement, version) {
  if (requirement === undefined || requirement === "*") return true;
  if (!version || !/^\d+\.\d+\.\d+$/.test(version)) return false;
  if (requirement.startsWith("=")) return requirement.slice(1) === version;
  if (!/^\^?\d+(?:\.\d+){0,2}$/.test(requirement)) return false;
  const wanted = requirement.replace(/^\^/,"").split(".").map(Number);
  const actual = version.split(".").map(Number);
  for (let i=0; i<wanted.length; i++) {
    if (actual[i] !== wanted[i]) return actual[i] > wanted[i] && wanted.slice(0,i).some(Boolean);
  }
  return true;
}

const isClient = role => role === "worker" || Object.hasOwn(clients,role);
const isIndex = role => /^index\.[1-9][0-9]{0,2}$/.test(role) && Number(role.slice(6)) <= 252;
const isServer = role => ["service", "query", "validate"].includes(role) || isIndex(role);
function serviceFile(app, deployment, role) {
  const path = app.units.find(part => part.role === role)?.file;
  const suffix = role === "service" ? "" : role === "query" ? "+1" :
    role === "validate" ? "+255" : "+" + (Number(role.slice(6))+1);
  check(path?.startsWith("server/") && path.endsWith(".wasm") && deployment.code?.[path] === suffix,
    "Mismatched code mapping for " + role);
  return {output:path, account:app.account+suffix};
}

export function unitPlan(project, graph) {
  const {manifest,app,deployment} = projectPlan(project);
  const {units} = manifest;
  check(Array.isArray(units) && units.length && units.length <= 64, "Expected 1–64 Rust units.");
  const library = libraries(graph), seen = new Map(), roles = new Set(), roots = new Set();
  const plan = [];
  for (const unit of units) {
    const { name, root, role, entry, requirements, features } = unit;
    check(validName(name) && validRoot(root), "Invalid Rust unit name or source root.");
    const alias = symbol(name);
    check(!seen.has(alias) && !["std", "core", "alloc", "proc_macro"].includes(alias),
      "Conflicting Rust crate " + name);
    check(!roots.has(root.toLowerCase()), "Duplicate Rust unit directory " + root);
    roots.add(root.toLowerCase());
    check(role === "library" || isServer(role) || isClient(role),
      "Unknown Rust unit role in " + name);
    if (role !== "library" && role !== "worker") {
      check(!roles.has(role), "Duplicate Rust output " + role);
      roles.add(role);
    }
    check(requirements.length <= 128, "Invalid dependencies in " + name);
    const externs = Object.create(null);
    for (const dep of requirements) {
      check(validName(dep.label) && validName(dep.package), "Invalid dependency name in " + name);
      const key = symbol(dep.label);
      check(!Object.hasOwn(externs, key), "Duplicate dependency " + dep.label + " in " + name);
      if (dep.local) {
        const other = seen.get(symbol(dep.package));
        // Service, indexer and validator crates are reusable rlibs. The
        // exported client and terminal targets are linked as cdylibs only.
        check(other?.name === dep.package && !isClient(other.role),
          "Expected a linkable Rust library named " + dep.package + " in " + name);
        externs[key] = "@" + dep.package;
      } else {
        externs[key] = library(dep, name);
      }
    }
    check(project.has(entry) && entry.startsWith(root+"/src/"), "Invalid or missing Rust entry " + entry);
    const files = [];
    for (const [file, data] of project) {
      if (!file.startsWith(root + "/")) continue;
      const part = file.slice(root.length + 1);
      check(
        !/(^|\/)build\.rs$/.test(part) &&
          !/\.(?:rlib|rmeta|wasm|so|dylib|dll|o|a|exe|bin)$/i.test(part.replace(/^(?:.*\/)?schema\.bin$/, "")),
        "Build scripts and binary inputs are unavailable in Rust units: " + file,
      );
      if (!part.startsWith("src/") && part !== "schema.bin") continue;
      check(
        part === "schema.bin" || /^src\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.rs$/.test(part),
        "Only Rust source files are allowed under " + root + "/src",
      );
      check(data instanceof Uint8Array && data.length <= 4 * 1024 * 1024, "Invalid Rust input " + file);
      if (part !== "schema.bin") decoder.decode(data);
      files.push(file);
    }
    const hasKit = name === "pside-test-chain" && root === "test-chain";
    if (hasKit) {
      check(graph.files.some(file => file.path === "/work/kit/services.json"), "The SDK is missing the prepared test-chain kit.");
      check(![...project.keys()].some(path=>path.startsWith(root+"/kit/")), "Source must not override the prepared test-chain kit.");
    }
    seen.set(alias, unit);
    plan.push({name,root,entry,role,externs,files,cfg:features.map(f=>'feature="'+f+'"'),
      ...(isServer(role) ? serviceFile(app,deployment,role) : {}),
      ...(role === "worker" ? {output:unit.output} : {}),
      ...(hasKit ? {kit:true} : {})});
  }
  check(roles.size || plan.some(u=>u.role === "worker"), "Declare a service, plugin or CLI output.");
  return plan;
}

// Read the service schema from its own Rust wrapper with the same isolated
// reflection host as the standard SDK. Never trust a sidecar supplied by source.
async function service(project, driver, unit, files, hasQuery) {
  const { generateBindingSchemas } = await import("./cargo-schema.mjs");
  const { optimizeService } = await import("./cargo-opt.mjs");
  const { embedSchemas, verifySchemas } = await import("./schema.mjs");
  const app = projectPlan(project).app.account;
  check(
    typeof app === "string" && /^[a-z][a-z0-9-]{0,23}$/.test(app) && !/--|-$|^x-/.test(app),
    "Invalid primary app account.",
  );
  check(unit.externs.psio, "The service needs the pinned psio dependency.");
  const source = reflectionSource;
  const raw = await driver.helper("reflect_" + unit.role.replace(".", "_"), source, {
    application: "@" + unit.name,
    psio: unit.externs.psio,
  });
  const query = unit.role === "query";
  const account = unit.account;
  const reflected = await generateBindingSchemas(driver.tools.schema(raw), [account]);
  const schema = json(reflected.get(account));
  check(!query || schema.actions.serveSys, "The query service must implement serveSys.");
  check(!isIndex(unit.role) || schema.actions.index, "An index service must implement index.");
  check(unit.role !== "validate" || schema.actions.verifySys, "The validator must implement verifySys.");
  const server = unit.role !== "service" ? null : hasQuery ? app + "+1" : schema.actions.serveSys ? app : null;
  const info = encode({ flags: unit.role === "validate" ? ["isVerify"] : [], server, schema });
  const records = new Map([["service.schema.json", info]]);
  const linked = await driver.service(unit.name);
  const code = driver.debug ? linked : driver.tools.finish(await optimizeService(linked, driver.optLevel));
  const wasm = embedSchemas(code, records);
  verifySchemas(wasm, records);
  const stem = unit.output.slice(0, -".wasm".length);
  files.set(stem + ".wasm", wasm);
  files.set(stem + ".schema.json", encode(schema));
}

export async function compileUnits(project, driver, graph, log = () => {}) {
  check(driver.units.size === 0, "Rust unit driver must start empty.");
  const plan = unitPlan(project, graph);
  const files = new Map();
  for (const unit of plan) {
    for (const path of unit.files) {
      const bytes = project.get(path);
      if (path.endsWith("/schema.bin")) {
        const { loadSchema } = await import("./sdk/pql/pql-prepare.js");
        loadSchema(bytes);
      }
      driver.fs.writeFile(driver.root + "/" + path, bytes);
    }
    const { name, root, entry, role, externs } = unit;
    const type = isClient(role) ? "cdylib" : "rlib";
    driver.units.set(name, { root, entry, externs, types: [type], package: { description: name }, cfg: unit.cfg });
    log("Rust  " + role + " · " + name);
    const bytes = await driver.compile(name, type);
    if (isServer(role))
      await service(project, driver, unit, files, plan.some((u) => u.role === "query"));
    else if (role === "worker") {
      check(WebAssembly.validate(bytes), "Invalid worker module " + name);
      files.set(unit.output, bytes);
    } else if (type === "cdylib") {
      const linked = driver.tools.client(bytes, driver.debug);
      const exports = WebAssembly.Module.exports(await WebAssembly.compile(linked));
      for (const fn of ["alloc", "contract", "deliver", "schema"])
        check(
          exports.some((e) => e.kind === "function" && e.name === fn),
          "Missing client ABI export " + fn + " in " + name,
        );
      files.set(clients[role], linked);
    }
  }
  const chain=plan.find(unit=>unit.kit);
  if (chain) {
    const spec=driver.units.get(chain.name);
    spec.types.push("cdylib");
    for (const name of ["test-chain","debug-service"]) {
      spec.cfg=['feature="live"'];
      if (name==="debug-service") spec.cfg.push('feature="debug-hooks"');
      const bytes=driver.kitModule ? driver.kitModule(name) : await driver.compile(chain.name,"cdylib");
      check(bytes && WebAssembly.validate(bytes),"Invalid kit module "+name);
      files.set("site/sdk/"+name+".wasm",bytes);
    }
  }
  if (projectPlan(project).manifest.cppUnits?.length) {
    const {compileUnitCpp} = await import("../unit-cpp.mjs");
    await compileUnitCpp(project, driver, files, log);
  }
  return files;
}
