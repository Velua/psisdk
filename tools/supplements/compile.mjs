// Maintainer preparation only. Projects consume the prepared Wasm compiler outputs.
import { createHash } from "node:crypto";
import {
  readFileSync as read,
  writeFileSync,
  mkdirSync,
  readdirSync,
  renameSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
const [sdk, sources, generated, dest, ...requested] = process.argv.slice(2);
if (!dest)
  throw Error(
    "Expected full SDK, crate sources, generated inputs, output folder and optional names.",
  );
const ide = resolve(sdk, "ide");
const json = (path) => JSON.parse(read(path));
const recipe = json(new URL("./recipe.json", import.meta.url));
const { execute, volume } = await import(
  pathToFileURL(join(ide, "cargo-driver.mjs"))
);
const { default: bootstrap } = await import(
  pathToFileURL(join(ide, "sdk/rust/libs.mjs"))
);
const graph = json(join(ide, "sdk/cargo/manifest.json"));
const sha = (data) => createHash("sha256").update(data).digest("hex");
function checked(path, hash) {
  const data = read(path);
  if (sha(data) !== hash)
    throw Error("Unexpected digest for " + basename(path));
  return data;
}
const compiler = await WebAssembly.compile(
  checked(join(ide, "sdk/rust/rustc.wasm"), recipe.compilerSha256),
);
const { target } = recipe;
if (graph.compilerSha256 !== recipe.compilerSha256 || target !== graph.target)
  throw Error("Mismatched SDK");
const deps = new Map();
for (const { path, sha256 } of graph.files)
  deps.set(path, checked(join(ide, "sdk/cargo/files", sha256), sha256));
for (const f of bootstrap)
  deps.set(
    "/sysroot/lib/rustlib/" + target + "/lib/" + f,
    read(join(ide, "sdk/rust", f)),
  );
for (const [input, hash] of Object.entries(recipe.inputs))
  if (!deps.has("/deps/" + input) || sha(deps.get("/deps/" + input)) !== hash)
    throw Error("Changed SDK dependency " + input);
const selected = new Set();
const generatedPaths = json(generated);
function select(filename) {
  const row = recipe.crates[filename];
  if (!row || selected.has(filename)) return;
  for (const dep of Object.values(row.deps)) if (dep) select(dep);
  selected.add(filename);
}
if (requested.length)
  for (const n of requested) {
    if (!Object.hasOwn(recipe.direct, n)) throw Error("Unknown target " + n);
    select(recipe.direct[n]);
  }
else for (const f of Object.values(recipe.direct)) select(f);
mkdirSync(join(dest, "files"), { recursive: true });
const out = {
  compilerSha256: recipe.compilerSha256,
  target,
  files: [],
  direct: {},
  bindings: {},
};
for (const filename of selected) {
  const row = recipe.crates[filename];
  const { name, kind, version, edition, package: pkg } = row;
  const dir = "/work/" + pkg + "-" + version;
  const source = join(sources, pkg + "-" + version);
  const fs = volume();
  for (const [path, data] of deps) fs.writeFile(path, data);
  for (const file of readdirSync(source, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!file.isFile()) continue;
    const relative = join(file.parentPath, file.name).slice(source.length + 1);
    if (relative.startsWith(".cargo")) continue;
    fs.writeFile(dir + "/" + relative, read(join(source, relative)));
  }
  for (const [file, hash] of Object.entries(row.generated ?? {}))
    fs.writeFile(
      "/out/" + file,
      checked(join(generatedPaths[pkg], file), hash),
    );
  const args = [
    "rustc",
    "--sysroot",
    "/sysroot",
    "--target=" + target,
    "--edition=" + edition,
    "-Zwasm-proc-macros",
    "--crate-name",
    name,
    "--crate-type",
    kind,
    "-Clink-arg=--import-undefined",
    "-Copt-level=s",
    "-Ccodegen-units=1",
    "-Cembed-bitcode=no",
    "-Cpanic=abort",
    "-Cstrip=symbols",
    "--cap-lints",
    "allow",
    "--color=never",
    "-Ldependency=/deps",
    "-Cmetadata=psisdk-" + filename.split("-").at(-1).split(".")[0],
  ];
  for (const value of row.cfg) args.push("--cfg", value);
  for (const [alias, dep] of Object.entries(row.deps)) {
    if (dep && !deps.has("/deps/" + dep)) throw Error("Missing " + dep);
    args.push("--extern", dep ? alias + "=/deps/" + dep : alias);
  }
  if (row.link) args.push("-Lnative=/out");
  for (const flag of row.link ?? []) args.push("-l", flag);
  args.push(dir + "/" + row.entry, "-o", "/out/" + filename);
  const [major, minor, patch] = version.split(".");
  const env = {
    RUST_SYSROOT: "/sysroot",
    TMPDIR: "/tmp",
    PSISERVE_WASM_CWD: dir,
    PWD: dir,
    HOME: "/work",
    LANG: "C",
    CARGO: "/sdk/cargo",
    RUSTC: "/sdk/rustc",
    RUSTC_BOOTSTRAP: "1",
    CARGO_CRATE_NAME: name,
    CARGO_MANIFEST_DIR: dir,
    CARGO_MANIFEST_PATH: dir + "/Cargo.toml",
    CARGO_PKG_NAME: pkg,
    CARGO_PKG_VERSION: version,
    CARGO_PKG_VERSION_MAJOR: major,
    CARGO_PKG_VERSION_MINOR: minor,
    CARGO_PKG_VERSION_PATCH: patch,
    CARGO_PKG_VERSION_PRE: "",
    SOURCE_DATE_EPOCH: "946684800",
    OUT_DIR: "/out",
    TARGET: target,
    HOST: target,
    PROFILE: "release",
  };
  console.log("rustc.wasm", filename);
  execute(
    compiler,
    fs,
    args,
    Object.entries(env).map(([k, v]) => k + "=" + v),
    true,
  );
  const bytes = Buffer.from(fs.readFile("/out/" + filename));
  if (!bytes.length || bytes.includes("/Users/") || bytes.includes("/home/"))
    throw Error("Invalid host-specific output " + filename);
  const path = "/deps/" + filename;
  deps.set(path, bytes);
  // Consumer metadata refers to the Wasm proc macros. Omit only helper
  // libraries already linked into those macros.
  if (recipe.hostOnly.includes(filename)) continue;
  const sha256 = sha(bytes);
  writeFileSync(join(dest, "files", sha256), bytes);
  out.files.push({ path, sha256, size: bytes.length });
  if (recipe.direct[name] === filename) {
    out.direct[name] = filename;
    const features = row.cfg
      .filter((c) => c.startsWith('feature="'))
      .map((c) => c.slice(9, -1))
      .sort();
    out.bindings[name] = [{ filename, features, version }];
  }
}
out.files.sort((a, b) => (a.path < b.path ? -1 : 1));
for (const key of ["direct", "bindings"])
  out[key] = Object.fromEntries(
    Object.keys(out[key]).sort().map((k) => [k, out[key][k]]),
  );
writeFileSync(
  join(dest, "manifest.json.tmp"),
  JSON.stringify(out, null, 2) + "\n",
);
renameSync(join(dest, "manifest.json.tmp"), join(dest, "manifest.json"));
console.log(
  "Completed",
  out.files.length,
  "prepared libraries",
  Object.keys(out.direct),
);
