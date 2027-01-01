// Runs inside the validator worker. Only the committed database can answer
// a read. The first local revision selects one immutable set of site CIDs.
self.homeRequests=function homeRequests() {
    let invoke,head,tree,loading,frames;
    const pending=[],text=new TextEncoder();
    const pages=new Map(), chunks=new Map();
    // Match the platform default in Ipfs/query-service/src/site.rs. Absence
    // of a policy never authorizes embedding the app in another origin.
    const defaultPolicy="default-src 'self';script-src 'self';style-src 'self' 'unsafe-inline';"+
        "img-src 'self' data: profiles.{{root}}/avatar/ branding.{{root}};font-src 'self';"+
        "connect-src 'self' profiles.{{root}} tokens.{{root}};frame-src supervisor.{{root}};"+
        "frame-ancestors 'self';base-uri 'none';form-action 'self';object-src 'none';";
    const root=location.host.slice(location.host.indexOf(".")+1);
    const events=data=>postMessage({nodeEvent:data});
    let sessions,revision,journal,poisoned=false,write=Promise.resolve();
    // Keep the authenticated network and simulator timelines strictly separate.
    // Public bootstrap inputs and the signed blocks with billing records.
    // Never acknowledge an uncommitted revision, or replay on a different base.
    function transact(mode,fn) {
        return new Promise((resolve,reject)=>{
            const tx=journal.transaction("blocks",mode,{durability:"strict"});
            const req=fn(tx.objectStore("blocks"));
            tx.oncomplete=()=>resolve(req.result);
            tx.onabort=()=>reject(tx.error || Error("Unable to persist local block"));
        });
    }
    function run(op,bytes) {
        const next=invoke(op,bytes);
        if(!next.sandbox || next.height!==revision.number+1 || !/^[a-f0-9]{64}$/i.test(next.blockId))
            throw Error("Invalid local block");
        return next;
    }
    function journalBytes(hex) {
        if(typeof hex!=="string" || hex.length%2 || !/^[a-f0-9]+$/i.test(hex))
            throw Error("Invalid native journal");
        const bytes=new Uint8Array(hex.length/2);
        for(let i=0;i<bytes.length;i++) bytes[i]=Number.parseInt(hex.slice(i*2,i*2+2),16);
        return bytes;
    }
    async function commit(op,bytes) {
        if(poisoned) throw Error("Reopen to recover the last saved test block");
        const next=run(op,bytes);
        // A replay must also reproduce subjective billing. The proposed
        // transaction alone does not commit the block's subjective inputs.
        let row;
        try {
            const stored=op===46?bytes:journalBytes(next.journalHex);
            row={number:next.height,id:next.blockId,bytes:stored};
            await transact("readwrite",blocks=>blocks.add(row));
        } catch(e) {
            poisoned=true;
            throw Error("Block was not saved. Reopen the test network. "+e.message);
        }
        revision=row;
        // The worker only needs the signing head and return bytes after commit.
        delete next.journalHex;
        delete next.trace;
        delete next.traceHex;
        events({phase:"block",height:row.number,id:row.id,bytes:bytes.length});
        return next;
    }
    async function bootstrap(keys) {
        if (journal) throw Error("Test network already open");
        journal=await new Promise((resolve,reject)=>{
            const req=indexedDB.open("psinodew-test-v1-"+PIN.chainId+"-"+head.row.id,1);
            req.onupgradeneeded=()=>req.result.createObjectStore("blocks",{keyPath:"number"});
            req.onsuccess=()=>resolve(req.result);
            req.onerror=()=>reject(req.error);
        });
        const seed=text.encode(JSON.stringify({alicebob:keys.alicebob,carolbob:keys.carolbob}));
        let result,initial,blocks=0;
        for(;;) {
            const range=IDBKeyRange.lowerBound(revision.number,true);
            const rows=await transact("readonly",store=>store.getAll(range,64));
            for(const row of rows) {
                if(!blocks && decode.decode(row.bytes)!==decode.decode(seed)) throw Error("The test account keys do not match this fork");
                result=run(blocks++===0 ? 46 : 47,row.bytes);
                initial??=result;
                if(result.blockId!==row.id || result.height!==row.number) throw Error("Local block replay failed at "+row.number);
                revision=row;
            }
            if(rows.length<64) break;
        }
        if (!blocks) return commit(46,seed);
        events({phase:"replay",blocks,height:revision.number,id:revision.id});
        return {...result,checkersHex:initial.checkersHex};
    }
    function submit(bytes) {
        const tx=write.then(()=>commit(45,new Uint8Array(bytes)));
        // The sites are read again before the next write or read: a failure
        // there is not the transaction's, and is reported apart from it.
        write=tx.then(refresh,()=>{}).catch(e=>events({phase:"failure",app:"ipfs",path:"/sites",reason:String(e.message).slice(0,200)}));
        return tx;
    }
    // A leaf of a file the fork published has no copy on the static host. It
    // is read from the fork's own Files rows and checked by its CID as any is.
    async function leaf(cid) {
        const res=await fetch("/sync/cid/"+cid,{cache:"no-store",credentials:"omit",redirect:"error"});
        if (res.ok) return res;
        const spec=text.encode(JSON.stringify({account:"ipfs",method:"POST",target:"/graphql",
            contentType:"application/x-ipfs-chunk"}));
        const body=text.encode(cid), frame=new Uint8Array(4+spec.length+body.length);
        new DataView(frame.buffer).setUint32(0,spec.length,true);
        frame.set(spec,4);
        frame.set(body,4+spec.length);
        const output=invoke(43,frame);
        const size=new DataView(output.buffer,output.byteOffset).getUint32(0,true);
        if (JSON.parse(decode.decode(output.subarray(4,4+size))).status!==200) throw Error("Missing Files chunk "+cid);
        return output.slice(4+size);
    }
    // A block of the fork may publish a site. The catalog is read again at
    // the fork's head, and only a site whose folder changed is fetched.
    async function refresh() {
        if (!tree) return;
        const next=readCatalog(invoke,PIN.apps);
        if (next.id!==revision.id || next.height!==revision.number) throw Error("Different state for site catalog");
        const changed=Object.keys(next.sites).filter(a=>next.sites[a].cid!==tree.sites[a]?.cid);
        const gone=Object.keys(tree.sites).filter(a=>!next.sites[a]);
        if (!changed.length && !gone.length) return;
        await hydrateSites(next,changed,{fetchChunk:leaf});
        for (const a of changed)
            for (const file of next.sites[a].files) for (const part of file.chunks)
                chunks.set(part.cid,part);
        for (const a of [...changed,...gone]) pages.delete(a);
        tree=next;
        events({phase:"sites",height:next.height,sites:Object.fromEntries(changed.map(a=>[a,next.sites[a].cid])),gone});
    }
    // Native execution advances the in-memory revision before the journal
    // commit completes. Never read that speculative state. Check the tail
    // again after each await, then run the native read synchronously with
    // the committed revision. Readers do not queue behind one another.
    async function committedRead(read) {
        let tail;
        do {
            tail=write;
            await tail;
        } while(tail!==write);
        if(poisoned) throw Error("Reopen the test network");
        return read(revision);
    }
    async function install() {
        if (tree) return tree;
        if (loading) return loading;
        const catalog=readCatalog(invoke,PIN.apps);
        if (catalog.id!==head.row.id || catalog.height!==head.row.number) throw Error("Different state for site catalog");
        for (const a of PIN.core) if (!catalog.sites[a]) throw Error("Missing deployment for "+a);
        loading=(async()=>{
            let received=0,bytes=0;
            const names=Object.keys(catalog.sites);
            events({phase:"files",count:names.length});
            await hydrateSites(catalog,names,{fetchChunk:async cid=>{
                const res=await fetch("/sync/cid/"+cid,{cache:"no-store",credentials:"omit",redirect:"error"});
                if (!res.ok) throw Error("Missing Files chunk "+cid);
                received++;bytes+=Number(res.headers.get("content-length"));
                return res;
            }});
            for (const site of Object.values(catalog.sites))
                for (const file of site.files) for(const part of file.chunks)
                    chunks.set(part.cid,part);
            // A verified site may use the test actor for local reads. This never
            // grants permission to sign or submit actions. Install even
            // when the first navigation is a deep link to another application.
            frames=names.filter(name=>{
                if (name==="home") return false;
                const paths=new Set(catalog.sites[name].files.map(f=>f.path));
                const base=paths.has("/psibase.json")?"/site":"";
                return paths.has(base+"/index.html");
            });
            // A test account has no site until the fork publishes one. Its
            // frame is linked from the start, so that site opens when it does.
            for (const name of PIN.test) if (!frames.includes(name)) frames.push(name);
            revision=head.row;
            sessions=await createSessions({
                chainId:PIN.chainId,root,hostApps:["home",...frames.filter(name=>name!=="supervisor")],
                providers:PIN.apps,bootstrap,submit,readEvents:spec=>{
                    if(poisoned || spec.blockId!==revision.id) throw Error("Stale local event session");
                    return invoke(50,text.encode(JSON.stringify(spec)));
                }
            });
            tree=catalog;
            // Opening the sessions replayed this device's saved blocks: the
            // sites are the fork's from here on.
            await refresh();
            events({phase:"cached",height:catalog.height,received,bytes,
                sites:Object.fromEntries(names.map(a=>[a,catalog.sites[a].cid]))});
            return tree;
        })();
        return loading;
    }
    async function settings(app) {
        if(!pages.has(app)) pages.set(app,siteSettings(tree,app));
        return pages.get(app);
    }
    async function serve(app,path,mode) {
        const doc=mode==="navigate";
        // A page comes from the sites of the committed head, as a read does:
        // a block that publishes a site is followed before the next page.
        const res=await serveSite(await committedRead(()=>tree),app,path,{spa:doc});
        if (!res.ok) return res;
        if (!doc && !res.headers.get("Content-Type")?.startsWith("text/html")) return res;
        const source=res.headers.get("X-Psinodew-Account");
        const meta=await settings(source);
        const route=decodeURIComponent(res.headers.get("X-Psinodew-Path"));
        const policy=JSON.parse(meta["_csp-paths"]||"{}")[route]??meta._csp??defaultPolicy;
        if(typeof policy!=="string"||!policy.trim()) throw Error("Missing app policy for "+app);
        res.headers.set("Content-Security-Policy",policy.replaceAll("{{root}}",root).trim());
        return res;
    }
    // A leaf of a file that is no site's (a folder somebody stored in an
    // account's files) was not fetched when the network opened. It is asked
    // of the static host when a query first needs it: one address of this
    // origin, made of the CID the chain named; at most one leaf of bytes;
    // taken only if those bytes hash to that CID, and then kept as any leaf
    // is. Nothing: the static host has no such leaf.
    async function storedLeaf(cid) {
        const res=await fetch("/sync/cid/"+cid,{cache:"no-store",credentials:"omit",redirect:"error"});
        if (!res.ok || !res.body) return null;
        const most=1<<20, parts=[], reader=res.body.getReader();
        let size=0;
        for (;;) {
            const {done,value}=await reader.read();
            if (done) break;
            size+=value.length;
            if (size>most) {
                await reader.cancel();
                throw Error("Oversize Files chunk");
            }
            parts.push(value);
        }
        const bytes=new Uint8Array(size);
        let at=0;
        for (const part of parts) {bytes.set(part,at);at+=part.length;}
        return verifiedChunk({cid,bytes:size},async()=>new Response(bytes));
    }
    // A query may read a file referenced by a signed folder. A leaf of a
    // site is read from what was stored when the network opened; a leaf of
    // any other signed folder by `storedLeaf`. The guest names no address:
    // the CID is the chain's, and what comes back is held to it.
    async function query(input) {
        const asked=new Set();
        for(;;) {
            try {return await committedRead(at=>({at,output:invoke(43,input)}));}
            catch(e) {
                const cid=/^Missing verified chunk (bafkrei[a-z2-7]{52})$/.exec(e.message)?.[1];
                // 256 leaves: the longest file the node puts together from rows.
                if (!cid || asked.has(cid) || asked.size>=256) throw e;
                asked.add(cid);
                const data=chunks.has(cid)?await verifiedChunk(chunks.get(cid)):await storedLeaf(cid);
                if (!data) throw e;
                const stored=await committedRead(()=>invoke(49,data));
                if (stored.cid!==cid || stored.bytes!==data.length) throw Error("Unable to restore Files data");
            }
        }
    }
    async function local(request) {
        const {app,method,path,body,contentType}=request;
        let data,details;
        if (path==="/common/chainid" || path==="/common/rootdomain" || path==="/common/thisservice") {
            const answer=path.endsWith("/chainid")?PIN.chainId.toUpperCase():path.endsWith("/rootdomain")?root.split(":")[0]:app;
            data=text.encode(JSON.stringify(answer));
            details={status:200,contentType:"application/json",height:revision.number,id:revision.id};
        } else {
            const get=method==="GET" && !path.startsWith("/common/") && path!=="/pql-schema";
            const spec=text.encode(JSON.stringify({
                account:app,target:path+((get || path==="/common/account-exists")?request.search||"":""),
                method,contentType,user:request.via?null:sessions?.visitor(request)??null,
                via:request.via,picture:get && request.destination==="image",
                ifNoneMatch:get?new Headers(request.headers).get("If-None-Match")??undefined:undefined
            }));
            const frame=new Uint8Array(4+spec.length+body.byteLength);
            new DataView(frame.buffer).setUint32(0,spec.length,true);
            frame.set(spec,4);
            frame.set(new Uint8Array(body),4+spec.length);
            const {at,output}=await query(frame);
            const bytes=new DataView(output.buffer).getUint32(0,true);
            details=JSON.parse(decode.decode(output.subarray(4,4+bytes)));
            if(details.height!==at.number || details.id!==at.id) throw Error("Query at unexpected revision");
            data=output.subarray(4+bytes);
            events({phase:"query",app,path,bytes:data.length,requestBytes:body.byteLength,
                height:details.height,id:details.id,status:details.status});
        }
        return new Response([204,205,304].includes(details.status)?null:data,{status:details.status,headers:{
            "Content-Type":details.contentType,"Psibase-Block":String(details.height),
            "Psibase-Block-Id":details.id,"X-Psinodew":"local","Cache-Control":"no-store",...details.headers
        }});
    }
    // A site owns documents. Requests for application data that aren't
    // public files go to its deployed query service, never to the SPA shell.
    async function resource(request) {
        const {app,path,mode,method,via}=request;
        if (mode==="navigate") return serve(app,path,mode);
        const res=await serve(app,path,mode);
        if (res.status!==404) {
            if (!via) return res;
            // Home probes the route before opening it. Never execute another
            // site's documents or scripts in the proxy origin.
            const type=res.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
            if(type==="text/html") return new Response(null,{status:res.status,headers:{"Cache-Control":"no-store"}});
            const picture=type==="image/svg+xml" && request.destination==="image";
            if(!picture && !["application/json","application/octet-stream","application/zip","image/avif",
                "image/gif","image/jpeg","image/png","image/webp","image/x-icon","text/plain"].includes(type))
                return new Response(null,{status:403});
            res.headers.set("Content-Security-Policy","sandbox; default-src 'none'");
            if(picture)res.headers.set("Vary","Sec-Fetch-Dest");
            if(type==="application/zip"||type==="application/octet-stream")
                res.headers.set("Content-Disposition","attachment");
            return res;
        }
        if (path.startsWith("/common/") || path.startsWith("/_node/") ||
            path.startsWith("/sandbox/") || path.startsWith("/proxy/")) return res;
        if (via && method==="HEAD") {
            const probe=await serve(app,path,"navigate");
            return new Response(null,{status:probe.status,headers:{"Cache-Control":"no-store"}});
        }
        const data=await local({...request,method:"GET"});
        // The native Files fallback refuses Brotli for an unencoded request.
        // Home only needs the status of its document probes. Confirm the route
        // using the verified site resolver, which can decode stored pages.
        if(data.status===406 && via && !request.destination && tree.sites[app]) {
            const page=await serveSite(tree,app,path);
            if(page.ok && page.headers.get("Content-Type")?.startsWith("text/html"))
                return new Response(null,{status:200,headers:{"Cache-Control":"no-store"}});
        }
        return data;
    }
    async function dispatch(request,port) {
        try {
            const proxy=/^\/proxy\/([a-z0-9-]+)(\/[^?#]*)$/.exec(request.path);
            if(proxy) {
                if(request.caller!==request.app || request.mode==="navigate" ||
                    !["","empty","image"].includes(request.destination??""))
                    throw Error("Unavailable proxy origin");
                request={...request,via:request.caller,app:proxy[1],path:proxy[2]};
            }
            const {app,path,method,mode,via}=request;
            if (!PIN.apps.includes(app) || !/^\/(?!\/)/.test(path)) throw Error("Invalid app path");
            let response;
            if (request.init) {
                await install();
                if (request.select!==undefined) await sessions.select(request.select);
                response=await serve("home","/index.html","navigate");
                response.headers.set("X-Test-Actor",sessions.visitor({app:"home",caller:"home"}));
            } else if (poisoned) {
                throw Error("Reopen the test network");
            } else if (!via && app==="supervisor" && request.caller==="supervisor" && path==="/signed-in.html" && method==="GET") {
                response=new Response('<!doctype html><script src="/_node/frame.js"></script>',{
                    headers:{"Content-Type":"text/html","Content-Security-Policy":
                    "default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors "+location.origin}});
            } else if (!via && sessions && (response=await sessions.handle(request))) {
                // Local authentication and signed transaction submission.
            } else if (["/pql","/pql-schema","/graphql"].includes(path) || (!via &&
                ["/common/checkers","/common/tapos/head","/common/account-exists","/common/chainid","/common/thisservice","/common/rootdomain"].includes(path))) {
                response=await local(request);
            } else if (["GET","HEAD"].includes(method)) {
                response=await resource(request);
            } else response=new Response(null,{status:405});
            if(request.mode==="navigate" || request.init)
                response.headers.set("Permissions-Policy","publickey-credentials-get=(), publickey-credentials-create=()");
            const body=await response.arrayBuffer();
            const reply={status:response.status,headers:[...response.headers],body};
            if (request.init) Object.assign(reply,{frames,accounts:sessions.accounts});
            port.postMessage(reply,[body]);
        } catch(e) {
            events({phase:"failure",app:request.app,path:request.path,reason:e.message.slice(0,200)});
            port.postMessage({error:e.message});
        } finally {port.close();}
    }
    return {
        attach(call,saved) {
            if (!saved) return;
            invoke=call;head=saved;
            for (const pair of pending.splice(0)) dispatch(...pair);
        },
        detach(){invoke=null;},
        close(){for (const [,p] of pending.splice(0)) p.postMessage({error:"Validator closed"});},
        read(request,port) {
            if(!port) return;
            if (!invoke) {
                if (pending.length>=128) port.postMessage({error:"Too many pending requests"});
                else pending.push([request,port]);
            } else dispatch(request,port);
        }
    };
};
