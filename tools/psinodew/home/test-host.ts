// Adapter for a private, isolated copy of a network. The host implementation,
// channel checks, permissions, client plugin VM and consent logic come from the
// same Psibase source revision as psinodew. Only the test identity, switching
// and posting to the disposable ledger live here.
import {CLIENT_HOST_PROTOCOL, CLIENT_HOST_READY, isClientPluginRequest} from "@psibase/common-lib/messaging";
import {createClientPluginHost} from "psibase-host/frame";
import {askChainId} from "psibase-host/chain-id";
import {ofThisNetwork,serviceFromOrigin,underDock} from "psibase-host/origin";
import {session} from "./test-session";
import {committed} from "./test-events";
async function post(path:string, value:unknown) {
    const {token}=await session(); const res=await fetch("/sandbox/"+path,{method:"POST",credentials:"omit",cache:"no-store",
        headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},body:JSON.stringify(value)});
    if (!res.ok) throw Error((await res.text()).slice(0,256));
    return res.json();
}
const root=location.host.split(".").slice(1).join(".");
const home=location.protocol+"//home."+root;
function frame() {
    if(window===window.top) throw Error("Open Home to use the test chain");
    const u=new URL(location.href);
    u.searchParams.set("host","frame");
    history.replaceState(null,"",u.href);
    const host=createClientPluginHost({
        // No test actor has a published Vault key. Publication is unavailable.
        async keyRows(_user:string,_token:any,remove?:string) {
            if(remove)throw Error("No test key to remove");
            return [];
        },
        async identity(origin:string) {
            const app=serviceFromOrigin(origin);
            if(app!=="home"&&app!=="tokens") return {};
            const {user,token}=await session();
            return {user,token};
        },
        async submit(origin:string,user:string,transaction:any,told:string|undefined,checked:any) {
            const app=serviceFromOrigin(origin);
            if(!(app==="tokens" || (app==="home" && transaction.view==="tokens")) || told!=null ||
               checked?.branch!=="own" || checked?.evidence.length || transaction.opener!=="tokens" ||
               checked?.actions.length!==1 || transaction.background)
                throw Error("Only a confirmed Tokens transfer is available on this test chain.");
            const a=checked.actions[0];
            const receipt=await post("submit",{user,sender:String(a.sender),service:String(a.service),
                method:String(a.method),data:Array.from(a.data)});
            committed(receipt.height);
            return {block:receipt.height,floor:receipt.height,answers:[new Uint8Array()]};
        }
    },askChainId());
    window.addEventListener("message",event=>{
        if(event.source!==window.parent || !(window.parent===window.top||underDock()) ||
           !ofThisNetwork(event.origin) || !["home","tokens"].includes(serviceFromOrigin(event.origin)||"") ||
           !isClientPluginRequest(event.data)) return;
        host.handle(event);
    });
    const changed=new BroadcastChannel("psinodew.test.changed");
    changed.onmessage=async()=>{for(const app of ["home","tokens"]) await host.reread(app);};
    window.parent.postMessage({type:CLIENT_HOST_READY, protocol:CLIENT_HOST_PROTOCOL,answers:["session","network-name","accounts","switch-intent","live"]},"*");
}
async function choose() {
    if(window!==window.top) throw Error("Test accounts can only be selected in a window.");
    const q=new URLSearchParams(location.search);
    if(q.get("app")!=="home") throw Error("Open Home to switch accounts.");
    const req=q.get("account") || q.get("switch");
    const popup=q.get("popup")==="1" && window.opener;
    const {accounts,user}=await session();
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
            await post("switch",{from:user,to:name});
            const changed=new BroadcastChannel("psinodew.test.changed"); changed.postMessage(true); changed.close();
            close("switched");
        });
    }
    add("Cancel",()=>close("stayed"));
}
if(location.hostname.split(".")[0]!=="supervisor") throw Error("Unexpected host");
if(location.pathname==="/host.html") frame();
else if(["/switch.html","/sign-in.html"].includes(location.pathname)) void choose();
