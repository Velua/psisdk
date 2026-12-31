// The platform runtime should be directly usable. Apps and their client APIs
// compile as separate, pinned source packages against this single runtime.
extern crate psibase_client_plugin as plugin;

// The provider APIs live in CID mounts. Only the broker can select the
// caller's transaction. Neither host call takes a transaction number.
#[allow(dead_code)]
async fn add_to_caller() -> plugin::Result<()> {
    let _optional = plugin::host::callers_transaction().await?;
    let _required = plugin::host::join_callers_transaction().await?;
    Ok(())
}

fn main() {
    let msg = plugin::Incoming {
        from: "test".into(),
        method: "example".into(),
        body: vec![],
    };
    assert_eq!(msg.method, "example");
    assert_eq!(plugin::Page::first(2).first, Some(2));
}
