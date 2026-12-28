import { projectPlan } from './app-plan.mjs';
// Loaded only into PsiSDK's private V8 isolate. Use the same workspace,
// permission checks, git draft and prompt loop as PsiDE. Rust controls all
// host I/O. Model output is data, never executable source or a host command.
import {
  agentContext, applyPatch, compileScope, draftGit, manageDependencies,
  projectTool, runAgent, workspaceIndex,
} from "./ai-workspace.mjs";
import { chainTools, functionReply, providerTools } from "./ai-tools.mjs";
import { gitReads } from "./ai-git.mjs";
import { LocalToolError } from "./ai-client.mjs";
import { sensitiveInput } from "./ai-checkout.mjs";
import { localInput } from "./project.mjs";
import { safePath, textFile } from "./files.mjs";
import { checkoutGit, commitRefs, gitObjectId, importGit, normalizeRepo } from "./git.mjs";

const dec = new TextDecoder("utf-8", {fatal:true}), enc = new TextEncoder();
const parsed = bytes => JSON.parse(dec.decode(bytes));
const signal = {throwIfAborted() {}};
const log = s => console.error(String(s).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ").slice(0, 740));

// A call yields one request to the native driver. The next call supplies its
// response. Queue independent requests since the editor can batch reads.
let emit, receive, send, queue = Promise.resolve();
function request(kind, data = {}, files) {
  const task = queue.then(() => new Promise((resolve, reject) => {
    receive = (response, tree) => response.error
      ? reject(Error(response.error))
      : resolve([response.value, tree]);
    if (files) send(files);
    emit({kind, data});
  }));
  queue = task.catch(() => {});
  return task;
}
export function run(args, tree, put) {
  return new Promise(resolve => {
    emit = resolve;
    send = put;
    if (args.reply) {
      if (!receive) throw Error("Unexpected native response");
      const callback = receive;
      receive = undefined;
      callback(args.reply, tree);
      return;
    }
    start(args, tree).then(result => emit({kind:"done",result}),
                           e => emit({kind:"error",message:String(e?.message || e)}));
  });
}

async function build(tree, verify = false) {
  const [report, files] = await request("build", {verify}, tree);
  return {report, files};
}
async function check(tree, options = {}) {
  try {
    if (options.intellisense !== undefined) {
      const {inspectDraft} = await import("./ai-check.mjs");
      return await inspectDraft(tree, options);
    }
    if (options.typecheck) {
      const {checkTypes} = await import("./typecheck.mjs");
      return await checkTypes(tree, options.artifacts, () => build(tree));
    }
    const {report, files} = await build(tree, !!options.verifyDraft);
    if (options.verifyDraft) return report;
    if (projectPlan(tree).manifest.cargo === "funding-v1" && files.has("server/give.wasm")) {
      const {testFunding} = await import("./test-funding.mjs");
      const {checks, refused, balances, efficiency} = await testFunding(files, log);
      Object.assign(report, {checks, refused, balances, efficiency});
      report.message += " " + checks + " service checks, " + refused + " refusals.";
    }
    const scope = compileScope(tree, files);
    if (scope) report.message += " " + scope;
    if (options.test) {
      const tests = [...tree.keys()].some(path =>
        /^tests?\/(?:[a-zA-Z0-9_-]+\.)?chain\.json$/.test(path) || path === "tests/suite.json");
      if (tests) {
        const [result] = await request("test", {}, tree);
        report.checks = result.total;
        report.passed = result.passed;
        report.failed = result.failed;
        report.ok = result.failed === 0 && result.passed > 0;
        report.message += " " + result.passed + "/" + result.total + " tests passed.";
        if (!report.ok) {
          const failed = result.suites?.flatMap(s => s.checks || []).find(c => c.state === "failed");
          if (failed) report.message += " " + JSON.stringify(failed).slice(0, 1000);
        }
      } else if (!report.checks) report.message += " No project test suites found.";
    }
    Object.defineProperty(report, "artifacts", {value:files});
    return report;
  } catch (error) {
    return {ok:false, message:String(error.message || error).slice(-1600)};
  }
}

async function example({account, path, query, offset}, network) {
  const id = String(account).replace(/^@/, "").toLowerCase();
  if (!/^[a-z][a-z0-9-]{0,23}$/.test(id)) throw Error("Choose an app account.");
  let files, source;
  if (network) {
    [source, files] = await request("example", {account:id});
  } else {
    const items = parsed(await localInput("examples/index.json"));
    const item = items.find(m => m.folder === id);
    if (!item) throw Error("No matching SDK example. Try --network or --tool api.");
    source = "Pinned SDK example";
    files = new Map(await Promise.all(item.files.filter(f => textFile(f)).map(async f =>
      [safePath(f), await localInput("examples/" + id + "/" + safePath(f))])));
  }
  if (!files.has("app.toml")) throw Error("No source snapshot for @" + id);
  const result = projectTool(files, {tool:path?"read":query?"rg":"ls",path,query,offset}, null);
  return {account:id,source,result};
}

async function scripted(tree, tool, steps) {
  if (!Array.isArray(steps) || !steps.length || steps.length > 128)
    throw Error("Provide a JSON array of 1 to 128 " + tool + " actions.");
  const [snapshots] = await request(tool, {script:steps}, tree);
  return snapshots;
}

function replay(tool) {
  let project, history = [];
  function dispose() { project = undefined; history = []; }
  async function run(tree, step) {
    if (project !== tree || step.action === "launch" || step.action === "start") dispose();
    const steps = [...history, step];
    const snapshots = await scripted(tree, tool, steps);
    project = tree;
    history = steps;
    return snapshots.at(-1);
  }
  return {dispose,run};
}

async function start(args, tree) {
  const {v, prompt, output} = args;
  const {tool} = v;
  if (tool === "tools") return chainTools;
  if (tool === "debug" || tool === "chain") {
    if (!tree.has(v.path)) throw Error("Supply --path to a project JSON array of actions.");
    return scripted(tree, tool, parsed(tree.get(v.path)));
  }
  if (tool === "dependencies") {
    if (args.network && v.action === "check") return (await request("dependencies", {}, tree))[0];
    return manageDependencies(tree, v, true);
  }
  if (tool === "apply_patch") {
    const draft = applyPatch(tree, v.query);
    if (!draft.has("app.toml")) throw Error("Keep the project manifest.");
    send(draft);
    return {message:"Patched a new draft.",output};
  }
  if (["build","test","typecheck","verify","intellisense"].includes(tool))
    return check(tree, {test:tool==="test", typecheck:tool==="typecheck", verifyDraft:tool==="verify",
      intellisense:tool==="intellisense" ? JSON.parse(v.query) : undefined});
  const git = (!tool || gitReads.includes(tool) || tool === "exec_command")
    ? draftGit(tree, args.git ? await repository(args.git) : null) : undefined;
  if (gitReads.includes(tool)) return git.read(tree, v);
  if (tool === "exec_command")
    return projectTool(tree, {tool,cmd:v.query,workdir:v.path}, {git});
  if (tool === "example") return example(v, args.network);
  const index = await workspaceIndex();
  // The pinned SDK guide predates the standalone Rust command. Adapt its
  // usage examples without changing the SDK bytes or any project file.
  index.guide = index.guide.replaceAll("clpsi pside agent", "psidk agent");
  if (args.network && (!tool || tool === "apps" || tool === "api")) await catalog(index);
  index.git = git;
  index.example = action => example(action, args.network);
  if (tool === "skill") return index.guide;
  if (tool) return projectTool(tree, v, index);
  if (args.browser) {
    index.chain = replay("chain").run;
    index.debug = replay("debug");
  }
  index.maxCalls = args.limit;
  const ask = async input => {
    // Also cover diagnostics and tool output included after the initial
    // source snapshot. Never forward apparent secrets to a model.
    if (sensitiveInput("", input)) throw Error("The model context may contain credentials. Request withheld.");
    const tools = providerTools(input);
    const [reply] = await request("ask", {input, tools});
    if (typeof reply === "string") return reply;
    const action = functionReply(reply.name, reply.arguments, tools);
    if (!action) throw new LocalToolError();
    return action;
  };
  const result = await runAgent({
    tree, context:agentContext(tree, prompt, index), index, ask,
    check:(files, options) => check(files, {...options,test:args.browser}),
    signal, progress:log, stage:()=>{},
  });
  const changed = result.tree !== tree || git.changed;
  if (changed) {
    if (!output) throw Error("Specify a new --output folder to save the project.");
    if (!result.tree.has("app.toml")) throw Error("Draft has no project manifest.");
    send(result.tree);
    if (git.changed && git.repo) await exportGit(git.repo);
  }
  return {message:result.message, project:result.title, output:changed?output:undefined,
    report:result.report, network:index.status, git:git.changed?git.session():undefined};
}

// The SDK verifies object IDs, tree contents and commit references before
// exposing the repository. Only branch names and object bytes cross this API.
async function repository({branch,refs}) {
  const branches = new Map(refs);
  const [,raw] = await request("git");
  const objects = new Map(), commits = new Map();
  for (const [oid, wire] of raw) {
    const end = wire.indexOf(0);
    const kind = dec.decode(wire.subarray(0, end)).split(" ")[0];
    const bytes = wire.subarray(end + 1);
    objects.set(oid, {kind,bytes});
    if (kind === "commit") {
      const fields = commitRefs(bytes);
      commits.set(oid, {oid,...fields,
        message:dec.decode(bytes).split("\n\n").slice(1).join("\n\n").trim(),
        author:fields.authorLine.split(" <")[0],
        epoch:Number(fields.authorLine.split(" ").at(-2)),
      });
    }
  }
  const repo = await importGit(null, {branch,head:branches.get(branch),objects,commits});
  return normalizeRepo({...repo,branches});
}

async function exportGit(repo) {
  const prefix = "\x7fgit/";
  for (const [oid,{kind,bytes}] of repo.objects) {
    const header = enc.encode(kind + " " + bytes.length + "\0");
    const wire = new Uint8Array(header.length + bytes.length);
    wire.set(header);
    wire.set(bytes, header.length);
    send([[prefix + oid, wire]]);
  }
  const {files,modes} = await checkoutGit(repo);
  const info = {branch:repo.branch,refs:Object.fromEntries(repo.branches),files:Object.create(null)};
  for (const [path,bytes] of files) {
    let skip = false;
    try { safePath(path); } catch { skip = true; }
    info.files[path] = [parseInt(modes.get(path), 8),await gitObjectId("blob",bytes),skip];
  }
  send([[prefix+"info",enc.encode(JSON.stringify(info))]]);
}

async function catalog(index) {
  const [{items,more}] = await request("catalog");
  const offline = index.discover, lookup = index.lookup, names = new Set(index.names);
  const listed = new Map(items.map(item => [item.account,item]));
  index.status = "Live App Store";
  index.items = items;
  index.names = [...new Set([...index.names,...listed.keys()])].sort();
  index.more = more;
  index.lookup = (name, query, offset) => {
    const id = String(name).replace(/^@/, "").toLowerCase().replace(/^profile$/, "profiles");
    if (!names.has(id) && !listed.has(id)) throw Error("Account absent from the catalog.");
    const row = names.has(id) ? lookup(id,query,offset) : {account:id,items:[],matching:0,next:null};
    return {...row,source:index.status,listing:listed.get(id) || null};
  };
  index.discover = (query = "", offset = 0) => {
    const all = new Map();
    for (let at=0;;at+=30) {
      const page = offline(query,at);
      for (const app of page.apps) all.set(app.account,app);
      if (!page.apps.length || at + 30 >= page.matching) break;
    }
    const words = String(query).toLowerCase().split(/\s+/).filter(Boolean);
    for (const {account,name,line} of items) {
      if (!all.has(account) && words.length &&
          !words.some(w => [account,name,line].join(" ").toLowerCase().includes(w))) continue;
      all.set(account,{...all.get(account),account,listing:name,description:line.slice(0,130)});
    }
    const rows = [...all.values()].sort((a,b) => Number(words.includes(b.account)) -
      Number(words.includes(a.account)) || Number(listed.has(b.account)) - Number(listed.has(a.account)));
    return {status:index.status,matching:rows.length,apps:rows.slice(offset, offset+30),more};
  };
}
