// Offline service worker lifecycle tests. All origins, caches and responses are in memory.
import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createHash, webcrypto} from "node:crypto";
import {runInNewContext} from "node:vm";

const base="http://127.0.0.1:8773/";
const html=base+"index.html";
const template=await readFile(new URL("./sw.js",import.meta.url),"utf8");
const hash=data=>createHash("sha256").update(data).digest("hex");

function response(body) {
    return Object.defineProperty(new Response(body),"type",{value:"basic"});
}

function fixture() {
    const storage=new Map([["other app",new Map()]]);
    const caches={
        keys:async()=>[...storage.keys()],
        delete:async name=>storage.delete(name),
        open:async name=>{
            if (!storage.has(name)) storage.set(name,new Map());
            const map=storage.get(name);
            return {
                async match(url) {return map.has(url)?response(map.get(url)):undefined;},
                async put(url,r) {map.set(url,await r.text());},
            };
        },
    };
    let online=true;
    const origin=new Map(), requests=[];
    async function fetch(url,options) {
        requests.push(url);
        assert.equal(options.mode,"same-origin");
        assert.equal(options.credentials,"omit");
        assert.equal(options.redirect,"error");
        assert.equal(options.cache,"no-store");
        if (!online) throw Error("origin offline");
        return response(origin.get(url));
    }
    function make(version) {
        const files={"index.html":version,"icon-192.png":"icon-"+version};
        const hashes={};
        for (const [name,body] of Object.entries(files)) {
            hashes[name]=hash(body);
            origin.set(base+name,body);
        }
        const hooks={};
        const self={registration:{scope:base},addEventListener:(name,f)=>{hooks[name]=f;},clients:{claim(){}}};
        const code=template.replace("/*CONTENT*/",JSON.stringify(hashes));
        const digest=hash(code);
        runInNewContext(code.replace("/*VERSION*/",digest),{self,caches,fetch,URL,Response,crypto:webcrypto});
        function run(kind,request) {
            let work;
            const accept=promise=>{work=promise;};
            hooks[kind]({request,waitUntil:accept,respondWith:accept});
            return Promise.resolve(work);
        }
        return {
            install:()=>run("install"),activate:()=>run("activate"),
            read:(url=base,method="GET")=>run("fetch",{url,method}),
            cache:()=>storage.get("psinodew:"+base+":"+digest),
        };
    }
    return {make,requests,origin,storage,setOnline:value=>{online=value;}};
}

test("a partial update never displaces the working offline shell",async()=>{
    const env=fixture();
    const a=env.make("first");
    await a.install();
    await a.activate();
    const b=env.make("second");
    env.origin.set(base+"icon-192.png","corrupt");
    await assert.rejects(b.install(),/Unexpected psinodew asset/);
    assert.equal(b.cache(),undefined);
    env.setOnline(false);
    assert.equal(await (await a.read()).text(),"first");
    assert.equal(await (await a.read(html+"?launched=1")).text(),"first");
    env.setOnline(true);
    env.origin.set(base+"icon-192.png","icon-second");
    await b.install();
    assert.equal(await (await a.read()).text(),"first");
    await b.activate();
    assert.equal(a.cache(),undefined);
    assert(env.storage.has("other app"));
    env.setOnline(false);
    assert.equal(await (await b.read()).text(),"second");
});

test("bad local bytes are rejected offline and repaired only against the expected digest",async()=>{
    const env=fixture();
    const a=env.make("trusted");
    await a.install();
    await a.activate();
    a.cache().set(html,"tampered");
    env.setOnline(false);
    await assert.rejects(a.read(),/origin offline/);
    env.setOnline(true);
    env.origin.set(html,"unexpected");
    await assert.rejects(a.read(),/Unexpected psinodew asset/);
    env.origin.set(html,"trusted");
    assert.equal(await (await a.read()).text(),"trusted");
    assert.equal(a.cache().get(html),"trusted");
});

test("only packaged GET routes may resolve, regardless of connectivity",async()=>{
    const env=fixture();
    const a=env.make("first");
    await a.install();
    await a.activate();
    const count=env.requests.length;
    for (const r of [await a.read(html,"POST"),await a.read(base+"other"),await a.read("https://invalid.example/index.html")]) {
        assert.equal(r.type,"error");
    }
    assert.equal(env.requests.length,count);
});
