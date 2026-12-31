import assert from "node:assert/strict";
import test from "node:test";
import { selfPreview } from "../self-preview.mjs";

const text = value => new TextEncoder().encode(value);
const vendor = "inputs/web/deps.json";
function fixture() {
  const project = new Map([
    ["app.toml", text('account = "appstore"\n[pages]\nentry = "ui/src/store.tsx"\n')],
    ["ui/src/store.tsx", text('import {clientPlugin} from "@psibase/common-lib";')],
    ["ui/index.html", text("<div id=root></div>")],
    [vendor, text('{"modules":{},"aliases":{}}')],
    ["inputs/web/declarations.json", text("not a runtime module")],
    ["inputs/sdk/secret", text("unrelated")],
  ]);
  const files = new Map([
    ["site/index.html", project.get("ui/index.html")],
    ["schema/live.bin", text("bin")],
    ["schema/live.graphql", text("sdl")],
    ["client/client-plugin.wasm", new Uint8Array(8)],
  ]);
  return { project, result: { account:"appstore", files } };
}

test("App Store sends only UI, pinned web dependencies and compiled schemas to the sandbox bundler", t => {
  const original = globalThis.Worker;
  t.after(() => {
    if (original === undefined) delete globalThis.Worker;
    else globalThis.Worker = original;
  });
  let worker;
  globalThis.Worker = class {
    postMessage(message) { this.sent = message; worker = this; }
    terminate() {}
  };
  for (const archive of [false,true]) {
    const { project,result } = fixture();
    const pinned = project.get(vendor);
    if (archive) {
      for (const [name,data] of project) result.files.set("source/"+name, data);
      project.set(vendor, text("subsequent draft change"));
    }
    const frame = { setAttribute(key,value) { this[key] = value; } };
    const stop = selfPreview(frame,result,"appstore",bytes=>Buffer.from(bytes).toString("base64"),assert.fail,project);
    try {
      const { source, schemas, store } = worker.sent;
      assert.deepEqual(store,{account:"appstore",pages:{entry:"ui/src/store.tsx"}});
      assert.deepEqual([...source.keys()].sort(),[vendor,"ui/index.html","ui/src/store.tsx"]);
      assert.deepEqual(source.get(vendor), pinned);
      assert.deepEqual([...schemas.keys()],["schema/live.bin","schema/live.graphql"]);
      worker.onmessage({data:{code:"void 0"}});
      assert.equal(frame.sandbox,"allow-scripts allow-forms");
      assert.match(frame.srcdoc,/connect-src 'none';frame-src 'none';worker-src 'none'/);
    } finally { stop(); }
  }
});

test("App Store rejects missing and over-budget web exports before starting a worker", () => {
  const { project,result } = fixture();
  const launch = () => selfPreview({setAttribute(){}},result,"appstore",undefined,assert.fail,project);
  project.delete(vendor);
  assert.throws(launch,/Missing web input inputs\/web\/deps\.json/);
  project.set(vendor,new Uint8Array(8*1024*1024));
  assert.throws(launch,/exceeds 8 MiB/);
});

test("a thin App Store archive resolves only the pinned web modules, independent of the draft", t => {
  const original=globalThis.Worker;
  t.after(()=>{if(original===undefined)delete globalThis.Worker;else globalThis.Worker=original;});
  const {project,result}=fixture();
  const pin={handle:"bafybeiae5l2f3vt7c47mnjpl44e7u62mik4me7cdnlnt6yz5ufxp2l3ayi",publisher:"appstore"};
  for(const [name,data] of project)if(!name.startsWith("inputs/"))result.files.set("source/"+name,data);
  result.files.set("source/dependencies.lock",text(JSON.stringify({format:1,packages:{"inputs/web":pin,"ui/common":pin,"inputs/simulator":{}}})));
  let request;
  globalThis.Worker=class {postMessage(msg){request=msg;}terminate(){}};
  const stop=selfPreview({setAttribute(){}},result,"appstore",null,assert.fail,project);
  try {
    assert.deepEqual(request.webPins,{"inputs/web":pin,"ui/common":pin});
    assert.deepEqual([...request.source.keys()].sort(),["ui/index.html","ui/src/store.tsx"]);
  } finally {stop();}
});

test("page discovery works without the service's CID-mounted Cargo dependency", t => {
  const original=globalThis.Worker;
  t.after(()=>{if(original===undefined)delete globalThis.Worker;else globalThis.Worker=original;});
  const {project,result}=fixture();
  project.set("app.toml",text('account = "appstore"\n[service]\n[pages]\nentry = "ui/src/store.tsx"\n'));
  project.set("service/Cargo.toml",text('[package]\nname="store"\n[dependencies]\nr-ipfs={path="../libraries/r-ipfs"}'));
  project.set("service/src/lib.rs",text('pub fn example() {}'));
  const pin={handle:"bafybeiae5l2f3vt7c47mnjpl44e7u62mik4me7cdnlnt6yz5ufxp2l3ayi",publisher:"appstore"};
  project.set("dependencies.lock",text(JSON.stringify({format:1,packages:{"inputs/web":pin}})));
  for (const [name,data] of project) if (!name.startsWith("inputs/")) result.files.set("source/"+name,data);
  let request;
  globalThis.Worker=class {postMessage(msg){request=msg;}terminate(){}};
  const stop=selfPreview({setAttribute(){}},result,"appstore",null,assert.fail);
  try {assert.equal(request.store.pages.entry,"ui/src/store.tsx");}
  finally {stop();}
});
