//! The vault's source of randomness in a page: whoever embeds the vault
//! names it once (`RANDOM`), since a wasm module has none of its own.
use std::sync::OnceLock;

pub static RANDOM: OnceLock<fn(&mut [u8])> = OnceLock::new();

pub struct OsRng;

impl rand_core::RngCore for OsRng {
    fn next_u32(&mut self) -> u32 {
        rand_core::impls::next_u32_via_fill(self)
    }
    fn next_u64(&mut self) -> u64 {
        rand_core::impls::next_u64_via_fill(self)
    }
    fn fill_bytes(&mut self, bytes: &mut [u8]) {
        RANDOM
            .get()
            .expect("the vault was given no source of randomness")(bytes)
    }
    fn try_fill_bytes(&mut self, bytes: &mut [u8]) -> Result<(), rand_core::Error> {
        self.fill_bytes(bytes);
        Ok(())
    }
}

impl rand_core::CryptoRng for OsRng {}
