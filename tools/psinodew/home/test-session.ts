// The test origin never asks a Vault for a user or a key.
export async function session() {
    const res=await fetch("/sandbox/session",{cache:"no-store",credentials:"omit"});
    if(!res.ok) throw Error("Test network unavailable");
    return res.json();
}
export async function readSession(app:string) {
    if(!["tokens","home"].includes(app)) return {ok:true,session:{user:null,accounts:[]}};
    const {user,accounts}=await session();
    return {ok:true,session:{user,accounts}};
}
