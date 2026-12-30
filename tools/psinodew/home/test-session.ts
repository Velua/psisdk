// The test origin never asks a Vault for a user or a key. These lists come
// from the worker's verified site catalog, not the page requesting a channel.
interface Session {
    user:string;
    accounts:string[];
    height:number;
    token:string;
    hostApps:string[];
    providers:string[];
}

export async function session():Promise<Session> {
    const res=await fetch("/sandbox/session",{cache:"no-store",credentials:"omit",redirect:"error"});
    if(!res.ok) throw Error("Test network unavailable");
    const state=await res.json();
    if(!Array.isArray(state?.hostApps)||!Array.isArray(state.providers))
        throw Error("Missing verified test network apps");
    return state;
}

// Only Home has an account picker. Other pages see just this test actor.
export async function readSession(app:string) {
    const {user,accounts,hostApps}=await session();
    if(!hostApps.includes(app)) return {ok:true,session:{user:null,accounts:[]}};
    return {ok:true,session:{user,accounts:app==="home"?accounts:[user]}};
}
