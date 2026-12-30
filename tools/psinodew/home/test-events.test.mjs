// Run with PSIBASE_SOURCE=<checkout> [NODE_MODULES=<dir>] node --test test-events.test.mjs
// Compile the in-process adapter against the same Supervisor socket and
// PSIO codecs as the browser. No server, browser, secret or test build needed.
import assert from "node:assert/strict";
import {test} from "node:test";
import {readFileSync} from "node:fs";
import {dirname,join,resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {createRequire} from "node:module";
import {setTimeout as delay} from "node:timers/promises";

const here=dirname(fileURLToPath(import.meta.url));
const modules=process.env.NODE_MODULES;
const pin=process.env.PSIBASE_SOURCE;
if(!pin)throw Error("Set PSIBASE_SOURCE to the pinned Psibase checkout");
const esbuild=createRequire(import.meta.url)(modules?resolve(modules,"esbuild"):"esbuild");
const bundle=await esbuild.build({
    write:false,platform:"node",bundle:true,format:"esm",
    stdin:{resolveDir:here,contents:`
        export {LocalEvents,committed} from "./test-events";
        export {readSession} from "./test-session";
        export {accountNumber} from "psibase-codec";
        export {createEventSocket} from "psibase-host/events";
        export {socketCodec,UiEventBody,BlockEvent,BLOCK_EVENT_BIT,eventOf} from "psibase-host/codec";
    `},
    alias:{
        "psibase-codec":resolve(pin,"packages/shared-ui/lib/account-codec.ts"),
        "psibase-host":resolve(pin,"packages/user/Supervisor/ui/src/host")
    },
    plugins:[{name:"local-transport-test",setup(build){
        // Isolate the transport from the unrelated plugin VM dependencies.
        build.onResolve({filter:/^psibase-host\/deps$/},()=>({path:"deps",namespace:"unused"}));
        build.onLoad({filter:/.*/,namespace:"unused"},()=>({contents:"export function makeDeps(){throw Error()}"}));
        build.onLoad({filter:/\/host\/codec\.ts$/},({path})=>({loader:"ts",
            contents:readFileSync(path,"utf8")+"\nexport {EventSocketRequest,EventSocketMessage,UiEventBody,BlockEvent};"}));
    }}]
});
const sdk=await import("data:text/javascript;base64,"+Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
const {LocalEvents,committed,readSession,accountNumber,createEventSocket,socketCodec,
    UiEventBody,BlockEvent,BLOCK_EVENT_BIT,eventOf}=sdk;
const event=(app,bits,data,kind=1n)=>Buffer.from(UiEventBody.encodeChecked({
    service:accountNumber(app),type:(kind<<56n)|bits,data:Uint8Array.from(data)
})).toString("hex");
const blank=new Uint8Array(32);
const headTime=1800000000;
const block=height=>event("transact",BLOCK_EVENT_BIT,BlockEvent.encodeChecked({
    blockNum:height,time:BigInt(headTime)*1000000n,producer:accountNumber("prod"),
    commitNum:height-1,blockId:blank,previous:blank
}));
const user="alicebob",token="local";
const session={user,token,accounts:[user,"carolbob"],hostApps:["home","market","album"],providers:["home","market","album","index"]};
test("a plugin provider never gains a frame session",async t=>{
    t.mock.method(globalThis,"fetch",async()=>Response.json(session));
    assert.deepEqual((await readSession("home")).session.accounts,session.accounts);
    assert.deepEqual((await readSession("album")).session,{user,accounts:[user]});
    assert.deepEqual((await readSession("index")).session,{user:null,accounts:[]});
    assert.deepEqual((await readSession("unlisted")).session,{user:null,accounts:[]});
});

test("stock Supervisor consumes local pushes for independent services without polling",async t=>{
    let height=10,events=[],blockId,expired=false;
    const calls=[],seen=[],heads=[],answers=[],ended=[],listeners=[],timers=[];
    let refused=0;
    const announce=()=>committed({height,blockId});
    const commit=(n,...bodies)=>{
        height=n;
        blockId=n.toString(16).padStart(64,"0");
        events=[...bodies,block(n)];
        announce();
    };
    t.mock.method(globalThis,"fetch",async(url,opts)=>{
        calls.push(url);
        assert.equal(opts.credentials,"omit");
        if(url==="/sandbox/session")return Response.json({...session,height});
        assert.equal(opts.headers.Authorization,"Bearer "+token);
        if(url==="/sandbox/events"){
            assert.equal(opts.body,undefined);
            if(expired)return new Response(null,{status:403});
            return Response.json({height,blockId,headTime,events});
        }
        assert.ok(url==="album/graphql"||url==="market/pql");
        assert.equal(opts.method,"POST");
        return new Response(Uint8Array.of(height),{headers:{"Psibase-Block":String(height)}});
    });
    const socket=createEventSocket({
        codec:socketCodec,accountNumber,token:()=>token,
        connect:()=>new LocalEvents({sibling:(app,path)=>app+path}),
        now:Date.now,setTimeout:(_,ms)=>timers.push(ms)
    },{
        state(){},
        head:(height,time)=>heads.push([height,time]),
        events:(sub,height,time,bodies)=>seen.push([sub,height,time,bodies.map(bytes=>eventOf(bytes).data[0])]),
        answer:(sub,height,status,bytes)=>answers.push([sub,height,status,bytes[0]]),
        ended:sub=>ended.push(sub),refused:()=>{refused++;return true;}
    });
    t.after(()=>socket.stop());
    socket.register({service:"index",bits:4n,kinds:1,event:(n,data)=>listeners.push([n,eventOf(data).data[0]])});
    socket.subscribe(1,"market",Uint8Array.of(7),{target:"/pql",contentType:"application/octet-stream"});
    socket.subscribe(2,"album","{ data }");
    await t.waitFor(()=>assert.equal(answers.length,2));
    assert.deepEqual(answers,[[1,10,200,10],[2,10,200,10]]);
    assert.deepEqual(calls,["/sandbox/session","market/pql","album/graphql"]);
    commit(11,event("album",2n,[3]),event("market",8n,[1]),event("market",2n,[2]),
        event("index",1n,[4]),event("index",4n,[5],2n),event("index",4n,[6]));
    announce();
    await t.waitFor(()=>assert.equal(heads.length,1));
    assert.deepEqual(seen,[[2,11,headTime,[3]],[1,11,headTime,[1,2]]]);
    assert.deepEqual(heads,[[11,headTime]]);
    assert.deepEqual(listeners,[[11,6]]);
    // No requests in the absence of a commit, nor after a duplicate receipt.
    await delay(40);
    assert.deepEqual(calls.slice(3),["/sandbox/events"]);
    assert.deepEqual(timers,[]);
    socket.unsubscribe(1);
    socket.subscribe(3,"album","{ other }");
    await t.waitFor(()=>assert.equal(answers.length,3));
    assert.deepEqual(ended,[2]);
    commit(12,event("market",4n,[1]),event("album",1n,[9]));
    await t.waitFor(()=>assert.equal(heads.length,2));
    assert.deepEqual(seen.slice(2),[[3,12,headTime,[9]]]);
    // If an intermediate local block was missed, obtain a single fresh
    // snapshot without applying that block's changes to the snapshot again.
    commit(14,event("album",1n,[42]));
    await t.waitFor(()=>assert.equal(heads.length,3));
    assert.deepEqual(answers.slice(2),[[3,11,200,11],[3,14,200,14]]);
    assert.equal(seen.length,3);
    assert.deepEqual(calls.slice(4),["album/graphql","/sandbox/events","/sandbox/events","album/graphql"]);
    expired=true;
    commit(15,event("album",1n,[7]));
    await t.waitFor(()=>assert.equal(refused,1));
    assert.equal(seen.length,3);
    assert.equal(heads.length,3);
    assert.deepEqual(timers,[]);
});
