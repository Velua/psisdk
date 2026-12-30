import {test} from "node:test";
import assert from "node:assert/strict";
import {createServer, request} from "node:http";
import {once} from "node:events";
import {localNetwork, localOrigin} from "./local-network.mjs";

test("only an explicit loopback origin is admissible",()=>{
    for (const url of ["http://localhost:8773/","http://127.0.0.1:8773/extra","http://u@127.0.0.1:8773/",
        "http://127.0.0.1:8773/?params","https://example.invalid/","http://127.0.0.1/"]) {
        assert.throws(()=>localOrigin(url));
    }
    assert.equal(localOrigin("http://127.0.0.1:8773/").port,"8773");
});

test("offline browser cannot reach a live server and can reconnect through the original URL",async t=>{
    const served=[];
    const server=createServer((req,res)=>{
        served.push({path:req.url,auth:req.headers.authorization,cookie:req.headers.cookie});
        res.setHeader("Set-Cookie","should-be-dropped");
        res.end("ok");
    });
    server.listen(0,"127.0.0.1");
    await once(server,"listening");
    t.after(()=>{server.close();server.closeAllConnections();});
    const origin="http://127.0.0.1:"+server.address().port+"/";
    const guard=await localNetwork(origin);
    t.after(()=>guard.close());
    const send=(url,method="GET")=>new Promise((resolve,reject)=>{
        const req=request(guard.address,{path:url,method,headers:{host:new URL(url).host,
            authorization:"unused",cookie:"unused"}},res=>{
            res.resume();
            res.on("end",()=>resolve([res.statusCode,res.headers["set-cookie"]]));
        });
        req.on("error",reject);
        req.end();
    });
    assert.deepEqual(await send(origin+"sync/headers/1/2"),[200,undefined]);
    assert.deepEqual(await send("http://invalid.example/blocked"),[403,undefined]);
    assert.deepEqual(await send(origin,"POST"),[403,undefined]);
    guard.begin("offline",false);
    await assert.rejects(send(origin+"sync/delta/2/1"));
    assert.equal(await (await fetch(origin+"sync/independent")).text(),"ok");
    guard.begin("reconnected",true);
    assert.deepEqual(await send(origin+"sync/delta/3/1"),[200,undefined]);
    assert.deepEqual(guard.phases.map(p=>[p.sync,p.blockedOffline,p.blockedOther]),[[1,0,2],[0,1,0],[1,0,0]]);
    assert.deepEqual(guard.phases.map(p=>[p.syncBytes,p.headersBytes,p.deltaBytes]),[[2,2,0],[0,0,0],[2,0,2]]);
    assert.deepEqual(served,["/sync/headers/1/2","/sync/independent","/sync/delta/3/1"].map(path=>({path,auth:undefined,cookie:undefined})));
});
