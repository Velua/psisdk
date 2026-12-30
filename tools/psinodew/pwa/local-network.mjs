// A single-origin network guard for the installed browser, including service workers.
// The verifier and node stay connected. An offline phase cuts only the test browser.
import {createServer, request} from "node:http";
import {once} from "node:events";
import {createHash} from "node:crypto";
import assert from "node:assert/strict";

export function localOrigin(url) {
    const target=new URL(url);
    assert.equal(target.protocol,"http:");
    assert.equal(target.hostname,"127.0.0.1");
    assert(target.port && url===target.origin+"/","Use an explicit http://127.0.0.1:PORT/ test origin");
    return target;
}

export async function localNetwork(origin) {
    const target=localOrigin(origin);
    const phases=[];
    const delivered=new Map();
    let current;
    function begin(name,online) {
        current={name,online,forwarded:0,sync:0,receivedBytes:0,syncBytes:0,
            statusBytes:0,proofBytes:0,streamBytes:0,headersBytes:0,deltaBytes:0,blocksBytes:0,blockedOffline:0,blockedOther:0};
        phases.push(current);
    }
    begin("install",true);
    const server=createServer((req,res)=>{
        const phase=current;
        let url;
        try {url=new URL(req.url);} catch {}
        if (url?.origin!==target.origin || req.headers.host!==target.host || req.method!=="GET" ||
            url.username || url.password || url.pathname.startsWith("//")) {
            phase.blockedOther++;
            res.writeHead(403).end();
            return;
        }
        if (!phase.online) {
            phase.blockedOffline++;
            req.socket.destroy();
            return;
        }
        // Keep the destination fixed. Never forward credentials, redirects, proxy
        // headers or client cookies. Supply the identity representation to Chrome.
        phase.forwarded++;
        const sync=url.pathname.startsWith("/sync/");
        const kind=/^\/sync\/(status|proof|stream|headers|delta|blocks)(?:\/|$)/.exec(url.pathname)?.[1];
        if (sync) phase.sync++;
        const headers={"accept-encoding":"identity"};
        for (const name of ["accept","sec-fetch-site","sec-fetch-mode","sec-fetch-dest","service-worker"]) {
            if (req.headers[name]) headers[name]=req.headers[name];
        }
        const upstream=request({
            host:"127.0.0.1", port:target.port, method:"GET", path:url.pathname+url.search, headers,
        },response=>{
            if (response.statusCode>=300 && response.statusCode<400) {
                response.resume();
                res.writeHead(502).end();
                return;
            }
            const headers={...response.headers};
            for (const name of ["set-cookie","connection","keep-alive","transfer-encoding","upgrade"]) delete headers[name];
            res.writeHead(response.statusCode,headers);
            const hash=response.statusCode===200 && ["/","/sw.js"].includes(url.pathname) ? createHash("sha256") : null;
            response.on("data",data=>{
                phase.receivedBytes+=data.length;
                if (sync) phase.syncBytes+=data.length;
                if (kind) phase[kind+"Bytes"]+=data.length;
                hash?.update(data);
            });
            if (hash) response.on("end",()=>delivered.set(url.pathname,hash.digest("hex")));
            response.on("error",()=>res.destroy());
            response.pipe(res);
        });
        upstream.on("error",()=>res.destroy());
        res.on("close",()=>upstream.destroy());
        upstream.end();
    });
    for (const name of ["connect","upgrade"]) server.on(name,(_req,socket)=>{
        current.blockedOther++;
        socket.destroy();
    });
    server.listen(0,"127.0.0.1");
    await once(server,"listening");
    const address="http://127.0.0.1:"+server.address().port;
    return {
        address,phases,begin,delivered,
        args:["--proxy-server="+address,"--proxy-bypass-list=<-loopback>",
            "--host-resolver-rules=MAP * ~NOTFOUND,EXCLUDE 127.0.0.1","--disable-quic"],
        async close() {
            const done=once(server,"close");
            server.close();
            server.closeAllConnections();
            await done;
        },
    };
}
