// Transport only. A separate instance runs on each real account origin.
// A worker may be killed at any point. Recover its port from the live tab.
const label = location.hostname.split(".")[0];
const root = location.host.slice(label.length + 1);
const shell = "psinodew-boot-" + BUILD.version;
const isHome = label === "home";
self.addEventListener("install", event => event.waitUntil((async () => {
    if (!PIN.apps.includes(label) || isHome !== Object.hasOwn(BUILD.files,"/_node/install"))
        throw Error("Unexpected boot origin");
    const cache = await caches.open(shell);
    await Promise.all(Object.entries(BUILD.files).map(async ([path, digest]) => {
        const response = await fetch(path, {cache:"no-store", credentials:"omit", redirect:"error"});
        if (!response.ok) throw Error("Missing boot resource "+path);
        const hash = await crypto.subtle.digest("SHA-256", await response.clone().arrayBuffer());
        const hex = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2,"0")).join("");
        if (hex !== digest) throw Error("Wrong boot resource "+path);
        await cache.put(path, response);
    }));
})()));
self.addEventListener("activate", event => event.waitUntil((async () => {
    for (const key of await caches.keys())
        if (key.startsWith("psinodew-boot-") && key !== shell) await caches.delete(key);
    await self.clients.claim();
})()));

async function requestPort(request) {
    for (let i=0;i<160;i++) {
        const clients = await self.clients.matchAll({type:"window"});
        const link = clients.find(client => {
            const url = new URL(client.url);
            return isHome ? client.frameType==="top-level" :
                url.origin===location.origin && url.pathname==="/_node/link" && client.frameType==="nested";
        });
        if (link) {
            const channel = new MessageChannel();
            return new Promise((resolve,reject) => {
                const timer = setTimeout(() => {channel.port1.close();reject(Error("Node timeout"));},30000);
                channel.port1.onmessage = ({data}) => {
                    clearTimeout(timer);channel.port1.close();resolve(data);
                };
                link.postMessage({kind:"node.read", request}, [channel.port2,request.body]);
            });
        }
        await new Promise(resolve=>setTimeout(resolve,50));
    }
    throw Error("Open this app inside PsiDE Home");
}

async function route(req) {
    const url=new URL(req.url);
    const {pathname:path}=url, same=url.origin===location.origin;
    const deny=()=>new Response(null,{status:403});
    if (same && req.method==="GET") {
        let key=path;
        if (isHome && req.mode==="navigate" && (path==="/" || path==="/index.html" || path.startsWith("/@")))
            key="/_node/install";
        if (Object.hasOwn(BUILD.files,key))
            return (await (await caches.open(shell)).match(key)) || Response.error();
        if (isHome && /^\/sync\/(?:status|(?:proof|stream)\/\d+|(?:headers|delta)\/\d+\/\d+|cid\/[a-z0-9]+)$/.test(path))
            return fetch(req,{credentials:"omit",redirect:"error"});
    }
    const app=url.hostname.split(".")[0];
    if (url.protocol!==location.protocol || url.host!==app+"."+root ||
        !PIN.apps.includes(app) || (!same && req.mode==="navigate") ||
        !["GET","HEAD","POST"].includes(req.method) || path.startsWith("/_node/")) return deny();
    const headers = [...req.headers].filter(([k])=>!["cookie","proxy-authorization"].includes(k));
    const body=req.method==="POST" ? await req.arrayBuffer() : new ArrayBuffer(0);
    if(body.byteLength>8*1024*1024) return new Response(null,{status:413});
    const result=await requestPort({app,caller:label,path,method:req.method,mode:req.mode,
        destination:req.destination,contentType:req.headers.get("content-type") || "",search:url.search,headers,body});
    if (result.error) return new Response(result.error,{status:502});
    const empty=req.method==="HEAD" || [204,205,304].includes(result.status);
    return new Response(empty?null:result.body,{status:result.status,headers:result.headers});
}
self.addEventListener("fetch", event=>event.respondWith(route(event.request).catch(e=>
    new Response(e.message,{status:503,headers:{"Cache-Control":"no-store"}}))));
