import { projectPlan } from "../app-plan.mjs";
// The same pinned SWC, Rollup and dependencies used for PsiDE's web profile.
// The manifest names entry files only. No application-supplied build code runs.
import { build } from "./engine.mjs";
import { safePath } from "./files.mjs";

const text = new TextDecoder("utf-8", { fatal: true });
const utf8 = new TextEncoder();
const encode = (value) => utf8.encode(value);
const fail = (message) => { throw Error(message); };

export async function buildUnitWeb(project, files, log = () => {}) {
  const { name, entry, web } = projectPlan(project).manifest;
  if (!web || typeof web !== "object" || Array.isArray(web) ||
      Object.keys(web).some((key) => key !== "workers"))
    fail("Expected the SDK web build plan.");
  // Compiler entry points stay inside the project. A named worker is a
  // separate bundle, never bundled into the main thread entry point.
  const workers = {...web.workers};
  for (const path of project.keys()) {
    const match = /^ui\/workers\/([a-zA-Z0-9_-]+)\.ts$/.exec(path);
    if (!match) continue;
    const name = match[1] + ".js";
    if (Object.hasOwn(workers, name) && workers[name] !== path)
      fail("Duplicate worker " + name);
    workers[name] = path;
  }
  if ((web.workers !== undefined && (!web.workers || typeof web.workers !== "object" || Array.isArray(web.workers))) || Object.keys(workers).length > 8)
    fail("web.workers must map up to eight output names to source files.");
  const sources = new Map();
  for (const [path, bytes] of project)
    if (path.startsWith("ui/")) sources.set(safePath(path), bytes);
  for (const key of ["psibase.json", "site/_csp", "site/_spa"])
    if (files.has(key)) sources.set("release/" + key, files.get(key));

  function put(path, bytes) {
    if (files.has(path) && path !== "site/index.html")
      fail("A static file conflicts with the web compiler output " + path);
    files.set(path, bytes);
  }
  async function compile(file, worker) {
    if (!sources.has(file) || !/^ui\/[a-zA-Z0-9_./-]+\.(?:[jt]sx?|mjs)$/.test(file))
      fail("Set a valid web entry file under ui/ in [pages].");
    sources.set("index.html", worker
      ? encode('<script type="module" src="' + file + '"></script>')
      : files.get("site/index.html"));
    return (await build(sources, log, undefined, { name, entry:file })).files;
  }
  const app = await compile(entry, false);
  for (const key of ["site/index.html", "site/app.js", "site/app.css", "site/THIRD-PARTY.txt"])
    if (app.has(key)) put(key, app.get(key));

  for (const output of Object.keys(workers).sort()) {
    if (!/^[a-zA-Z0-9_-]+\.m?js$/.test(output)) fail("Invalid web worker filename " + output);
    const worker = await compile(workers[output], true);
    if (worker.has("site/app.css")) fail("Web workers cannot import stylesheets.");
    put("site/" + output, worker.get("site/app.js"));
  }

  // A secondary HTML page can reference one explicit /ui/...ts(x) module.
  // Keep its public URL independent of the TypeScript source layout.
  for (const path of [...files.keys()].sort()) {
    if (!/^site\/[A-Za-z0-9_-]+\.html$/.test(path) || path === "site/index.html") continue;
    const html = text.decode(files.get(path)), output = path.slice(0, -5) + ".js";
    let source;
    const rewritten = html.replace(/<!--[\s\S]*?-->|<script\b[^>]*>/gi, tag => {
      if (tag.startsWith("<!--")) return tag;
      const attrs = [...tag.matchAll(/\s(src|type)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)];
      const values = name => attrs.filter(a => a[1].toLowerCase() === name).map(a => a[2] ?? a[3] ?? a[4]);
      const src = values("src"), types = values("type");
      if (!src.length) return tag;
      if (src.length !== 1 || types.length > 1) fail(path + " has ambiguous script attributes.");
      const file = src[0];
      if (!file.startsWith("/ui/") && !/\.tsx?(?:[?#]|$)/i.test(file)) {
        if (/^\/?[\w-]+\.js$/.test(file) && !files.has("site/" + file.replace(/^\//, "")))
          fail(path + " references missing script " + file);
        return tag;
      }
      if (source) fail(path + " has multiple TypeScript entry points.");
      if (types[0] !== "module" || !/^\/ui\/[\w./-]+\.tsx?$/.test(file))
        fail(path + " needs an explicit module source under /ui/.");
      source = safePath(file.slice(1));
      if (!sources.has(source)) fail(path + " references missing source " + file);
      if (files.has(output)) fail(path + " would overwrite " + output);
      return tag.replace(/(\ssrc\s*=\s*["']?)[^'"\s>]+/i, "$1/" + output.slice(5));
    });
    if (!source) continue;
    const extra = await compile(source, true);
    if (extra.has("site/app.css")) fail(path + " cannot import stylesheets.");
    put(output, extra.get("site/app.js"));
    files.set(path, encode(rewritten));
  }
}
