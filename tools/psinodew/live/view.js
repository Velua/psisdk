const network=/*NETWORK*/null;
if (network) {
    const panel=element("live-panel"), selector=element("live-mode"), toggle=element("live-toggle");
    const navigate=element("switch-view");
    document.title="psinodew · Psinet";
    label("live-chain",network.chainId);
    label("live-policy",network.policy);
    const rules={
        delta:"Start from a verified merged checkpoint when available, then apply recent changes. Each finalized header proves the previous block’s delta.",
        full:"Execute every signed block, including transaction claim proofs, and check its state transition.",
        transition:"Verify signed headers and execute the same state transitions. Trust producers to check transaction claim proofs."
    };
    const preference="psinodew.mode."+network.chainId+"."+network.policy;
    try {
        const last=localStorage.getItem(preference);
        if (Object.hasOwn(rules,last)) selector.value=last;
    } catch {}
    const backend=element("live-backend"), page=element("live-page"), cache=element("live-cache");
    const warm=element("live-warm");
    const storageKey=preference+".storage";
    function settings() {
        return {backend:backend.value,prefetch:warm.value==="hot",pageBytes:Number(page.value)*1024,cacheBytes:Number(cache.value)*1048576};
    }
    try {
        const selected=JSON.parse(localStorage.getItem(storageKey));
        if (selected?.prefetch!==undefined) warm.value=selected.prefetch?"hot":"cold";
        for (const [control,value] of [[backend,selected?.backend],[page,selected?.pageBytes/1024],
                                      [cache,selected?.cacheBytes/1048576]]) {
            if (value!=="memory" && Array.from(control.options).some(o=>o.value===String(value)))
                control.value=value;
        }
    } catch {}
    let storage=settings();
    function explainStorage() {
        const test=backend.value==="memory", ram=backend.value==="indexeddb";
        element("live-paging").hidden=test || ram;
        label("live-storage-rule",test ?
            "This test starts fresh and leaves saved history untouched. Pausing discards it. Reload to return to saved history." :
            ram ? "Keep working state in memory. Restore and save verified checkpoints in IndexedDB." :
            "Reopen the saved OPFS database directly. Existing databases keep their page size. The cache limit applies only to pages.");
    }
    explainStorage();
    backend.onchange=explainStorage;
    element("live-apply").onclick=()=>{
        storage=settings();
        if (storage.backend!=="memory") {
            try { localStorage.setItem(storageKey,JSON.stringify(storage)); } catch {}
        }
        connect();
    };
    let follower, started=false, closing, generation=0, opening=false;
    function stop() {
        generation++;
        opening=false;
        if (follower) closing=follower.stop();
        follower=null;
        label("live-toggle","Resume sync");
    }
    function showStorage({backend,fallback,pager,memoryBytes,databaseBytes,generation,prefetched,migrated}) {
        element("live-pager").hidden=!pager;
        const test=backend==="memory";
        label("live-stored-label",test?"Test state":"State saved");
        if (pager) {
            label("live-storage","OPFS database · generation "+generation+" · "+formatBytes(databaseBytes)+" · "+
                (pager.pageBytes/1024)+" KiB pages · "+(pager.cacheBytes/1048576)+" MiB cache"+
                (prefetched?" · "+prefetched+" pages prefetched":"")+(migrated?" · Imported IndexedDB checkpoint":""));
            label("live-io",pager.reads.toLocaleString()+" reads ("+formatBytes(pager.readBytes)+") · "+
                pager.writes.toLocaleString()+" writes ("+formatBytes(pager.writeBytes)+")");
            label("live-resident",pager.hits.toLocaleString()+" hits · "+pager.misses.toLocaleString()+
                " misses · "+pager.evictions.toLocaleString()+" evictions · "+formatBytes(pager.peakResidentBytes)+
                " peak cached pages · "+formatBytes(memoryBytes)+" Wasm memory");
        } else label("live-storage",test?"Memory test · no saved changes":
            (fallback?"OPFS unavailable. ":"")+"IndexedDB checkpoints · working state in memory");
    }
    function committee(id,producers,votes) {
        const signed=new Set(votes);
        const badges=producers.map(name=>{
            const member=document.createElement("span");
            const voted=signed.has(name);
            member.className=voted?"good":"absent";
            member.textContent=(voted?"✓ ":"")+name;
            member.title=voted?"Signature verified":"Signature absent from this proof";
            return member;
        });
        element(id).replaceChildren(...badges);
    }
    function showProof(data) {
        label("live-consensus",data.consensus?.toUpperCase()??"—");
        element("members").hidden=!data.signers;
        element("live-merged").hidden=!data.merged;
        if (data.merged) label("live-merged","Started from block "+data.merged.through.toLocaleString()+
            " · "+data.merged.files+" merged files verified");
        element("handoff").hidden=!data.handoff;
        if (!data.signers) return;
        label("live-signers",data.signers.length+" of "+data.producers.length+" producers signed");
        label("live-required",data.consensus==="bft"?data.required+" required":"Signed commit height");
        committee("live-members",data.producers,data.signers);
        element("incoming").hidden=!data.nextSigners;
        if (data.nextSigners) {
            label("live-next",data.nextSigners.length+" of "+data.nextProducers.length+" incoming producers signed");
            label("live-next-required",data.nextRequired+" required");
            committee("live-incoming",data.nextProducers,data.nextSigners);
        }
        const handoff=data.handoff;
        if (handoff) {
            label("live-change","Producer change verified at block "+handoff.end);
            label("change-height","Both groups certified block "+handoff.commit+".");
            for (const [key,name] of [["out","outgoing"],["in","incoming"]]) {
                const votes=handoff[name+"Voters"];
                label("change-"+key,(key==="out"?"Outgoing":"Incoming")+" · "+
                    votes.length+" of "+handoff[name].length+" signed ("+handoff[name+"Required"]+
                    " required) · "+votes.join(", "));
            }
        }
    }
    function render(data) {
        const {state,message,rows,...detail}=data;
        panel.dataset.state=state;
        const status={checking:"Catching up",restored:"Restored",offline:"Offline",synced:"Verified",
            error:"Sync stopped",paused:"Paused",waiting:"Waiting for finality"};
        label("live-state",status[state]);
        element("live-state").className="badge "+(state==="synced"?"good":state==="error"?"bad":"");
        const time=data.verifiedAt ? new Date(data.verifiedAt).toLocaleString() : "";
        const notes={
            checking:data.phase==="proof"?"Verifying the checkpoint and producer history…":
                data.phase==="set"?"Loading merged changes through block "+data.at.toLocaleString()+(data.received?" · "+formatBytes(data.received):"")+"…":
                data.at ? (data.phase==="headers"?"Checking header links · block ":data.phase==="rebuild"?"Rebuilding pruned delta from signed block ":"Applying block ")+data.at+" of "+data.hint+"…":"Checking for finalized blocks…",
            restored:data.durable?"Database reopened. Checking for new blocks…":"Local checkpoint restored. Checking for new blocks…",
            offline:(data.id?"Showing saved progress. ":"")+"Sync will resume when the node is reachable.",
            paused:storage.backend==="memory"?"Test state discarded. Saved history is unchanged.":
                "Saved progress will be available on this device.",
            waiting:data.id?"No newer finality proof yet. Showing the last verified block.":"Waiting for a verifiable commit.",
            synced:(time?"Last signed update verified "+time+".":"No newer signed update.")
        };
        label("live-message",state==="error"?message:notes[state]);
        if (data.backend) showStorage(data);
        else if (state==="error") label("live-storage","Storage could not be opened.");
        if (data.id) {
            for (const key of ["height","finalized","witness","producer","id","finalId","nativeRoot","serviceRoot"])
                label("live-"+key,data[key]??"—");
            label("live-stored",formatBytes(data.stored));
            label("live-witnessId",data.witnessId??"—");
            showProof(data);
        }
        if (state==="error") stop();
        if (rows) window.dispatchEvent(new CustomEvent("live-rows",{detail:{rows}}));
        window.dispatchEvent(new CustomEvent("live-progress",{detail:{...detail,state,message}}));
    }
    async function connect() {
        stop();
        opening=true;
        const current=generation, mode=selector.value;
        try { localStorage.setItem(preference,mode); } catch {}
        for (const value of panel.querySelectorAll(".stats dd,.inspect dd")) value.textContent="—";
        showProof({});
        label("live-rule",rules[mode]);
        label("live-toggle","Pause sync");
        label("live-storage","Opening storage…");
        element("live-pager").hidden=true;
        render({state:"checking"});
        await closing;
        if (current!==generation) return;
        opening=false;
        const connection=replay.follow(network,{mode,...storage,progress:event=>{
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
            "Psibase 7bcb9f23 · Local, read-only Psinet node" :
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
        if (!follower && !opening) return connect();
        stop();
        render({state:"paused"});
    };
    const wake=()=>follower?.wake();
    window.addEventListener("online",wake);
    window.addEventListener("pageshow",wake);
    document.addEventListener("visibilitychange",()=>{ if (!document.hidden) wake(); });
    livePage(true);
} else launch();
