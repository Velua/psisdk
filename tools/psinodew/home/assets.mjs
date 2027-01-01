// The trusted input is the catalog produced by op 44 at a verified head.
// A response, mirror, saved block or app message is never a new catalog.
// Keep this helper self-contained for both dedicated and service workers.
const {readCatalog,hydrateSites,serveSite,siteSettings,verifiedChunk}=(()=>{
    const decoder=/*DECODER*/"";
    // The longest site file, stored and decoded. PsiDE's Rust compiler is
    // 88.6 MiB decoded. The decoder's own memory (decoder.py) allows for a
    // stored file and an output of this size at once.
    const leaf=1<<20, maxAsset=128<<20;
    const settings=["_csp","_csp-paths","_spa","_routes","_immutable.txt"];
    const reserved=["server","client","cli","appstore","psibase.json","profile.json","terms-of-service.md"];
    const text=new TextDecoder("utf-8",{fatal:true}), utf8=new TextEncoder();
    const alphabet="abcdefghijklmnopqrstuvwxyz234567";
    let decoderModule;

    function readCatalog(invoke,accounts) {
        return invoke(44,utf8.encode(JSON.stringify([...new Set(accounts)])));
    }

    // Decode only verified blocks. Each instance has independent memory,
    // a bounded output and no imports, including no connection to the node.
    function decompress(bytes) {
        if (!decoder) throw Error("Package the psinodew Brotli decoder before serving assets");
        decoderModule??=new WebAssembly.Module(Uint8Array.from(atob(decoder),c=>c.charCodeAt(0)));
        const w=new WebAssembly.Instance(decoderModule,{}).exports;
        const at=w.reserve(bytes.length);
        new Uint8Array(w.memory.buffer,at,bytes.length).set(bytes);
        const n=w.decode(maxAsset);
        if (n<0 || n>maxAsset) throw Error("Invalid or excessive Brotli output");
        return new Uint8Array(w.memory.buffer,w.output(),n).slice();
    }

    // The native Files implementation bound the ordered leaves to their
    // complete UnixFS tree. Check the CIDv1 header and every digest, even
    // for previously cached bytes, before decoding or returning a response.
    async function rawId(bytes) {
        const digest=new Uint8Array(await crypto.subtle.digest("SHA-256",bytes));
        let bits=0,value=0,out="b";
        for (const b of [1,0x55,0x12,0x20,...digest]) {
            value=(value<<8)|b;
            bits+=8;
            while (bits>=5) {
                bits-=5;
                out+=alphabet[(value>>>bits)&31];
            }
        }
        return out+alphabet[(value<<(5-bits))&31];
    }

    async function verified(block,source) {
        if (source instanceof Uint8Array) {
            if (source.byteLength!==block.bytes) throw Error("Unexpected Files chunk size");
            source=new Response(source);
        }
        if (!(source instanceof Response) || source.status!==200 || source.type==="opaque" ||
            source.redirected || source.headers.has("Content-Encoding"))
            throw Error("Expected one raw Files chunk");
        const out=new Uint8Array(block.bytes);
        let pos=0;
        if (source.body) {
            const reader=source.body.getReader();
            for (;;) {
                const {done,value}=await reader.read();
                if (done) break;
                if (value.length>out.length-pos) {
                    await reader.cancel();
                    throw Error("Oversize Files chunk");
                }
                out.set(value,pos);
                pos+=value.length;
            }
        }
        if (pos!==block.bytes || await rawId(out)!==block.cid)
            throw Error("Files chunk failed CID verification "+block.cid);
        return out;
    }

    const open=options=>options.cache??caches.open(options.cacheName??"psinodew-cid-v1");
    const request=cid=>fetch("/sync/cid/"+cid,{redirect:"error",credentials:"omit",cache:"no-store"});
    async function chunk(cache,block,fetchChunk) {
        if (!Number.isSafeInteger(block.bytes) || block.bytes<0 || block.bytes>leaf ||
            !/^b[a-z2-7]{58}$/.test(block.cid)) throw Error("Invalid Files leaf");
        const key=new URL("/_node/cid/"+block.cid,location.origin).href;
        const cached=await cache.match(key);
        if (cached) {
            try { return await verified(block,cached); }
            catch (err) {
                await cache.delete(key);
                if (!fetchChunk) throw err;
            }
        }
        if (!fetchChunk) throw Error("Missing verified site bytes "+block.cid);
        const bytes=await verified(block,await fetchChunk(block.cid));
        await cache.put(key,new Response(bytes,{headers:{"Content-Type":"application/octet-stream"}}));
        return bytes;
    }

    // `fetchChunk`: for a leaf no hydration stored (a file of a signed folder
    // that is no site's). What it gives is held to the CID as any leaf is,
    // and only then kept. Without it only a stored leaf is read.
    async function verifiedChunk(block,fetchChunk=null,options={}) {
        return chunk(await open(options),block,fetchChunk);
    }

    async function hydrateSites(catalog,accounts,options={}) {
        if (typeof catalog==="function") catalog=readCatalog(catalog,accounts);
        const unique=new Map();
        for (const account of accounts) {
            if (!Object.hasOwn(catalog.sites,account)) throw Error("Site unavailable for @"+account);
            for (const file of catalog.sites[account].files) {
                for (const block of file.chunks) unique.set(block.cid,block);
            }
        }
        const cache=await open(options), jobs=unique.values();
        let done=0;
        // Limit concurrent raw transfers and avoid decoding unrelated files
        // merely to make a site available offline.
        await Promise.all(Array.from({length:Math.min(6,unique.size)},async()=>{
            for (const block of jobs) {
                await chunk(cache,block,options.fetchChunk??request);
                options.progress?.({done:++done,total:unique.size,cid:block.cid});
            }
        }));
        return catalog;
    }

    async function data(file,options) {
        if (!Number.isSafeInteger(file.bytes) || file.bytes<0 || file.bytes>maxAsset)
            throw Error("File exceeds the browser asset limit");
        const cache=await open(options), raw=new Uint8Array(file.bytes);
        let pos=0;
        for (const block of file.chunks) {
            const bytes=await chunk(cache,block,options.fetchChunk);
            raw.set(bytes,pos);
            pos+=bytes.length;
        }
        if (pos!==file.bytes) throw Error("Incomplete site file");
        if (file.encoding==="br") return decompress(raw);
        if (file.encoding!=="") throw Error("Unsupported site encoding");
        return raw;
    }

    function filesOf(catalog,account) {
        if (!Object.hasOwn(catalog.sites,account)) return;
        const site=catalog.sites[account], files=new Map(site.files.map(f=>[f.path,f]));
        return {site,files,base:files.has("/psibase.json")?"/site":""};
    }

    async function siteSettings(catalog,account,options={}) {
        const info=filesOf(catalog,account);
        if (!info) throw Error("Unknown site @"+account);
        const result={};
        await Promise.all(settings.map(async name=>{
            const file=info.files.get(info.base+"/"+name);
            if (file) result[name]=text.decode(await data(file,options));
        }));
        return result;
    }

    function segments(path) {
        if (typeof path!=="string" || !path.startsWith("/") || path.startsWith("//")) return null;
        const names=path.split(/[?#]/,1)[0].slice(1).split("/");
        if (names.at(-1)==="") names.pop();
        if (names.length>16) return null;
        try {
            const decoded=names.map(decodeURIComponent);
            if (decoded.some(n=>!n || n==="." || n===".." || utf8.encode(n).length>255 ||
                /[\\/\x00-\x1f\x7f]/.test(n))) return null;
            return decoded;
        } catch { return null; }
    }

    async function covers(file,path,options) {
        if (!file || file.bytes>4096) return false;
        const raw=await data(file,options);
        let prefixes;
        try { prefixes=text.decode(raw).split("\n").map(s=>s.replace(/\r$/,"")).filter(Boolean); }
        catch { return false; }
        if (prefixes.length>32 || prefixes.some(p=>!p.startsWith("/") ||
            p.split("/").slice(1).some((n,i,a)=>utf8.encode(n).length>255 ||
            /[\x00-\x1f\x7f]/.test(n) || i>=16 || (i<a.length-1&&(!n||n==="."||n===".."))))) return false;
        return prefixes.some(p=>path.startsWith(p));
    }

    function missing(status=404) {
        return new Response(null,{status,headers:{"Cache-Control":"no-store"}});
    }

    async function serveSite(catalog,account,pathname,options={}) {
        const names=segments(pathname);
        if (!names) return missing(400);
        if (names[0]==="common") account="common-api";
        const info=filesOf(catalog,account);
        if (!info) return missing();
        const {site,files,base}=info;
        const fromTop=base && reserved.includes(names[0]);
        const prefix=fromTop?"":base;
        const path="/"+names.join("/");
        if (!fromTop && names.length===1 && settings.includes(names[0])) return missing();
        let file=files.get(prefix+path);
        if (!file) file=files.get(prefix+(names.length?path:"")+"/index.html");
        if (!file && options.spa!==false && !fromTop && files.has(base+"/_spa") &&
            (!names.at(-1)?.includes(".") || await covers(files.get(base+"/_routes"),path,options)))
            file=files.get(base+"/index.html");
        if (!file) return missing();
        const bytes=await data(file,options);
        return new Response(bytes,{headers:{
            "Content-Type":file.type,
            "Cache-Control":"no-store",
            "X-Content-Type-Options":"nosniff",
            "X-Psinodew-Account":account,
            "X-Psinodew-Path":file.path.slice(prefix.length).split("/").map(encodeURIComponent).join("/"),
            "X-Psinodew-Site":site.cid,
            "X-Psinodew-CID":file.cid,
        }});
    }
    return {readCatalog,hydrateSites,serveSite,siteSettings,verifiedChunk};
})();

export { readCatalog, hydrateSites, serveSite, siteSettings, verifiedChunk };
