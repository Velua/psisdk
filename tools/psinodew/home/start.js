(async()=>{
    "use strict";
    const note=document.querySelector("#note");
    const status=msg=>{note.textContent=msg;};
    const root=location.host.slice(location.host.indexOf(".")+1);
    const origin=app=>location.protocol+"//"+app+"."+root;
    const links=new Map();
    let node,settle,fail;
    const ready=new Promise((resolve,reject)=>{settle=resolve;fail=reject;});
    const forward=(event,caller)=>{
        const request=event.data.request;
        if(!request || request.caller!==caller || request.init || event.ports.length!==1 ||
            !(request.body instanceof ArrayBuffer)) return;
        node.postMessage({kind:"readHead",request},[event.ports[0],request.body]);
    };
    function listen(event) {
        const link=links.get(event.origin);
        if (!link || event.source!==link.frame.contentWindow) return;
        if (event.data?.kind==="node.ready") link.resolve();
        if (event.data?.kind==="node.error") link.reject(Error(link.app+" "+event.data.message));
        if (event.data?.kind==="node.read") forward(event,link.app);
    }
    function home(event) {
        if(event.source===navigator.serviceWorker.controller && event.data?.kind==="node.read")
            forward(event,"home");
    }
    function connect(app) {
        return new Promise((resolve,reject)=>{
            const frame=document.createElement("iframe");
            frame.hidden=true;
            frame.title="Local transport for "+app;
            const timeout=setTimeout(()=>reject(Error("Could not connect to "+app)),20000);
            links.set(origin(app),{app,frame,resolve:()=>{clearTimeout(timeout);resolve();},reject});
            frame.src=origin(app)+"/_node/link";
            document.documentElement.append(frame);
        });
    }
    const boot=select=>new Promise((resolve,reject)=>{
        const {port1,port2}=new MessageChannel();
        port1.onmessage=({data})=>{
            port1.close();
            if(data.error || data.status!==200) reject(Error(data.error||"Missing Home"));
            else resolve(data);
        };
        node.postMessage({kind:"readHead",request:{init:true,select,app:"home",path:"/"}},[port2]);
    });
    try {
        if(location.origin!==origin("home") || top!==window || !isSecureContext ||
            !navigator.serviceWorker || !navigator.storage?.getDirectory)
            throw Error("Open the HTTPS Home address in a browser with private file storage.");
        if (!navigator.serviceWorker.controller)
            await navigator.serviceWorker.register("/sw.js",{scope:"/"});
        await navigator.serviceWorker.ready;
        if (!navigator.serviceWorker.controller) await new Promise(resolve=>
            navigator.serviceWorker.addEventListener("controllerchange",resolve,{once:true}));
        const response=await fetch("/_node/psinodew.wasm");
        if(!response.ok) throw Error("Missing validator");
        const wasm=await response.arrayBuffer();
        node=new Worker("/_node/worker.js",{name:"PsiDE test network"});
        node.onerror=event=>fail(Error(event.message));
        node.onmessage=({data:d})=>{
            if (d.error || d.state==="error" || d.state==="offline") fail(Error(d.error || d.message || "Connect once to install this network."));
            if (d.state==="checking") status("Verifying the Psinet checkpoint…");
            if (d.state==="synced" || d.state==="restored") settle(d);
            if (d.nodeEvent?.phase==="files") status("Verifying app files…");
            if (d.nodeEvent?.phase==="cached") status("Preparing offline access…");
            if (d.nodeEvent) window.dispatchEvent(new CustomEvent("psinodew",{detail:d.nodeEvent}));
        };
        node.postMessage({home:true,live:true,sandbox:true,chain:PIN.chainId,policy:PIN.policy,mode:"delta",
            base:new URL("/sync/",location.href).href,wasm,backend:"opfs",cacheBytes:32<<20,
            pageBytes:65536,prefetch:false},[wasm]);
        const synced=await ready;
        if(synced.id!==PIN.baseId || synced.height!==PIN.height) throw Error("This device has a different checkpoint. Reopen the original test network.");
        document.getElementById("checkpoint").textContent="Psinet block "+synced.height.toLocaleString();

        const {body,headers,frames,accounts}=await boot();
        const html=new TextDecoder().decode(body);
        const policy=new Headers(headers).get("content-security-policy");
        if (!policy) throw Error("Missing verified Home policy");
        if (!frames.includes("supervisor") ||
            !frames.every(app=>app!=="home" && PIN.apps.includes(app))) throw Error("Invalid deployment catalog");
        window.addEventListener("message",listen);
        navigator.serviceWorker.addEventListener("message",home);
        await Promise.all(frames.map(connect));
        if (location.pathname==="/_node/install" || (location.pathname==="/" && synced.state!=="restored")) {
            status("Ready to use offline");
            document.querySelector("progress").value=1;
            const selection=document.getElementById("user");
            const current=new Headers(headers).get("X-Test-Actor");
            for(const name of accounts) selection.add(new Option("@"+name,name));
            selection.value=current;
            document.getElementById("actor").hidden=false;
            document.getElementById("actions").hidden=false;
            await new Promise(resolve=>{
                document.getElementById("home").onclick=()=>{
                    navigator.storage.persist?.().catch(()=>{});
                    resolve();
                };
            });
            if(selection.value!==current) await boot(selection.value);
            history.replaceState(null,"","/");
        }
        links.clear();
        // Publish the original document only after all app origins have their
        // own bootstrap and service worker. No rewriting of application scripts.
        document.open();
        window.addEventListener("message",listen);
        navigator.serviceWorker.addEventListener("message",home);
        document.write(html);
        document.close();
        await Promise.all(frames.map(connect));
    } catch(e) {
        node?.terminate();
        console.error("PsiDE startup",e.message);
        status(e.message);
        const retry=document.getElementById("retry");
        if(retry) {
            document.querySelector("progress").hidden=true;
            retry.hidden=false;
            retry.onclick=()=>location.reload();
        }
    }
})();
