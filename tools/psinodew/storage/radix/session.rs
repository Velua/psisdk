//! The subset of SAL used by psitri's radix descents. The immutable heap has
//! no segments, in-place rewrites, background compactor or reader threads.
//! Only the address table and outgoing addresses stay resident. Keeping those
//! edges lets snapshot destruction reclaim objects without fallible OPFS reads.
use crate::heap::Blob;
use crate::radix_engine_mut::children;
use crate::{config, AllocHeader, Error, HeaderType, PtrAddress, Result, CACHELINE_SIZE};
use std::cell::{Cell, OnceCell};

#[path = "image.rs"]
pub mod image;
use std::collections::BTreeMap;

pub(crate) const FRESH_ALLOCATION_CAPACITY: u32 = config::MAX_OBJECT_SIZE as u32;

struct Entry {
    ty: HeaderType,
    keys: u16,
    // A cold object is checked against the directory at first access.
    cold: Cell<bool>,
    refs: u32,
    blob: Blob,
    children: Box<[PtrAddress]>,
}

#[derive(Default)]
pub(crate) struct Store {
    entries: Vec<Option<Entry>>,
    free: Vec<PtrAddress>,
}

impl Store {
    fn entry(&self, addr: PtrAddress) -> Result<&Entry> {
        self.entries
            .get(addr.0 as usize)
            .and_then(Option::as_ref)
            .ok_or_else(|| Error::corrupt("invalid radix address"))
    }

    fn reserve(&mut self) -> Result<PtrAddress> {
        if let Some(addr) = self.free.pop() {
            return Ok(addr);
        }
        let addr = PtrAddress(self.entries.len() as u32);
        if addr.is_reserved() {
            return Err(Error::full("radix address space exhausted"));
        }
        self.entries.push(None);
        Ok(addr)
    }

    pub(crate) fn release(&mut self, root: PtrAddress) {
        let mut todo = vec![root];
        while let Some(addr) = todo.pop() {
            let Some(slot) = self.entries.get_mut(addr.0 as usize) else {
                continue;
            };
            let Some(node) = slot else { continue };
            if node.refs > 1 {
                node.refs -= 1;
            } else {
                todo.extend_from_slice(&node.children);
                *slot = None;
                self.free.push(addr);
            }
        }
    }
}

#[derive(Clone, Copy)]
pub(crate) struct Object<'a> {
    ty: HeaderType,
    bytes: &'a [u8],
}

impl<'a> Object<'a> {
    fn checked(addr: PtrAddress, bytes: &'a [u8]) -> Result<Self> {
        let h = AllocHeader::read(bytes).ok_or_else(|| Error::corrupt("truncated radix object"))?;
        if h.address() != addr || h.size() as usize != bytes.len() {
            return Err(Error::corrupt("radix object address or size mismatch"));
        }
        Ok(Self {
            ty: h.header_type(),
            bytes,
        })
    }
    pub(crate) fn header_type(&self) -> HeaderType {
        self.ty
    }
    pub(crate) fn size(&self) -> usize {
        self.bytes.len()
    }
    pub(crate) fn bytes(&self) -> &'a [u8] {
        self.bytes
    }
}

// Append-only, owned decoded images. Each read borrows the operation's
// arena, never a mapped page. OnceCell lets a reader follow another pointer
// while earlier views are live, without raw pointers or leaked allocations.
#[derive(Default)]
struct Bucket(OnceCell<Box<Cached>>);
struct Cached {
    addr: PtrAddress,
    bytes: Vec<u8>,
    next: Bucket,
}

#[derive(Clone, Copy)]
pub(crate) struct Reader<'a> {
    arena: &'a [Bucket; 16],
    store: &'a Store,
    drafts: &'a BTreeMap<PtrAddress, Draft>,
}

