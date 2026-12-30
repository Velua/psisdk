"use strict";
const files = /*CONTENT*/;
const base = self.registration.scope;
const prefix = "psinodew:" + base + ":";
const cacheKey = prefix + "/*VERSION*/";
const urlFor = name => new URL(name, base).href;
const routes = new Map(Object.keys(files).map(name=>[urlFor(name), name]));
routes.set(base, "index.html");

async function matches(name, response) {
    if (!response?.ok || response.redirected || response.type !== "basic") return false;
    const digest = await crypto.subtle.digest("SHA-256", await response.clone().arrayBuffer());
    return Array.from(new Uint8Array(digest), b=>b.toString(16).padStart(2,"0")).join("") === files[name];
}

async function verifiedFetch(name, cache) {
    const url = urlFor(name);
    const r = await fetch(url, {cache:"no-store", redirect:"error", credentials:"omit", mode:"same-origin"});
    if (!await matches(name,r)) throw Error("Unexpected psinodew asset " + name);
    await cache.put(url, r.clone());
    return r;
}

self.addEventListener("install", event => event.waitUntil((async()=>{
    const cache = await caches.open(cacheKey);
    try {
        for (const name of Object.keys(files)) await verifiedFetch(name, cache);
    } catch (error) {
        await caches.delete(cacheKey);
        throw error;
    }
})()));

// A replacement activates after the last old window closes. Never interrupt a replay.
self.addEventListener("activate", event => event.waitUntil((async()=>{
    for (const key of await caches.keys()) {
        if (key.startsWith(prefix) && key !== cacheKey) await caches.delete(key);
    }
    await self.clients.claim();
})()));

self.addEventListener("fetch", event => {
    const req = event.request;
    const url = new URL(req.url);
    // Pass through only the read-only validation feed. Never cache a
    // purported head or fall back to replaying stale network responses.
    if (/*LIVE*/false && req.method==="GET" && url.href.startsWith(base) &&
        /^sync\/(status|(proof|stream)\/[1-9][0-9]{0,9}|(headers|delta|blocks)\/[1-9][0-9]{0,9}\/[1-9][0-9]{0,2})$/.test(url.href.slice(base.length))) {
        event.respondWith(fetch(url.href,{cache:"no-store",redirect:"error",credentials:"omit",mode:"same-origin"}));
        return;
    }
    url.search = "";
    url.hash = "";
    const name = routes.get(url.href);
    if (req.method !== "GET" || !name) {
        event.respondWith(Response.error());
        return;
    }
    event.respondWith((async()=>{
        const cache = await caches.open(cacheKey);
        const hit = await cache.match(urlFor(name));
        if (await matches(name,hit)) return hit;
        return verifiedFetch(name,cache);
    })());
});
