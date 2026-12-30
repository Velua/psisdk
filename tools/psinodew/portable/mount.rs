pub struct Mounts;
pub fn installed() -> Option<std::sync::Arc<Mounts>> {
    None
}
impl Mounts {
    pub fn read(&self, _: &[u8]) -> Result<Vec<u8>, ()> {
        Err(())
    }
}
