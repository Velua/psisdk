// Local fork only. There is no Vault enrollment, network login or production
// session. A new fork gets two nonextractable test signing keys. The ledger's
// initial block contains only the matching public keys.
async function createSessions({chainId,root,hostApps,providers=hostApps,bootstrap,submit,readEvents}) {
    const {newActor,signPacked,checkActions}=createTestWallet();
    const accounts=["alicebob","carolbob"];
    // Numeric account IDs of the seed signers, using the pinned account codec.
    const numbers={alicebob:"655185391661350912",carolbob:"5402346343618314240"};
    const db=await new Promise((resolve,reject)=>{
        const open=indexedDB.open("psinodew.local-actors-v1-"+chainId,1);
        open.onupgradeneeded=()=>open.result.createObjectStore("test");
        open.onsuccess=()=>resolve(open.result);
        open.onerror=()=>reject(open.error);
    });
    const saved=(mode,act)=>new Promise((resolve,reject)=>{
        const t=db.transaction("test",mode,{durability:"strict"});
        const op=act(t.objectStore("test"));
        t.oncomplete=()=>resolve(op.result);
        t.onabort=()=>reject(t.error||Error("Failed to persist test account"));
    });
    let keys=await saved("readonly",s=>s.get("actors"));
    if(!keys) {
        const [alicebob,carolbob]=await Promise.all(accounts.map(newActor));
        try {
            await saved("readwrite",s=>s.add({alicebob,carolbob},"actors"));
        } catch(e) {if(e.name!=="ConstraintError")throw e;}
        keys=await saved("readonly",s=>s.get("actors"));
    }
    const savedUser=await saved("readonly",s=>s.get("active"));
    let user=accounts.includes(savedUser)?savedUser:accounts[0];
    // A short-lived *local* capability. Never forwarded to a network provider.
    let token=crypto.randomUUID();
    let head=await bootstrap(Object.fromEntries(accounts.map(name=>[name,keys[name].publicHex])));
    const ctrl=r=>r.app==="supervisor"&&r.caller==="supervisor";
    const signed=r=>r.caller==="supervisor"&&new Headers(r.headers).get("Authorization")==="Bearer "+token;
    function visitor(r) {
        if (signed(r)) return user;
        return hostApps.includes(r.caller)&&r.caller===r.app?user:null;
    }
    const json=(data,status=200)=>Response.json(data,{status,headers:{"Cache-Control":"no-store"}});
    const forbidden=()=>new Response("Test account scope refused",{status:403});
    const label=location.protocol+"//";
    const origins=providers.map(a=>label+a+"."+root).join(" ");
    function page(frame) {
        const ancestors=frame?hostApps.map(app=>label+app+"."+root).join(" "):"'none'";
        const csp="default-src 'none';script-src 'self' 'wasm-unsafe-eval';base-uri 'none';form-action 'none';frame-ancestors "+ancestors+";connect-src 'self' "+origins+";style-src 'unsafe-inline'";
        return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><title>PsiDE test network</title>
            <meta name="viewport" content="width=device-width,initial-scale=1">
            <style>body{color-scheme:light dark;font:16px system-ui;margin:0}main{margin:8vh auto;max-width:22rem;padding:2rem}button{display:block;width:100%;font:inherit;font-weight:550;padding:.85rem;margin:.7rem 0;color:white;background:#4443bc;border:none;border-radius:.8rem;cursor:pointer}button:last-child{background:transparent;color:inherit;border:1px solid #8888}</style>
            ${frame?"":"<main><h1>Switch test account</h1><p>These accounts and their test tokens stay in this browser.</p></main>"}
            <script type="module" src="/_node/test-host.js"></script></html>`,
            {headers:{"Content-Type":"text/html; charset=utf-8","Content-Security-Policy":csp,"Cache-Control":"no-store","Referrer-Policy":"no-referrer"}});
    }
    // Only the private bootstrap channel and an authorized Supervisor request
    // can reach this selector. There is no account or key from another chain.
    async function select(name) {
        if(!accounts.includes(name)) throw Error("Unknown test account");
        await saved("readwrite",s=>s.put(name,"active"));
        user=name;
        token=crypto.randomUUID();
    }
    // Keep test preferences across offline restarts without ever consulting
    // production Vault. The stock host binds the request to the calling app.
    // Use separate nonextractable storage keys, never a signing key.
    async function settings(request) {
        const denied=()=>json({ok:false,code:"refused"});
        if(request.body.byteLength>(1<<20))return denied();
        let input;
        try {input=JSON.parse(new TextDecoder().decode(request.body));}catch{return denied();}
        const {op,account,app,name,data}=input??{};
        const sealing=op==="ks/seal";
        if(account!==user || !hostApps.includes(app) || (!sealing && op!=="ks/open") ||
            typeof name!=="string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name) ||
            typeof data!=="string" || data.length%2 || /[^a-f0-9]/.test(data) ||
            data.length>(262144+(sealing?0:28))*2 || (!sealing && data.length<56))
            return denied();
        const slot=["settings-v1",account,app];
        let key=await saved("readonly",store=>store.get(slot));
        if(!key) {
            if(!sealing)return denied();
            key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
            await saved("readwrite",store=>store.add(key,slot));
        }
        const src=new Uint8Array(data.length/2);
        for(let i=0;i<src.length;i++)src[i]=parseInt(data.slice(2*i,2*i+2),16);
        const iv=sealing?crypto.getRandomValues(new Uint8Array(12)):src.subarray(0,12);
        const additionalData=new TextEncoder().encode(JSON.stringify([chainId,...slot,name]));
        const params={name:"AES-GCM",iv,additionalData};
        const hex=bytes=>Array.from(bytes,n=>n.toString(16).padStart(2,"0")).join("");
        try {
            const result=new Uint8Array(sealing?await crypto.subtle.encrypt(params,key,src)
                :await crypto.subtle.decrypt(params,key,src.subarray(12)));
            if(!signed(request) || account!==user)return denied();
            return json({ok:true,value:sealing?{sealed:hex(iv)+hex(result)}:{data:hex(result)}});
        } catch {return denied();}
    }
    let queue=Promise.resolve();
    async function write(request) {
        if(!signed(request))return forbidden();
        const {path,body}=request;
        if(path==="/sandbox/seal")return settings(request);
        if(path==="/sandbox/switch") {
            if(body.byteLength>1024)return forbidden();
            let input;
            try {input=JSON.parse(new TextDecoder().decode(body));}catch{return forbidden();}
            if(input?.from!==user || !accounts.includes(input.to))return forbidden();
            await select(input.to);
            return json({user});
        }
        // The host runs the real plugin authorization checks. Bind the exact
        // approved PSSZ list to this session. Native Transact checks proofs and
        // runs every action in one transaction with the service's own rules.
        const headers=new Headers(request.headers);
        if(path!=="/sandbox/submit" || request.search || headers.get("X-Test-Actor")!==user ||
            headers.get("Content-Type")!=="application/octet-stream")return forbidden();
        const actions=new Uint8Array(body);
        if(actions.length>head.maxBlockSize)return new Response("Transaction exceeds block size",{status:413});
        if(!checkActions(actions,numbers[user]))return forbidden();
        const bytes=await signPacked(keys[user],{headId:head.blockId,headTime:head.headTime,
            refBlockIndex:head.refBlockIndex,checker:head.checker,claimBudget:head.claimBudget},actions);
        if(!signed(request))return forbidden();
        head=await submit(bytes);
        return json({height:head.height,blockId:head.blockId,answers:head.answersHex});
    }
    async function handle(r) {
        const {app,caller,path,method}=r;
        if(path==="/common/whoami") {
            if(method!=="GET" || app!==caller)return forbidden();
            return json({account:ctrl(r)?user:visitor(r)});
        }
        if(ctrl(r)&&method==="GET"&&["/host.html","/switch.html","/sign-in.html"].includes(path))
            return page(path==="/host.html");
        if(!path.startsWith("/sandbox/"))return null;
        if(!ctrl(r))return forbidden();
        if(path==="/sandbox/session"&&method==="GET"&&r.mode!=="navigate") return json({user,accounts,token,height:head.height,hostApps,providers});
        if(path==="/sandbox/events" && method==="GET" && !r.search && r.mode!=="navigate" && signed(r)) {
            // Never put event data in a cross-document notification. The current
            // actor and committed block are determined here, not by the caller.
            // Publishing an event before the journal commit would expose a
            // speculative block. Wait for the actor's pending submission.
            await queue;
            if(!signed(r))return forbidden();
            return json(readEvents({blockId:head.blockId,user}));
        }
        if(method!=="POST"||!signed(r))return forbidden();
        const done=queue.then(()=>write(r));
        queue=done.catch(()=>{});
        return done;
    }
    return {handle,visitor,select,accounts};
}
