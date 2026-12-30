use std::{
    path::Path,
    sync::{Arc, Mutex},
};
pub struct Gate;
pub struct NodeVault;
impl NodeVault {
    pub fn open_or_damaged(_: &Path) -> (Self, Option<String>) {
        (Self, Some("No vault in offline replay".into()))
    }
    pub fn gate(&self) -> Arc<Gate> {
        Arc::new(Gate)
    }
}
pub fn shared(_: &Path) -> (Arc<Mutex<NodeVault>>, Option<String>) {
    (
        Arc::new(Mutex::new(NodeVault)),
        Some("No vault in offline replay".into()),
    )
}
pub fn handle_packed(_: Option<&mut NodeVault>, _: &str, _: bool, _: &[u8]) -> Vec<u8> {
    panic!("Node-local vault is unavailable in offline replay")
}
