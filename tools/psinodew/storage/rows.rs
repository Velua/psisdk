//! Keep the ordinary PsiTri delta API for native DB call sites and its
//! MergedCursor. The durable worker uses the actual Large Engine for both
//! pending changes and accepted roots. A saved mark owns two shared roots.
//! This keeps even a large uncommitted delta off the Wasm heap.
use crate::memory_delta as mem;
use std::cell::OnceCell;
use webtri::{heap, Tree};

// Infallible cursor operations cannot encode an I/O failure. Poison the
// current instance instead. Every exported operation checks this latch
// before passing any result, head, or checkpoint page back to the host.
fn checked<T: Default>(result: Result<T, String>) -> T {
    result.unwrap_or_else(|e| {
        heap::poison(e);
        T::default()
    })
}

#[derive(Debug, Clone, Default)]
pub struct Paged {
    rows: Tree,
    // Keep removal markers distinct from zero-length living values. A seek
    // needs only keys. Loading a potentially huge value here would thrash
    // the cache on range searches and tombstone skips.
    removed: Tree,
    size: u32,
}
impl Paged {
    fn set(&mut self, key: &[u8], data: Option<&[u8]>) -> Result<(), String> {
        heap::check()?;
        let new = !self.rows.contains(key)?;
        self.rows.put(key, data.unwrap_or_default())?;
        if data.is_none() {
            self.removed.put(key, &[])?;
        } else if !new && !self.removed.is_empty() && self.removed.contains(key)? {
            self.removed.remove(key)?;
        }
        self.size += new as u32;
        Ok(())
    }
    fn entry<'a>(&'a self, key: &'a [u8]) -> Entry<'a> {
        let removed = !self.removed.is_empty() && checked(self.removed.contains(key));
        Entry {
            removed,
            source: Value::Paged(&self.rows, key, OnceCell::new()),
        }
    }
    fn find<'a>(&'a self, key: &'a [u8]) -> Option<Entry<'a>> {
        checked(self.rows.contains(key)).then(|| self.entry(key))
    }
    fn iter(&self, key: Option<(&[u8], u8)>) -> Iter {
        Iter::Paged(
            self.clone(),
            key.and_then(|(k, op)| checked(self.rows.seek(k, op))),
        )
    }
}
enum Value<'a> {
    Bytes(&'a [u8]),
    Paged(&'a Tree, &'a [u8], OnceCell<Vec<u8>>),
}
pub struct Entry<'a> {
    pub removed: bool,
    source: Value<'a>,
}
impl<'a> From<mem::DeltaEntry<'a>> for Entry<'a> {
    fn from(e: mem::DeltaEntry<'a>) -> Self {
        Self {
            removed: e.removed,
            source: Value::Bytes(e.value()),
        }
    }
}
impl Entry<'_> {
    pub fn value(&self) -> &[u8] {
        match &self.source {
            Value::Bytes(data) => data,
            Value::Paged(t, k, slot) => slot.get_or_init(|| {
                checked(
                    t.get(k)
                        .and_then(|v| v.ok_or_else(|| "Missing PsiTri value".to_string())),
                )
            }),
        }
    }
}

#[derive(Debug, Clone)]
pub enum Mark {
    Memory(mem::Mark),
    Paged(Paged),
}
impl Default for Mark {
    fn default() -> Self {
        if heap::enabled() {
            Self::Paged(Paged::default())
        } else {
            Self::Memory(mem::Mark::default())
        }
    }
}
impl Mark {
    pub fn size(&self) -> u32 {
        match self {
            Self::Memory(m) => m.size(),
            Self::Paged(p) => p.size,
        }
    }
}

