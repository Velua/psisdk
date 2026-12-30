import { thinProject } from "../provider-packages.mjs";
import { ReleaseBudget } from "../files.mjs";
import { safePath } from "./files.mjs";
const prefix = "source/";
const check = (condition, reason) => {
  if (!condition) throw Error(reason);
};
// Restrict portable paths to one URL-safe spelling and one on-disk identity.
// Resolve aliases before splitting the snapshot from the candidate release.
function pathOf(name) {
  safePath(name);
  const parts = name.split("/");
  check(
    parts.length <= 13 &&
      parts.every(
        (p) =>
          p.length <= 255 &&
          /^[a-z0-9_@+~ -][a-z0-9_@+.~ -]*$/i.test(p) &&
          !p.endsWith("."),
      ),
    "Nonportable app path " + name,
  );
  return name;
}
function copyTree(tree, copy = true, snapshot = false) {
  check(tree instanceof Map, "Choose a folder of files.");
  check(tree.size <= 4096, "A verification folder exceeds 4,096 files.");
  const out = new Map(),
    aliases = new Map();
  const budget = new ReleaseBudget();
  for (const [path, data] of tree) {
    const parts = pathOf(path).split("/");
    check(data instanceof Uint8Array, "Expected file bytes at " + path);
    budget.add(path, data.length);
    let parent = "";
    for (const [index, part] of parts.entries()) {
      const file = index === parts.length - 1;
      const spelling = parent + part;
      const key = spelling.toLowerCase().replace(/\.br$/, "");
      const prior = aliases.get(key);
      check(
        !prior || (!file && prior === spelling + "/"),
        "Ambiguous app path " + path,
      );
      aliases.set(key, spelling + (file ? "" : "/"));
      parent = spelling + "/";
    }
    out.set(path, copy ? new Uint8Array(data) : data);
  }
  budget.finish({snapshot});
  return out;
}
function reserved(path) {
  return /^source(?:\.br)?(?:\/|$)/i.test(path);
}
function split(tree) {
  const source = new Map(),
    release = new Map();
  for (const [path, data] of tree) {
    if (path.startsWith(prefix)) source.set(path.slice(prefix.length), data);
    else {
      check(!reserved(path), "Use the exact source/ snapshot directory.");
      release.set(path, data);
    }
  }
  return { source, release };
}
export function extractSource(bundle) {
  return copyTree(split(copyTree(bundle, false, true)).source);
}
function sourcePath(path) {
  check(
    !/^release\/source(?:\.br)?(?:\/|$)/i.test(path),
    "The release/source/ path is reserved.",
  );
  check(
    !/\.(?:key|p12|pfx|pem)$/i.test(path),
    "Keep private keys outside published source.",
  );
}
export function withSource(source, release) {
  const out = copyTree(release, false);
  for (const path of out.keys())
    check(!reserved(path), "The release already contains a source/ snapshot.");
  for (const [path, bytes] of copyTree(thinProject(source))) {
    sourcePath(path);
    out.set(prefix + path, bytes);
  }
  return copyTree(out, false, true);
}