impl<'a> Reader<'a> {
    pub(crate) fn resolve(self, addr: PtrAddress) -> Result<Object<'a>> {
        if let Some(node) = self.drafts.get(&addr) {
            return Object::checked(addr, &node.bytes);
        }
        let mut bucket = &self.arena[addr.0 as usize % self.arena.len()];
        loop {
            if bucket.0.get().is_none() {
                let entry = self.store.entry(addr)?;
                let bytes = entry.blob.read().map_err(Error::corrupt)?;
                if entry.cold.get() {
                    let obj = Object::checked(addr, &bytes)?;
                    if obj.header_type() != entry.ty
                        || image::keys(obj)? != entry.keys
                        || children(obj)?.as_slice() != entry.children.as_ref()
                    {
                        return Err(Error::corrupt("radix directory disagrees with object"));
                    }
                    entry.cold.set(false);
                }
                bucket
                    .0
                    .set(Box::new(Cached {
                        addr,
                        bytes,
                        next: Bucket::default(),
                    }))
                    .map_err(|_| Error::corrupt("radix cache reentry"))?;
            }
            let hit = bucket.0.get().expect("cache entry just initialized");
            if hit.addr == addr {
                return Object::checked(addr, &hit.bytes);
            }
            bucket = &hit.next;
        }
    }
}

// The Rust writer always emits uncountered dense nodes. Never treat an
// imported range counter as an ordinary object address.
fn no_ranges() -> Error {
    Error::Unsupported("native dense range counters in a web radix node".into())
}
pub(crate) struct DestroyContext<'a>(pub &'a mut Vec<PtrAddress>);
impl DestroyContext<'_> {
    pub(crate) fn release(&mut self, addr: PtrAddress) {
        self.0.push(addr)
    }
    pub(crate) fn rr_release(&self, _: PtrAddress) -> Result<bool> {
        Err(no_ranges())
    }
}

struct Draft {
    refs: u32,
    bytes: Vec<u8>,
}

pub(crate) struct AllocatorSession<'s> {
    store: &'s mut Store,
    arena: [Bucket; 16],
    drafts: BTreeMap<PtrAddress, Draft>,
    // Outstanding retains of existing nodes by this operation. Keep them
    // private until every new image has been accepted by the heap.
    retains: BTreeMap<PtrAddress, u32>,
}

impl Drop for AllocatorSession<'_> {
    fn drop(&mut self) {
        // Any error or abandoned operation rolls back all its reservations.
        self.store.free.extend(self.drafts.keys().copied());
    }
}