pub enum DeltaStore {
    Memory(mem::DeltaStore),
    Paged(Paged, u64),
}
impl Default for DeltaStore {
    fn default() -> Self {
        if heap::enabled() {
            Self::Paged(Paged::default(), 0)
        } else {
            Self::Memory(mem::DeltaStore::new())
        }
    }
}
impl DeltaStore {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn put(&mut self, k: &[u8], v: &[u8]) -> Result<(), String> {
        match self {
            Self::Memory(s) => s.put(k, v).map_err(|e| e.to_string()),
            Self::Paged(p, b) => {
                *b += k.len() as u64 + v.len() as u64;
                p.set(k, Some(v)).inspect_err(|e| heap::poison(e.clone()))
            }
        }
    }
    pub fn erase(&mut self, k: &[u8]) {
        match self {
            Self::Memory(s) => s.erase(k),
            Self::Paged(p, b) => {
                *b += k.len() as u64;
                checked(p.set(k, None));
            }
        }
    }
    pub fn find<'a>(&'a self, k: &'a [u8]) -> Option<Entry<'a>> {
        match self {
            Self::Memory(s) => s.find(k).map(Entry::from),
            Self::Paged(p, _) => p.find(k),
        }
    }
    /// Compact a committed paged tree by removing its tombstones. The
    /// immutable source and the new root share surviving external values.
    /// A cancelled walk or failed write leaves both original roots intact.
    pub(super) fn compact_paged(&mut self, expected: u32) -> crate::Result<bool> {
        let Self::Paged(p, _) = self else {
            return Ok(false);
        };
        let mut rows = p.rows.clone();
        let mut key = p.removed.seek(&[], 0).map_err(crate::Error::runtime)?;
        let mut count = 0u32;
        while let Some(k) = key {
            crate::accounting::check()?;
            rows.remove(&k).map_err(crate::Error::runtime)?;
            count += 1;
            key = p.removed.seek(&k, 1).map_err(crate::Error::runtime)?;
        }
        if count != expected || count > p.size {
            return Err(crate::Error::runtime("Invalid paged tombstone count"));
        }
        crate::accounting::check()?;
        p.rows = rows;
        p.removed = Tree::default();
        p.size -= count;
        Ok(true)
    }
    pub(super) fn root_pair(&self) -> Result<[Tree; 2], String> {
        match self {
            Self::Paged(p, _) => Ok([p.rows.clone(), p.removed.clone()]),
            _ => Err("Only paged trees have durable addresses".into()),
        }
    }
    pub(super) fn from_roots(rows: Tree, removed: Tree, size: u32) -> Self {
        Self::Paged(
            Paged {
                rows,
                removed,
                size,
            },
            0,
        )
    }
    pub fn freeze(&self) -> View {
        match self {
            Self::Memory(s) => View::Memory(s.freeze()),
            Self::Paged(p, _) => View::Paged(p.clone()),
        }
    }
    pub fn empty(&self) -> bool {
        self.size() == 0
    }
    pub fn size(&self) -> u32 {
        match self {
            Self::Memory(s) => s.size(),
            Self::Paged(p, _) => p.size,
        }
    }
    pub fn save(&self) -> Mark {
        match self {
            Self::Memory(s) => Mark::Memory(s.save()),
            Self::Paged(p, _) => Mark::Paged(p.clone()),
        }
    }
    pub fn restore(&mut self, m: &Mark) {
        match (self, m) {
            (Self::Memory(s), Mark::Memory(k)) => s.restore(k),
            (Self::Paged(p, _), Mark::Paged(k)) => *p = k.clone(),
            _ => heap::poison("Mixed PsiTri backends".into()),
        }
    }
    pub fn at(&self, m: &Mark) -> View {
        match m {
            Mark::Memory(k) => View::Memory(mem::DeltaStore::new().at(k)),
            Mark::Paged(k) => View::Paged(k.clone()),
        }
    }
    pub fn bytes(&self) -> u64 {
        match self {
            Self::Memory(s) => s.bytes(),
            Self::Paged(_, b) => *b,
        }
    }
    pub fn clear(&mut self) {
        match self {
            Self::Memory(s) => s.clear(),
            Self::Paged(..) => *self = Self::default(),
        }
    }
}
// Paged roots must be released when the owner drops them. Do not pool
// worker-local state across successive validator sessions.
pub type PooledDeltaStore = DeltaStore;
#[derive(Clone)]
pub enum View {
    Memory(mem::View),
    Paged(Paged),
}
impl View {
    pub fn begin(&self) -> Iter {
        match self {
            Self::Memory(s) => Iter::Memory(s.begin()),
            Self::Paged(p) => p.iter(Some((&[], 0))),
        }
    }
    pub fn end(&self) -> Iter {
        match self {
            Self::Memory(s) => Iter::Memory(s.end()),
            Self::Paged(p) => p.iter(None),
        }
    }
    pub fn at_or_after(&self, k: &[u8]) -> Iter {
        match self {
            Self::Memory(s) => Iter::Memory(s.at_or_after(k)),
            Self::Paged(p) => p.iter(Some((k, 0))),
        }
    }
    pub fn after(&self, k: &[u8]) -> Iter {
        match self {
            Self::Memory(s) => Iter::Memory(s.after(k)),
            Self::Paged(p) => p.iter(Some((k, 1))),
        }
    }
    pub fn find<'a>(&'a self, k: &'a [u8]) -> Option<Entry<'a>> {
        match self {
            Self::Memory(s) => s.find(k).map(Entry::from),
            Self::Paged(p) => p.find(k),
        }
    }
    pub fn is_empty(&self) -> bool {
        match self {
            Self::Memory(s) => s.is_empty(),
            Self::Paged(p) => p.size == 0,
        }
    }
}

pub enum Iter {
    Memory(mem::Iter),
    Paged(Paged, Option<Vec<u8>>),
}
impl Iter {
    pub fn is_end(&self) -> bool {
        match self {
            Self::Memory(s) => s.is_end(),
            Self::Paged(_, k) => k.is_none(),
        }
    }
    pub fn key(&self) -> &[u8] {
        match self {
            Self::Memory(s) => s.key(),
            Self::Paged(_, k) => k.as_deref().unwrap_or_default(),
        }
    }
    pub fn value(&self) -> Entry<'_> {
        match self {
            Self::Memory(s) => s.value().into(),
            Self::Paged(p, Some(k)) => p.entry(k),
            Self::Paged(_, None) => Entry {
                removed: true,
                source: Value::Bytes(&[]),
            },
        }
    }
    pub fn advance(&mut self) -> bool {
        match self {
            Self::Memory(s) => s.advance(),
            Self::Paged(p, key) => {
                let Some(k) = key.as_ref() else { return false };
                *key = checked(p.rows.seek(k, 1));
                key.is_some()
            }
        }
    }
    pub fn retreat(&mut self) -> bool {
        match self {
            Self::Memory(s) => s.retreat(),
            Self::Paged(p, key) => {
                let prev = match key.as_ref() {
                    Some(k) => p.rows.seek(k, 2),
                    None => p.rows.seek(&[], 3),
                };
                if let Some(k) = checked(prev) {
                    *key = Some(k);
                    true
                } else {
                    false
                }
            }
        }
    }
}
