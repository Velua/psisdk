import { checkSnapshot, workingProject } from "../provider-packages.mjs";
import { validateUnitInterfaces, emitUnitInterfaces } from "./unit-interfaces.mjs";
import { resolveSiteAssets } from "./unit-assets.mjs";
import { hostedUI, finishHostedUI } from "./unit-hosted.mjs";
import { projectPlan } from "../app-plan.mjs";
import { staticOutput } from "../app-kit.mjs";
import { recordedProfile, stampProfile } from "../build-profiles.mjs";
// Source-only projects with a static site and explicitly declared Rust crates.
// Runs in the editor worker and in the command line kit. Only the installed
// compiler and its checked SDK libraries execute during the build.
import { checkSDK } from "./provenance.mjs";
import { fingerprint, safePath } from "./files.mjs";
import { extractSource, withSource } from "./verify.mjs";
import { sha256 } from "./interface-compat.mjs";
export { extractSource, withSource };
const asset =
  /^(?:psibase\.json|profile\.json|terms-of-service\.md|appstore\/(?:listing\.md|developer\.json|img\/[\w.-]+\.(?:png|jpe?g|webp|svg))|site\/(?:_csp|_csp-paths|_spa|message-schema|.+\.(?:html|css|m?js|json|webmanifest|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|pssz|txt|wasm\.handle)))$/;
function check(value, message) {
  if (!value) throw Error(message);
}
export async function site(project) {
  const {app,manifest}=projectPlan(project);
  const account=app.account;
  check(manifest.format==="units-v1" && manifest.units.length <= 64, "Expected 1–64 Rust units.");
  const files=staticOutput(app,project);
  const recipe = hostedUI(project,app);
  if (app.pages && !recipe) check(files.get("site/index.html")?.length, "Add index.html to pages.source.");
  for (const path of files.keys()) check(asset.test(safePath(path)), "Unsupported static file " + path);
  const assets = await resolveSiteAssets(files, project, {starters: recipe?.sdk});
  for (const [path, bytes] of project) {
    safePath(path);
    check(!/^(?:release|source|server|client|cli|schema)\//i.test(path), "Reserved output path " + path);
    // Only the handle-selected page binaries and the separately mounted,
    // CID-checked test fixture may contain Wasm. Neither is a compiler input.
    if (assets.has(path)) continue;
    check(
      !/(\.(wasm|rlib|rmeta|o|a|so|dll|dylib|pfx|pem|key|br|zip|gz|p12)|(^|\/)build\.rs)$/i.test(path) &&
        !(bytes[0] === 0 && bytes[1] === 97 && bytes[2] === 115 && bytes[3] === 109),
      "Remove compiled or private input " + path,
    );
  }
  return {files,account};
}
async function compile(project, log, context) {
  const out = await site(project);
  await validateUnitInterfaces(project);
  const {app,manifest}=projectPlan(project);
  if (manifest.web !== undefined && !hostedUI(project,app)) {
    const { buildUnitWeb } = await import("./unit-web.mjs");
    await buildUnitWeb(project, out.files, log);
  }
  const { unitDriver } = await import("./unit-driver.mjs");
  const { compileUnits } = await import("./units.mjs");
  const { driver, graph } = await unitDriver(project, log, context);
  const outputs = await compileUnits(project, driver, graph, log);
  for (const [p, b] of outputs) {
    safePath(p);
    check(!out.files.has(p) && (/^(client|cli|server|schema)\//.test(p) || /^site\/[A-Za-z0-9_-]{1,80}\.wasm$/.test(p)), "Invalid generated path " + p);
    out.files.set(p, b);
  }
  await finishHostedUI(project,app,out.files,log);
  await emitUnitInterfaces(project,out.files,{log});
  return out;
}
export async function buildWithArtifacts(source, log = () => {}, previewCache, context = {}) {
  source = await workingProject(source);
  const sdk = await checkSDK(source);
  let cache;
  if (context.clearCache || (!context.clean && context.sdk)) {
    const { compilerCache } = await import("../compiler-cache.mjs");
    const { platformCacheKey } = await import("../../platform.mjs");
    cache = await compilerCache({...context, sdk:await platformCacheKey(source, sdk)}, log);
  }
  if (context.clean) log("Cache  Clean build");
  return compile(source, log, {...context, cache: context.clean ? undefined : cache});
}
export async function verifyBundle(bundle, log = () => {}, expectedProfile) {
  const report = {
    account: null,
    source: null,
    release: null,
    locked: false,
    sdk: null,
    files: [],
    errors: [],
    ok: false,
    status: "unavailable",
  };
  try {
    const snapshot = checkSnapshot(extractSource(bundle));
    const source = await workingProject(snapshot);
    const actual = new Map([...bundle].filter(([p]) => !p.startsWith("source/")));
    report.source = await fingerprint(snapshot);
    report.release = await fingerprint(actual);
    report.sdk = await checkSDK(source);
    report.locked = true;
    log("Clean rebuild with SDK " + report.sdk.slice(0, 12));
    report.buildProfile = recordedProfile(source, actual, expectedProfile);
    const rebuilt = await compile(source, log, {recipe: report.buildProfile});
    stampProfile(rebuilt.files, source, report.buildProfile);
    report.account = rebuilt.account;
    report.providers = source.has("dependencies.lock")
      ? JSON.parse(new TextDecoder().decode(source.get("dependencies.lock"))).packages ?? {} : {};
    for (const path of [...new Set([...actual.keys(), ...rebuilt.files.keys()])].sort()) {
      const a = actual.get(path),
        b = rebuilt.files.get(path);
      const got = a && (await sha256(a)),
        wanted = b && (await sha256(b));
      const status = !a ? "missing" : !b ? "unexpected" : got === wanted ? "match" : "changed";
      report.files.push({
        path,
        kind: b && source.get(path) === b ? "static" : "generated",
        expected: wanted,
        actual: got,
        expectedSize: b?.length,
        actualSize: a?.length,
        status,
      });
    }
    const matched = report.files.filter((f) => f.status === "match").length;
    const changed = report.files.length - matched;
    report.counts = {
      matched,
      changed,
      unverified: 0,
      generated: report.files.filter((f) => f.status === "match" && f.kind === "generated").length,
    };
    report.ok = !changed;
    report.status = report.ok ? "verified" : "mismatch";
    report.summary = report.ok
      ? matched + " files match the rebuild"
      : changed + " files differ from the rebuild";
  } catch (e) {
    report.summary = e.message;
    report.errors.push(e.message);
  }
  return report;
}
