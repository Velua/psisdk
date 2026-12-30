// Runs inside the validator worker. Only the committed database can answer
// a read. The first local revision selects one immutable set of site CIDs.
self.homeRequests=function homeRequests() {
    let invoke,head,tree,loading;
    const pending=[],text=new TextEncoder();
    const pages=new Map(), chunks=new Map();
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
    async function commit(op,bytes) {
        if(poisoned) throw Error("Reopen to recover the last saved test block");
        const next=run(op,bytes);
        // A replay must also reproduce subjective billing. The proposed
        // transaction alone does not commit the block's subjective inputs.
        const stored=op===46?bytes:Uint8Array.from(next.journalHex.match(/../g),v=>parseInt(v,16));
        const row={number:next.height,id:next.blockId,bytes:stored};
        try {
            await transact("readwrite",blocks=>blocks.add(row));
        } catch(e) {
            poisoned=true;
            throw Error("Block was not saved. Reopen the test network. "+e.message);
        }
        revision=row;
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
        write=tx.catch(()=>{});
        return tx;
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
            revision=head.row;
            sessions=await createSessions({chainId:PIN.chainId,root,hostApps:["home","tokens"],bootstrap,submit});
            tree=catalog;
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
        if (!tree.sites[app]) return new Response(null,{status:404});
        const meta=await settings(app);
        let route=path;
        const doc=mode==="navigate";
        if (doc && (path==="/" || (meta._spa!==undefined && !tree.sites[app].files.some(f=>f.path===path))))
            route="/index.html";
        const res=await serveSite(tree,app,route);
        if (!res.ok) return res;
        const headers=new Headers(res.headers);
        headers.set("X-Content-Type-Options","nosniff");
        headers.set("X-Psinodew-Site",tree.sites[app].cid);
        if (doc || (headers.get("content-type")??"").startsWith("text/html")) {
            const policy=JSON.parse(meta["_csp-paths"]||"{}")[route]||meta._csp;
            if(!policy) throw Error("Missing app policy for "+app);
            headers.set("Content-Security-Policy",policy.replaceAll("{{root}}",root).trim());
        }
        return new Response(res.body,{headers});
    }
    // A query may read a file referenced by a signed folder. Only rehydrate
    // known deployed chunks. The guest cannot ask the network for new data.
    async function query(input) {
        const asked=new Set();
        for(;;) {
            try {return invoke(43,input);}
            catch(e) {
                const cid=/^Missing verified chunk (bafkrei[a-z2-7]{52})$/.exec(e.message)?.[1];
                if (!chunks.has(cid) || asked.has(cid) || asked.size>=128) throw e;
                asked.add(cid);
                const data=await verifiedChunk(chunks.get(cid));
                const stored=invoke(49,data);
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
            const spec=text.encode(JSON.stringify({account:app,target:path+(path==="/common/account-exists"?request.search:""),method,contentType,user:sessions?.visitor(request)??null}));
            const frame=new Uint8Array(4+spec.length+body.byteLength);
            new DataView(frame.buffer).setUint32(0,spec.length,true);
            frame.set(spec,4);
            frame.set(new Uint8Array(body),4+spec.length);
            const output=await query(frame);
            const bytes=new DataView(output.buffer).getUint32(0,true);
            details=JSON.parse(decode.decode(output.subarray(4,4+bytes)));
            if(details.height!==revision.number || details.id!==revision.id) throw Error("Query at unexpected revision");
            data=output.subarray(4+bytes);
            events({phase:"query",app,path,bytes:data.length,requestBytes:body.byteLength,
                height:details.height,id:details.id,status:details.status});
        }
        return new Response(data,{status:details.status,headers:{
            "Content-Type":details.contentType,"Psibase-Block":String(details.height),
            "Psibase-Block-Id":details.id,"X-Psinodew":"local","Cache-Control":"no-store"
        }});
    }
    async function dispatch(request,port) {
        try {
            const proxy=/^\/proxy\/([a-z0-9-]+)(\/(?:graphql|pql|pql-schema|network_logo|client\/client-plugin\.wasm))$/.exec(request.path);
            if(proxy) request={...request,app:proxy[1],path:proxy[2]};
            const {app,path,method,mode}=request;
            if (!PIN.apps.includes(app) || !/^\/(?!\/)/.test(path)) throw Error("Invalid app path");
            let response;
            const listing=/^\/proxy\/appstore\/listing\/([a-z0-9-]+)\/icon$/.exec(path);
            if (request.init) {
                await install();
                if (request.select!==undefined) await sessions.select(request.select);
                response=await serve("home","/index.html","navigate");
                response.headers.set("X-Test-Actor",sessions.visitor({app:"home",caller:"home"}));
            } else if (listing && app==="home" && method==="GET") {
                const file=tree.sites[listing[1]]?.files.find(f=>/^\/(?:listing\/)?appstore\/img\/icon\.(svg|png|webp)$/.test(f.path));
                response=file?await serveSite(tree,listing[1],file.path):new Response(null,{status:404});
                response.headers.set("Content-Security-Policy","default-src 'none'; sandbox");
            } else if (poisoned) {
                throw Error("Reopen the test network");
            } else if (app==="supervisor" && request.caller==="supervisor" && path==="/signed-in.html" && method==="GET") {
                response=new Response('<!doctype html><script src="/_node/frame.js"></script>',{
                    headers:{"Content-Type":"text/html","Content-Security-Policy":
                    "default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors "+location.origin}});
            } else if (sessions && (response=await sessions.handle(request))) {
                // Local authentication and signed transaction submission.
            } else if (["/common/checkers","/common/tapos/head","/common/account-exists","/pql","/pql-schema","/graphql","/common/chainid","/common/thisservice","/common/rootdomain"].includes(path)) {
                response=await local(request);
            } else if (path.startsWith("/proxy/")) {
                // Home probes both forms of a route when re-opening an app.
                // Return the status only. No app document can run as Home.
                const probe=/^\/proxy\/([a-z0-9-]+)(\/[^?#]*)$/.exec(path);
                if (!probe || app!=="home" || request.caller!=="home" || !["GET","HEAD"].includes(method)
                    || !tree.sites[probe[1]]) throw Error("Unavailable proxy path");
                const file=await serveSite(tree,probe[1],probe[2]);
                response=new Response(null,{status:file.status,headers:{"Cache-Control":"no-store"}});
            } else if (["GET","HEAD"].includes(method)) {
                response=await serve(app,path,mode);
            } else response=new Response(null,{status:405});
            const body=await response.arrayBuffer();
            port.postMessage({status:response.status,headers:[...response.headers],body},[body]);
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
            if (!invoke && (!tree || request.method==="POST" || request.path.startsWith("/pql") || request.path.startsWith("/common/"))) {
                if (pending.length>=128) port.postMessage({error:"Too many pending requests"});
                else pending.push([request,port]);
            } else dispatch(request,port);
        }
    };
};