impl<'s> AllocatorSession<'s> {
    pub(crate) fn new(store: &'s mut Store) -> Self {
        Self {
            store,
            arena: Default::default(),
            drafts: BTreeMap::new(),
            retains: BTreeMap::new(),
        }
    }
    pub(crate) fn reader(&self) -> Reader<'_> {
        Reader {
            arena: &self.arena,
            store: self.store,
            drafts: &self.drafts,
        }
    }
    pub(crate) fn resolve(&self, addr: PtrAddress) -> Result<Object<'_>> {
        self.reader().resolve(addr)
    }
    pub(crate) fn ref_count(&self, addr: PtrAddress) -> u32 {
        // Published nodes always count as shared, even if their snapshot is
        // currently the only owner. Only session-local objects may be changed.
        self.drafts.get(&addr).map_or(2, |d| d.refs)
    }
    pub(crate) fn retain(&mut self, addr: PtrAddress) -> Result<()> {
        let count = if let Some(d) = self.drafts.get_mut(&addr) {
            &mut d.refs
        } else {
            self.store.entry(addr)?;
            self.retains.entry(addr).or_default()
        };
        *count = count.checked_add(1).ok_or(Error::ReferenceLimit)?;
        Ok(())
    }
    pub(crate) fn release(&mut self, addr: PtrAddress) -> Result<()> {
        let mut todo = vec![addr];
        while let Some(addr) = todo.pop() {
            if let Some(node) = self.drafts.get_mut(&addr) {
                if node.refs > 1 {
                    node.refs -= 1;
                    continue;
                }
                todo.extend(children(Object::checked(addr, &node.bytes)?)?);
                self.drafts.remove(&addr);
                self.store.free.push(addr);
            } else {
                let n = self
                    .retains
                    .get_mut(&addr)
                    .ok_or_else(|| Error::corrupt("unretained radix address"))?;
                *n = n
                    .checked_sub(1)
                    .ok_or_else(|| Error::corrupt("radix reference underflow"))?;
            }
        }
        Ok(())
    }

    pub(crate) fn alloc(
        &mut self,
        ty: HeaderType,
        size: usize,
        _hint: &[PtrAddress],
        init: impl FnOnce(&mut [u8], Reader<'_>),
    ) -> Result<PtrAddress> {
        if size < AllocHeader::SIZE || size > FRESH_ALLOCATION_CAPACITY as usize {
            return Err(Error::InvalidArgument(format!(
                "invalid radix allocation of {size} bytes"
            )));
        }
        let size = size.next_multiple_of(CACHELINE_SIZE as usize);
        let mut bytes = Vec::new();
        bytes
            .try_reserve_exact(size)
            .map_err(|_| Error::full("radix allocation"))?;
        bytes.resize(size, 0);
        let addr = self.store.reserve()?;
        bytes[2..6].copy_from_slice(&addr.0.to_le_bytes());
        bytes[12..16]
            .copy_from_slice(&AllocHeader::pack_size_type(size as u32, ty.0).to_le_bytes());
        init(&mut bytes, self.reader());
        self.drafts.insert(addr, Draft { refs: 1, bytes });
        Ok(addr)
    }

    pub(crate) fn modify<T>(
        &mut self,
        addr: PtrAddress,
        change: impl FnOnce(&mut [u8], Reader<'_>) -> T,
    ) -> Result<T> {
        if self.ref_count(addr) != 1 {
            return Err(Error::corrupt("cannot modify shared radix node"));
        }
        // The closure can borrow other nodes, never the one it mutates.
        let mut draft = self
            .drafts
            .remove(&addr)
            .ok_or_else(|| Error::corrupt("missing draft"))?;
        let result = change(&mut draft.bytes, self.reader());
        self.drafts.insert(addr, draft);
        Ok(result)
    }

    pub(crate) fn publish(&mut self) -> Result<()> {
        let mut ready = Vec::with_capacity(self.drafts.len());
        for (&addr, node) in &self.drafts {
            let obj = Object::checked(addr, &node.bytes)?;
            let children = children(obj)?.into_boxed_slice();
            let blob = Blob::new(&node.bytes).map_err(Error::corrupt)?;
            ready.push((
                addr,
                Entry {
                    ty: obj.header_type(),
                    keys: image::keys(obj)?,
                    cold: Cell::new(false),
                    refs: node.refs,
                    children,
                    blob,
                },
            ));
        }
        for (&addr, &extra) in &self.retains {
            self.store
                .entry(addr)?
                .refs
                .checked_add(extra)
                .ok_or(Error::ReferenceLimit)?;
        }
        // From here on nothing can return an error. No OPFS reads are needed
        // to replace a root or release a snapshot after this point.
        for (&addr, &extra) in &self.retains {
            if let Some(node) = &mut self.store.entries[addr.0 as usize] {
                node.refs += extra;
            }
        }
        for (addr, entry) in ready {
            self.store.entries[addr.0 as usize] = Some(entry);
        }
        self.drafts.clear();
        Ok(())
    }

    // SAL-specific placement hints and reserve controls have no equivalent
    // here. Blob::new admits or rejects a write before the new root is visible.
    pub(crate) fn set_cb_type(&self, _: PtrAddress, _: u8) -> Result<()> {
        Ok(())
    }
    pub(crate) fn rr_count(&self, _: PtrAddress) -> Result<u8> {
        Err(no_ranges())
    }
    pub(crate) fn ensure_write_space(&self, _: u64) -> Result<()> {
        Ok(())
    }
    pub(crate) fn use_reserve(&self, _: bool) {}
    pub(crate) fn next_allocation_segment(&self) {}
    pub(crate) fn current_allocation_capacity(&self) -> u32 {
        FRESH_ALLOCATION_CAPACITY
    }
}

#[cfg(test)]
impl Store {
    pub(crate) fn assert_reclaimed(&self) {
        assert!(self.entries.iter().all(Option::is_none));
        let mut free = self.free.clone();
        free.sort_unstable();
        assert!(free.iter().map(|a| a.0 as usize).eq(0..self.entries.len()));
    }
}
