// The platform runtime should be directly usable. Apps and their client APIs
// compile as separate, pinned source packages against this single runtime.
extern crate psibase_client_plugin as plugin;

fn main() {
    let msg = plugin::Incoming {
        from: "test".into(),
        method: "example".into(),
        body: vec![],
    };
    assert_eq!(msg.method, "example");
    assert_eq!(plugin::Page::first(2).first, Some(2));
}
