// Adapter for a private, isolated copy of a network. The host implementation,
// channel checks, permissions, client plugin VM and consent logic come from the
// same Psibase source revision as psinodew. Only the test identity, switching
// and posting to the disposable ledger live here.
import {CLIENT_HOST_PROTOCOL, CLIENT_HOST_READY, buildClientPluginMessage, isClientPluginRequest} from "@psibase/common-lib/messaging";
import {createClientPluginHost} from "psibase-host/frame";
import {askChainId} from "psibase-host/chain-id";
import {ofThisNetwork,serviceFromOrigin,underDock} from "psibase-host/origin";
import {isDockBackgroundRequest} from "psibase-host/background-dock";
import {session,readSession,submitChecked} from "./test-session";
import {committed} from "./test-events";
async function post(path:"switch"|"seal",value:unknown,token:string) {
    const res=await fetch("/sandbox/"+path,{method:"POST",credentials:"omit",cache:"no-store",redirect:"error",
        headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},body:JSON.stringify(value)});
    if (!res.ok) throw Error((await res.text()).slice(0,256));
    return res.json();
}
const root=location.host.split(".").slice(1).join(".");
const home=location.protocol+"//home."+root;
async function frame() {
    if(window===window.top) throw Error("Open Home to use the test chain");
    const u=new URL(location.href);
    u.searchParams.set("host","frame");
    history.replaceState(null,"",u.href);
    let active=await session();
    let switching=false;
    const {hostApps,providers}=active;
    const allowed=new Set(hostApps);
    const plugins=new Set(providers);
    const host=createClientPluginHost({
        // No test actor has a published Vault key. Publication is unavailable.
        async keyRows(_user:string,_token:any,remove?:string) {
            if(remove)throw Error("No test key to remove");
            return [];
        },
        async identity(origin:string,expected:string) {
            const app=serviceFromOrigin(origin);
            if(!app||!allowed.has(app)) return {};
            const state=await session();
            if(state.user!==expected)return {};
            return {user:state.user,token:state.token};
        },
        // The pinned frame has already bound the namespace to this channel
        // using sealWhose. No key or grant from a live Vault is available.
        async seal(op,account,app,name,data) {
            if(switching||account!==active.user||!allowed.has(app))
                return {ok:false,code:"refused"};
            const lease=active;
            const result=await post("seal",{op,account,app,name,data},lease.token);
            return lease===active&&!switching?result:{ok:false,code:"refused"};
        },
        async submit(origin,user,transaction,told,checked) {
            const app=serviceFromOrigin(origin);
            if(!app||!allowed.has(app)||switching||
                (transaction.view!==undefined&&(app!=="home"||
                    (!allowed.has(transaction.view)&&!plugins.has(transaction.view)))))
                throw Error("This page is no longer active on the test network.");
            // Use the session this host entered. A pending call must never
            // fetch a replacement actor's token while awaiting its receipt.
            const receipt=await submitChecked(active,user,transaction,told,checked);
            committed(receipt);
            return {block:receipt.height,floor:receipt.height,answers:receipt.answers};
        }
    },askChainId());
    // A service can supply a plugin without having a trusted page. Only
    // Home can open such a view, on its *own* dock/<service> channel.
    // Ordinary pages, carried or direct, must have a verified document.
    // The stock host still checks origin, view and consent independently.
    const channels=new Map<string,string>();

    window.addEventListener("message",event=>{
        const app=serviceFromOrigin(event.origin);
        if(event.source!==window.parent || !(window.parent===window.top||underDock()) ||
           !ofThisNetwork(event.origin) || !app || !allowed.has(app)) return;
        if(!isClientPluginRequest(event.data)) {
            // Only Home can answer or change the pinned host's per-app
            // background permission. The host checks the exact page again.
            if(app==="home"&&window.parent===window.top&&isDockBackgroundRequest(event.data))
                host.handle(event);
            return;
        }
        const req=event.data;
        const key=event.origin+" "+req.channel;
        if(req.action==="open") {
            if(channels.has(key)||"terminal" in req)return;
            const view=req.view??app;
            if(req.view!==undefined&&app!=="home")return;
            const ownPlugin=app==="home"&&req.channel==="dock/"+view;
            if(!allowed.has(view)&&!(ownPlugin&&plugins.has(view)))return;
            channels.set(key,view);
        }
        const view=channels.get(key);
        if(!view)return;
        if(req.action==="close")channels.delete(key);
        // The dock carries requests from individual apps. Don't pass on
        // the entire account picker to the app when it asks for its user.
        if(app==="home"&&view!=="home"&&(req.action==="session"||req.action==="accounts")) {
            void readSession(view).then(({session})=>{
                if(channels.get(key)===view)window.parent.postMessage(
                    buildClientPluginMessage(req.channel,req.action==="session"
                        ? {kind:"session",id:req.id,...session}
                        : {kind:"accounts",id:req.id,accounts:session.accounts}),event.origin);
            });
            return;
        }
        // Let Supervisor own plugin calls (including approval, continue
        // and decline). No app gets a direct path to the signing adapter.
        host.handle(event);
    });
    const changed=new BroadcastChannel("psinodew.test.changed");
    let tick=0;
    changed.onmessage=async()=>{
        const revision=++tick;
        switching=true;
        const next=await session();
        if(tick!==revision)return;
        active=next;
        await Promise.all(host.serves().map(app=>host.reread(app)));
        if(tick===revision)switching=false;
    };
    window.parent.postMessage({type:CLIENT_HOST_READY, protocol:CLIENT_HOST_PROTOCOL,answers:["session","network-name","accounts","switch-intent","live","seal"]},"*");
}
async function choose() {
    if(window!==window.top) throw Error("Test accounts can only be selected in a window.");
    const q=new URLSearchParams(location.search);
    if(q.get("app")!=="home") throw Error("Open Home to switch accounts.");
    const req=q.get("account") || q.get("switch");
    const popup=q.get("popup")==="1" && window.opener;
    const {accounts,user,token}=await session();
    const target=new URL(q.get("path")||"/",home);
    const close=(outcome:string)=>{
        if(popup) {
            popup.postMessage({v:1,n:q.get("n"),type:"psibase/switch-outcome",outcome},home);
            window.close();
        } else location.replace(target.origin===home ? target.href : home+"/");
    };
    const main=document.querySelector("main")!;
    const add=(label:string,run:()=>unknown)=>{
        const button=document.createElement("button");
        button.textContent=label;
        button.onclick=async()=>{button.disabled=true;try{await run();}finally{button.disabled=false;}};
        main.append(button);
    };
    for (const name of accounts) if(name!==user && (!req||req===name)) {
        add("Switch to @"+name,async()=>{
            await post("switch",{from:user,to:name},token);
            const changed=new BroadcastChannel("psinodew.test.changed"); changed.postMessage(true); changed.close();
            close("switched");
        });
    }
    add("Cancel",()=>close("stayed"));
}
if(location.hostname.split(".")[0]!=="supervisor") throw Error("Unexpected host");
if(location.pathname==="/host.html") void frame();
else if(["/switch.html","/sign-in.html"].includes(location.pathname)) void choose();
