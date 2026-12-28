import { projectPlan } from './app-plan.mjs';
// Shared, pinned wire codecs only. This isolate has neither network primitives
// nor credentials. Rust checks and services each requested read and enforces
// its own URL policy, byte budgets, timeouts and concurrency.
import {readStore, catalogPages} from "./store-read.mjs";
import {checkReleaseDependencies} from "./dependency-reads.mjs";
import {listing, serviceModules} from "./publish.mjs";
import {extractSchemas} from "./schema.mjs";
import {accountName} from "./interface-compat.mjs";

const origin = "https://network.invalid";
const local = globalThis.fetch;
let active;
function start(task) {
  const state = { next:0, requests:[], waiting:new Map() };
  active = state;
  // Native requests time out in the transport, outside the isolate.
  globalThis.AbortController = class {};
  globalThis.setTimeout = globalThis.clearTimeout = () => {};
  globalThis.fetch = (url, options={}) => {
    if (String(url).startsWith("https://sdk.invalid/")) return local(url);
    const id = String(++state.next);
    return new Promise(resolve => {
      state.waiting.set(id, resolve);
      state.requests.push({
        id, url, limit:options.nativeLimit,
        type:options.headers?.["Content-Type"], body:options.body
      });
      state.wake?.();
    });
  };
  task().then(result => {
    state.result = result;
    state.done = true;
    state.wake?.();
  }, error => {
    state.error = error;
    state.done = true;
    state.wake?.();
  });
}

function response(status, data) {
  let used = false;
  const body = {
    cancel() {},
    getReader() { return this; },
    read() {
      if (used) return {done:true};
      used = true;
      return {done:false, value:data};
    }
  };
  return {status, ok:status === 200, body};
}

const decode = data => JSON.parse(new TextDecoder("utf8",{fatal:true}).decode(data));
const digest = async data => Array.from(
  new Uint8Array(await crypto.subtle.digest("SHA-256",data)),
  byte => byte.toString(16).padStart(2,"0")
).join("");

// The code map binds every compiled module to a unique subaccount of the project.
async function namedServices(input, paths, account, project) {
  const units = project.format === "units-v1";
  const components = new Map();
  if (units) {
    if (project.components !== undefined || decode(input.get("source/pside.lock")).profile !== "pside-units")
      throw Error("Invalid units project.");
    for (const {role} of project.units) {
      if (role === "service") components.set(account,role);
      if (role === "query") components.set(account+"+1",role);
    }
  }
  for (const component of project.components ?? []) {
    const {role, language} = component;
    if (!["service","query","verify"].includes(role)) continue;
    if (role === "service" && project.implementation && language !== project.implementation) continue;
    const name = accountName(component.account);
    if (components.has(name)) throw Error("Duplicate service component @" + name);
    components.set(name,role);
  }
  if (components.get(account) !== "service" || components.size !== paths.length)
    throw Error("The deployed services do not match the project components.");
  const modules = [];
  for (const [target,role] of components) {
    const name = paths.find(path=>account+decode(input.get("psibase.json")).code?.[path]===target);
    if (!name) throw Error("Missing code mapping for @" + target);
    const data = input.get(name);
    if (!data) throw Error("Missing named service " + name);
    const prefix = "interfaces/" + target + "/";
    const embedded = extractSchemas(data).get("service.schema.json");
    if (!embedded) throw Error("Missing embedded service schema in " + name);
    const schemaPath = name.replace(/\.wasm$/,".schema.json");
    for (const key of units ? [] : [prefix + "service.schema.json"]) {
      const published = input.get(key);
      if (published?.length !== embedded.length || !embedded.every((b,i)=>b===published[i]))
        throw Error("Embedded schema differs from " + key);
    }
    const reflection = decode(embedded);
    const schema = reflection.schema ?? reflection;
    if (JSON.stringify(schema)!==JSON.stringify(decode(input.get(schemaPath)))) throw Error("Schema differs from " + name);
    if (schema.service !== target || !schema.types || !schema.actions ||
        (role === "query" && !schema.actions.serveSys) ||
        (role === "verify" && (!schema.actions.verifySys || target!==account+"+255")))
      throw Error("Unexpected service role or schema in " + name);
    if (units) {
      // The units recipe embeds the schema and writes one matching sidecar.
      modules.push({name,target,role,schemaHash:await digest(input.get(schemaPath))});
      continue;
    }
    const receipt = decode(input.get(prefix + "interface.json"));
    if (receipt.format !== 1 || receipt.account !== target || receipt.module !== name ||
        receipt.wasm !== await digest(data) || receipt.schema !== await digest(embedded))
      throw Error("Interface hashes differ for @" + target);
    modules.push({name,target,role,schemaHash:await digest(input.get(schemaPath))});
  }
  return modules;
}

export async function network(args, input, send) {
  if (args.op === "inspect") {
    const {account} = args;
    const manifest = decode(input.get("psibase.json"));
    if (manifest?.account !== account) throw Error("Rebuild for the selected account.");
    const paths = [...input.keys()].filter(k => k.startsWith("server/") && k.endsWith(".wasm") && k!=="server/nodelocal.wasm");
    const source = new Map([...input].filter(([p])=>p.startsWith("source/")).map(([p,b])=>[p.slice(7),b]));
    const project = source.size ? projectPlan(source) : undefined;
    if (project && project.deployment.account !== manifest.account) throw Error("Account differs from app.toml.");
    if (paths.length && (project?.manifest.cargo || project?.manifest.format==="units-v1")) {
      serviceModules(input,account);
      const modules = await namedServices(input, paths, account, project.manifest);
      // The listing validator also calls the single-owner installation
      // validator. Use the separately checked graph for named services.
      return {modules, card:args.list ? listing(input,account) : null, named:true};
    }
    const modules = serviceModules(input, account).map(({wasm, ...descriptor}) => descriptor);
    const card = args.list ? listing(input, account) : null;
    return {modules, card};
  }
  if (args.op === "store" && !active) {
    start(() => readStore(origin, args.account));
  } else if (args.op === "catalog" && !active) {
    start(() => catalogPages(origin));
  } else if (args.op === "project" && !active) {
    start(async () => (await import("./native-deps.mjs")).dependencies({...args.options, network:origin}, input));
  } else if (args.op === "dependencies" && !active) {
    start(async () => ({prior:await checkReleaseDependencies(input, origin, args.prior) ?? null}));
  } else if (args.op === "resume" && active) {
    for (const {id, status} of args.replies) {
      const resolve = active.waiting.get(id);
      if (!resolve || !input.has(id)) throw Error("Missing network reply");
      active.waiting.delete(id);
      resolve(response(status, input.get(id)));
    }
  } else throw Error("Unknown SDK reader request");
  if (!active.done && !active.requests.length)
    await new Promise(resolve => { active.wake = resolve; });
  active.wake = null;
  if (active.error) throw active.error;
  if (active.done) {
    const {files, ...metadata} = active.result;
    if (files) send(files);
    active = undefined;
    globalThis.fetch = local;
    return metadata;
  }
  const requests = active.requests.splice(0).map(({body,...info}) => {
    if (body != null) send([[info.id,body]]);
    return info;
  });
  return {requests};
}
