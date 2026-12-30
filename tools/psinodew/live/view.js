const network=/*NETWORK*/null;
if (network) {
    const panel=element("live-panel"), selector=element("live-mode"), toggle=element("live-toggle");
    const navigate=element("switch-view");
    document.title="psinodew · Psinet";
    label("live-chain",network.chainId);
    label("live-policy",network.policy);
    const rules={
        delta:"Apply authenticated changes without executing transactions. Each finalized header proves the previous block’s delta.",
        full:"Execute every signed block, including transaction claim proofs, and check its state transition.",
        transition:"Verify signed headers and execute the same state transitions. Trust producers to check transaction claim proofs."
    };
    const preference="psinodew.mode."+network.chainId+"."+network.policy;
    try {
        const last=localStorage.getItem(preference);
        if (Object.hasOwn(rules,last)) selector.value=last;
    } catch {}
    let follower, started=false;
    function stop() {
        follower?.stop();
        follower=null;
        label("live-toggle","Resume sync");
    }
    function render(data) {
        const {state,message,rows,...detail}=data;
        panel.dataset.state=state;
        const status={checking:"Catching up",restored:"Restored",offline:"Offline",synced:"Verified",
            error:"Sync stopped",paused:"Paused"};
        label("live-state",status[state]);
        element("live-state").className="badge "+(state==="synced"?"good":state==="error"?"bad":"");
        const time=data.verifiedAt ? new Date(data.verifiedAt).toLocaleString() : "";
        const notes={
            checking:data.at ? (data.phase==="headers"?"Checking signed header ":"Applying block ")+data.at+" of "+data.hint+"…":"Checking for signed blocks…",
            restored:"Local checkpoint restored. Checking for new blocks…",
            offline:(data.id?"Showing saved progress. ":"")+"Sync will resume when the node is reachable.",
            paused:"Saved progress will be available on this device.",
            synced:(data.witness<data.hint?"Waiting for finality. ":"")+(time?"Last signed update verified "+time+".":"No newer signed update.")
        };
        label("live-message",state==="error"?message:notes[state]);
        if (data.id) {
            for (const key of ["height","finalized","witness","producer","id","finalId","nativeRoot","serviceRoot"])
                label("live-"+key,data[key]??"—");
            label("live-stored",formatBytes(data.stored));
        }
        if (state==="error") stop();
        if (rows) window.dispatchEvent(new CustomEvent("live-rows",{detail:{rows}}));
        window.dispatchEvent(new CustomEvent("live-progress",{detail:{...detail,state,message}}));
    }
    function connect() {
        stop();
        const mode=selector.value;
        try { localStorage.setItem(preference,mode); } catch {}
        for (const value of panel.querySelectorAll(".stats dd,.inspect dd")) value.textContent="—";
        label("live-rule",rules[mode]);
        label("live-toggle","Pause sync");
        render({state:"checking"});
        const connection=replay.follow(network,{mode,progress:event=>{
            if (connection===follower) render(event);
        }});
        follower=connection;
    }
    function livePage(live) {
        panel.hidden=!live;
        element("local-replay").hidden=live;
        navigate.hidden=false;
        label("switch-view",live?"Replay local files and examples":"Return to live sync");
        document.querySelector("footer").textContent=live ?
            "Psibase 7bcb9f23 · Signed CFT · Local, read-only Psinet node" :
            "Local replay uses a trusted head. It does not establish finality.";
        if (live) {
            active?.abort();
            connect();
        } else {
            stop();
            if (!started) { started=true; launch(); }
        }
    }
    navigate.onclick=()=>livePage(panel.hidden);
    selector.onchange=connect;
    toggle.onclick=()=>{
        if (!follower) return connect();
        stop();
        render({state:"paused"});
    };
    const wake=()=>follower?.wake();
    window.addEventListener("online",wake);
    window.addEventListener("pageshow",wake);
    document.addEventListener("visibilitychange",()=>{ if (!document.hidden) wake(); });
    livePage(true);
} else launch();
