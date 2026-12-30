//! A copy-on-write psitri Large Engine snapshot. Only an operation's decoded
//! path and its unpublished changes live in temporary memory. The object heap
//! owns all published images, including external values and continuations.
#![allow(dead_code)]

extern crate self as sal;
mod alloc_header;
mod bitset;
mod config;
mod error;
mod flat_addresses;
pub mod heap;
mod inline_value;
mod key_val_node;
mod large_value;
mod leaf_page;
mod leaf_page_mut;
mod numbers;
mod pod;
mod radix_engine;
mod radix_engine_mut;
mod radix_node;
mod radix_nodes;
mod radix_nodes_mut;
mod radix_type_ids;
mod session;
pub use session::image;
mod smart_address;
mod versioned;

use alloc_header::{AllocHeader, HeaderType};
use config::CACHELINE_SIZE;
use error::{Error, Result};
use numbers::{PtrAddress, NULL_PTR_ADDRESS};
use session::{AllocatorSession, DestroyContext, Object, Reader, Store, FRESH_ALLOCATION_CAPACITY};
use std::sync::{Arc, Mutex};

struct Snapshot {
    store: Arc<Mutex<Store>>,
    root: PtrAddress,
}

impl Drop for Snapshot {
    fn drop(&mut self) {
        if !self.root.is_null() {
            self.store
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .release(self.root);
        }
    }
}

/// Clones share a single retained root. Writing through one handle publishes
/// a new root and leaves every prior handle intact.
#[derive(Clone)]
pub struct Tree(Arc<Snapshot>);

impl Default for Tree {
    fn default() -> Self {
        Self(Arc::new(Snapshot {
            store: Arc::default(),
            root: NULL_PTR_ADDRESS,
        }))
    }
}

impl std::fmt::Debug for Tree {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_tuple("Tree").field(&self.0.root).finish()
    }
}

impl Tree {
    pub fn is_empty(&self) -> bool {
        self.0.root.is_null()
    }

    fn with_session<T>(
        &self,
        f: impl FnOnce(&mut AllocatorSession<'_>) -> Result<T>,
    ) -> std::result::Result<T, String> {
        let mut store = self
            .0
            .store
            .lock()
            .map_err(|_| "psitri store poisoned".to_owned())?;
        let mut session = AllocatorSession::new(&mut store);
        f(&mut session).map_err(|e| e.to_string())
    }

    fn edit(&mut self, key: &[u8], value: Option<&[u8]>) -> std::result::Result<(), String> {
        let old = self.0.root;
        let next = self.with_session(|ses| {
            let next = radix_engine_mut::edit(ses, old, key, value)?;
            if next != old {
                ses.publish()?;
            }
            Ok(next)
        })?;
        // Dropping the previous snapshot may reclaim nodes. Do so only after
        // the operation and its mutex guard have been dropped.
        if next != old {
            self.0 = Arc::new(Snapshot {
                store: self.0.store.clone(),
                root: next,
            });
        }
        Ok(())
    }

    pub fn put(&mut self, key: &[u8], value: &[u8]) -> std::result::Result<(), String> {
        self.edit(key, Some(value))
    }

    pub fn remove(&mut self, key: &[u8]) -> std::result::Result<(), String> {
        self.edit(key, None)
    }

    pub fn get(&self, key: &[u8]) -> std::result::Result<Option<Vec<u8>>, String> {
        self.with_session(|ses| {
            let tree = radix_engine::Tree::new(ses.reader(), self.0.root);
            Ok(tree.get(key)?.map(|v| v.into_owned()))
        })
    }

    pub fn contains(&self, key: &[u8]) -> std::result::Result<bool, String> {
        self.with_session(|ses| {
            radix_engine::Tree::new(ses.reader(), self.0.root)
                .cursor()
                .find(key)
        })
    }

    /// Return only the key. The native cursor's upper_bound means floor, so
    /// both strict directions start from its lower_bound.
    pub fn seek(&self, key: &[u8], op: u8) -> std::result::Result<Option<Vec<u8>>, String> {
        self.with_session(|ses| {
            let mut c = radix_engine::Tree::new(ses.reader(), self.0.root).cursor();
            let found = match op {
                0 => c.lower_bound(key)?,
                1 => c.lower_bound(key)? && (c.key() != key || c.next()?),
                2 => {
                    c.lower_bound(key)?;
                    c.prev()?
                }
                3 => c.seek_last()?,
                _ => return Err(Error::InvalidArgument("unknown seek operation".into())),
            };
            Ok(found.then(|| c.key().to_owned()))
        })
    }
}

#[cfg(test)]
mod tests;
