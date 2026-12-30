// Integration fixtures are consumer projects, separate from the SDK.
// Point PSI_TEST_PROJECTS at sibling materialized Tickets, App Store and
// PsiDE working directories. PSI_TEST_TICKETS_RELEASE names a built folder.
import { readTree } from "../host.mjs";
import { resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { verifyPackages, subtree, materialize } from "../provider-packages.mjs";
import { readLock, writeLock } from "../interface-project.mjs";

export async function consumer(name) {
  const base = process.env.PSI_TEST_PROJECTS;
  if (!base) throw Error("Set PSI_TEST_PROJECTS to the directory of materialized app sources.");
  const files = await readTree(resolve(base,name));
  await verifyPackages(files);
  return files;
}
export async function ticketSchema(stem) {
  const base = process.env.PSI_TEST_TICKETS_RELEASE;
  if (!base) throw Error("Set PSI_TEST_TICKETS_RELEASE to the rebuilt Tickets folder.");
  const raw = await readFile(resolve(base,"server",stem+".schema.json"));
  return JSON.parse(raw.toString());
}
// Copy only the selected providers and their original CIDs. The small
// consumer can then choose its own methods without repinning a schema.
export async function withProviders(files,source,...accounts) {
  const out = new Map(files);
  const lock = readLock(files);
  const pins = await verifyPackages(source);
  lock.packages ??= {};
  for (const name of accounts) {
    const mount="deps/"+name;
    if (!pins[mount]) throw Error("Missing provider "+mount);
    lock.packages[mount]=pins[mount];
  }
  writeLock(out,lock);
  return materialize(out,async (_,mount)=>subtree(source,mount));
}
