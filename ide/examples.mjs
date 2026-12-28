import { writeFile, readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
const dir = fileURLToPath(new URL("./examples/", import.meta.url));
// tools/examples.py owns pinned snapshots. Never regenerate their catalog
// from an absent, partially restored or edited working directory.
const pinned = JSON.parse(await readFile(join(dir, "index.json"), "utf8")).filter(item => item.source);
const examples = [];
for (const [folder, name] of [
  ["headcount", "Headcount"],
  ["gate", "Fresh Gate"],
  ["tickets", "Tickets"],
  ["oneseat", "One Seat"],
]) {
  const snapshot = pinned.find(item => item.folder === folder);
  if (snapshot) {
    examples.push(snapshot);
    continue;
  }
  if (folder === "tickets") throw Error("Missing Tickets source pin");
  const root = join(dir, folder);
  // app.toml and listing assets are source. Re-index the files without
  // rewriting the developer's project or synthesizing deployment metadata.
  await readFile(join(root, "app.toml"));
  const files = (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter((f) => f.isFile())
    .map((f) =>
      relative(root, join(f.parentPath, f.name)).replaceAll("\\", "/"),
    )
    .sort();
  examples.push({ folder, name, files });
}
await writeFile(
  join(dir, "index.json"),
  JSON.stringify(examples, null, 2) + "\n",
);
