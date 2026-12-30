// Never give a service worker an arbitrary URL to fetch or a cross-origin
// capability to keep. Each request gets a single-use reply port.
(async()=>{
    const parentOrigin=location.protocol+"//home."+location.host.slice(location.host.indexOf(".")+1);
    if (window.parent===window || window.parent!==window.top) return;
    if (location.pathname==="/signed-in.html" && location.hostname.split(".")[0]==="supervisor") {
        const response=await fetch("/sandbox/session",{cache:"no-store",credentials:"omit"});
        const user=response.ok && (await response.json()).user;
        window.parent.postMessage({type:"PSIBASE_SIGNED_IN",signedIn:!!user},parentOrigin);
        return;
    }
    if(location.pathname!=="/_node/link") return;
    const send=(data,ports=[])=>window.parent.postMessage(data,parentOrigin,ports);
    try {
        navigator.serviceWorker.addEventListener("message", event=>{
            if (event.source!==navigator.serviceWorker.controller || event.data?.kind!=="node.read" ||
                event.ports.length!==1) return;
            send(event.data,[event.ports[0],event.data.request.body]);
        });
        if (!navigator.serviceWorker.controller)
            await navigator.serviceWorker.register("/sw.js",{scope:"/"});
        await navigator.serviceWorker.ready;
        // A device losing its uplink does not disconnect the test ledger.
        // Tell matching local clients when the ledger can still answer.
        // Libraries such as TanStack pause all writes on the physical offline
        // event. Do not patch navigator, app code, or any other origin.
        window.addEventListener("offline",async()=>{
            try {
                const reply=await fetch("/common/chainid",{cache:"no-store",credentials:"omit"});
                if (!reply.ok || reply.headers.get("X-Psinodew")!=="local") return;
                for(let i=0;i<parent.frames.length;i++) {
                    const peer=parent.frames[i];
                    if(peer===window) continue;
                    try {
                        if(peer.origin===location.origin) peer.dispatchEvent(new peer.Event("online"));
                    } catch { /* A different app has its own transport. */ }
                }
            } catch { /* No local node is reachable either. */ }
        });
        send({kind:"node.ready"});
    } catch(e) {send({kind:"node.error",message:e.message});}
})();
