//! Small no-import browser decoder. Its only inputs are verified bytes
//! of an asset and its configured expansion limit. Drop the instance per
//! response, so holding the Wasm output cannot retain app state.
use brotli_decompressor::DecompressorWriter;
use std::{
    cell::RefCell,
    io::{Error, ErrorKind, Write},
};

thread_local! {
    static INPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static OUTPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

struct Capped {
    out: Vec<u8>,
    limit: usize,
}

impl Write for Capped {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if bytes.len() > self.limit.saturating_sub(self.out.len()) {
            return Err(Error::from(ErrorKind::InvalidData));
        }
        self.out.extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[no_mangle]
pub extern "C" fn reserve(len: usize) -> *mut u8 {
    INPUT.with_borrow_mut(|input| {
        input.resize(len, 0);
        input.as_mut_ptr()
    })
}

#[no_mangle]
pub extern "C" fn decode(limit: usize) -> i32 {
    INPUT.with_borrow(|input| {
        let mut d = DecompressorWriter::new(
            Capped {
                out: Vec::new(),
                limit,
            },
            16384,
        );
        if d.write_all(input).is_err() || d.close().is_err() {
            return -1;
        }
        let len = d.get_ref().out.len();
        OUTPUT.with_borrow_mut(|out| *out = std::mem::take(&mut d.get_mut().out));
        len as i32
    })
}

#[no_mangle]
pub extern "C" fn output() -> *const u8 {
    OUTPUT.with_borrow(|out| out.as_ptr())
}
