//! The part of a durable root directory that maps radix addresses to heap
//! extents. Node bytes retain their original 32-bit addresses. Every Store
//! has an independent namespace, shared by all its published snapshots.
//! Only edges reachable from the requested roots are serialized. Addresses
//! are written children first, so the decoder rejects cycles in one pass.
use super::{Entry, Object, Store};
use crate::heap::Blob;
use crate::radix_type_ids::{kind_of, RadixKind, LEAF_PAGE};
use crate::{AllocHeader, HeaderType, PtrAddress, Snapshot, Tree, NULL_PTR_ADDRESS};
use sha2::{Digest, Sha256};
use std::cell::Cell;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

type Result<T> = std::result::Result<T, String>;

// Bound all resident metadata independently of the size of the backing file.
// The slot limit also applies to gaps in the local object address space.
pub const MAX_BYTES: usize = 64 << 20;
const MAX_SLOTS: usize = 4 << 20;
const MAX_HEIGHT: u16 = 1040;
const MAX_TREES: usize = 1 << 19;

pub fn digest(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

pub(super) fn keys(obj: Object<'_>) -> crate::Result<u16> {
    if obj.header_type() != LEAF_PAGE {
        return Ok(0);
    }
    Ok(crate::leaf_page::LeafPage::new(obj.bytes())?.num_keys() as u16)
}

pub struct Input<'a>(pub &'a [u8]);
impl<'a> Input<'a> {
    pub fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        let (front, rest) = self
            .0
            .split_at_checked(n)
            .ok_or("Truncated root directory")?;
        self.0 = rest;
        Ok(front)
    }
    pub fn word(&mut self) -> Result<u32> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }
    fn offset(&mut self) -> Result<u64> {
        Ok(u64::from_le_bytes(self.take(8)?.try_into().unwrap()))
    }
}

pub fn word(out: &mut Vec<u8>, n: u32) {
    out.extend_from_slice(&n.to_le_bytes())
}

/// Append a list of (namespace, root) pairs followed by the object tables.
/// Pointer identity is used to group stores in memory only. The wire IDs
/// are assigned by first occurrence, independent of process addresses.
pub fn encode(out: &mut Vec<u8>, trees: &[Tree]) -> Result<()> {
    if trees.len() > MAX_TREES {
        return Err("Too many radix roots".into());
    }
    let mut ids = BTreeMap::new();
    let mut groups: Vec<(&Mutex<Store>, BTreeSet<PtrAddress>)> = Vec::new();
    for Tree(s) in trees {
        if s.root.is_null() {
            word(out, 0);
        } else {
            let id = *ids.entry(Arc::as_ptr(&s.store)).or_insert_with(|| {
                groups.push((&s.store, BTreeSet::new()));
                groups.len()
            });
            groups[id - 1].1.insert(s.root);
            word(out, id as u32);
        }
        word(out, s.root.0);
    }
    let mut budget = MAX_SLOTS;
    for (mutex, roots) in groups {
        let store = mutex.lock().map_err(|_| "Radix store poisoned")?;
        let mut done = BTreeSet::new();
        let count = out.len();
        word(out, 0);
        let mut slots = 0;
        for root in roots {
            let mut stack = vec![(root, false)];
            while let Some((addr, visited)) = stack.pop() {
                if done.contains(&addr) {
                    continue;
                }
                let obj = store.entry(addr).map_err(|e| e.to_string())?;
                if !visited {
                    stack.push((addr, true));
                    stack.extend(obj.children.iter().rev().map(|c| (*c, false)));
                    continue;
                }
                slots = slots.max(addr.0 as usize + 1);
                if slots > budget || out.len() + 20 + obj.children.len() * 4 > MAX_BYTES {
                    return Err("Radix directory too large".into());
                }
                done.insert(addr);
                let (offset, len) = obj.blob.location();
                let n = u16::try_from(obj.children.len()).map_err(|_| "Too many radix children")?;
                word(out, addr.0);
                out.extend_from_slice(&offset.to_le_bytes());
                word(out, AllocHeader::pack_size_type(len as u32, obj.ty.0));
                word(out, n as u32 | (obj.keys as u32) << 16);
                for child in &obj.children {
                    word(out, child.0);
                }
            }
        }
        budget -= slots;
        out[count..count + 4].copy_from_slice(&(done.len() as u32).to_le_bytes());
    }
    if out.len() > MAX_BYTES {
        return Err("Radix directory too large".into());
    }
    Ok(())
}

struct Node {
    refs: u32,
    ty: HeaderType,
    keys: u16,
    height: u16,
    total: u32,
    children: Box<[PtrAddress]>,
}

fn router(ty: HeaderType) -> bool {
    kind_of(ty)
        .and_then(crate::radix_nodes_mut::Tier::of)
        .is_some()
}

fn shape(ty: HeaderType, size: usize, keys: u16, n: usize) -> bool {
    use RadixKind::*;
    if size == 0
        || size > super::FRESH_ALLOCATION_CAPACITY as usize
        || size % 128 != 0
        || (ty != LEAF_PAGE && keys != 0)
    {
        return false;
    }
    match kind_of(ty) {
        Some(Page) => {
            size == crate::leaf_page_mut::PAGE_BYTES
                && n <= keys as usize
                && keys as usize <= size / 3
        }
        Some(KeyVal) => 29 + n * 8 <= size,
        Some(ValueChunk) => n == 0,
        Some(k) => crate::radix_nodes_mut::Tier::of(k)
            .is_some_and(|t| t.alloc_size() == size && (1..=257).contains(&n)),
        None => false,
    }
}

fn link(parent: HeaderType, child: HeaderType) -> bool {
    match kind_of(parent) {
        Some(RadixKind::Page) => child == crate::radix_type_ids::KEY_VAL,
        Some(RadixKind::KeyVal) => child == crate::radix_type_ids::VALUE_CHUNK,
        _ => router(parent) && (child == LEAF_PAGE || router(child)),
    }
}

/// Validate the complete directory before touching the heap. Recompute all
/// references from edges and selected roots, excluding transient owners in
/// the previous instance. The caller supplies each root's exact row count.
pub fn decode(mut input: Input<'_>, counts: &[u32]) -> Result<Vec<Tree>> {
    if input.0.len() > MAX_BYTES || counts.len() > MAX_TREES || counts.len() > input.0.len() / 8 {
        return Err("Invalid radix directory size".into());
    }
    let mut pairs = Vec::with_capacity(counts.len());
    let mut groups = Vec::<BTreeMap<PtrAddress, u32>>::new();
    for &count in counts {
        let id = input.word()? as usize;
        let addr = PtrAddress(input.word()?);
        if id == 0 {
            if addr != NULL_PTR_ADDRESS || count != 0 {
                return Err("Invalid empty radix root".into());
            }
        } else {
            if id > groups.len() + 1 || addr.is_reserved() || count == 0 {
                return Err("Invalid radix namespace or root".into());
            }
            if id > groups.len() {
                groups.push(BTreeMap::new());
            }
            if groups[id - 1]
                .insert(addr, count)
                .is_some_and(|v| v != count)
            {
                return Err("Conflicting snapshot lengths".into());
            }
        }
        pairs.push((id, addr));
    }

    let mut budget = MAX_SLOTS;
    let mut extents = Vec::new();
    let mut tables = Vec::new();
    for (id, roots) in groups.iter().enumerate() {
        let count = input.word()? as usize;
        if count < roots.len() || count > budget || count > input.0.len() / 20 {
            return Err("Invalid radix object count".into());
        }
        let mut nodes = BTreeMap::<PtrAddress, Node>::new();
        let mut slots = 0;
        for _ in 0..count {
            let addr = PtrAddress(input.word()?);
            let at = input.offset()?;
            let size_type = input.word()?;
            let size = (size_type & ((1 << 25) - 1)) as usize;
            let ty = HeaderType((size_type >> 25) as u8);
            let meta = input.word()?;
            let n = meta as u16 as usize;
            let keys = (meta >> 16) as u16;
            if addr.0 as usize >= budget
                || at % 128 != 0
                || at > (32u64 << 40) - size as u64
                || !shape(ty, size, keys, n)
                || n > input.0.len() / 4
                || nodes.contains_key(&addr)
            {
                return Err("Invalid radix object descriptor".into());
            }
            slots = slots.max(addr.0 as usize + 1);
            let mut node = Node {
                refs: 0,
                ty,
                keys,
                height: 1,
                total: keys as u32,
                children: Box::default(),
            };
            let mut children = Vec::with_capacity(n);
            for _ in 0..n {
                let child = PtrAddress(input.word()?);
                let target = nodes
                    .get_mut(&child)
                    .ok_or("Forward or missing radix child")?;
                if !link(ty, target.ty) || target.height >= MAX_HEIGHT {
                    return Err("Invalid radix child type or depth".into());
                }
                target.refs = target.refs.checked_add(1).ok_or("Too many references")?;
                node.total = node
                    .total
                    .checked_add(target.total)
                    .ok_or("Too many rows")?;
                node.height = node.height.max(target.height + 1);
                children.push(child);
            }
            node.children = children.into_boxed_slice();
            if let Some(&total) = roots.get(&addr) {
                if node.total != total || !(ty == LEAF_PAGE || router(ty)) {
                    return Err("Radix root type or row count mismatch".into());
                }
                node.refs += 1;
            }
            extents.push((at, size, id, addr));
            nodes.insert(addr, node);
        }
        if roots.keys().any(|k| !nodes.contains_key(k)) || nodes.values().any(|node| node.refs == 0)
        {
            return Err("Missing root or unreachable radix node".into());
        }
        budget -= slots;
        tables.push((nodes, slots));
    }
    if !input.0.is_empty() {
        return Err("Trailing radix data".into());
    }
    extents.sort_unstable();
    let mut end = 0;
    for &(at, size, _, _) in &extents {
        if at < end {
            return Err("Overlapping radix extents".into());
        }
        end = at + size as u64;
    }

    let mut stores = Vec::with_capacity(tables.len());
    for (_, slots) in &tables {
        let mut store = Store::default();
        store
            .entries
            .try_reserve_exact(*slots)
            .map_err(|_| "Radix directory allocation failed")?;
        store.entries.resize_with(*slots, || None);
        stores.push(store);
    }
    for (at, size, id, addr) in extents {
        let node = tables[id].0.remove(&addr).ok_or("Missing extent owner")?;
        stores[id].entries[addr.0 as usize] = Some(Entry {
            ty: node.ty,
            keys: node.keys,
            cold: Cell::new(true),
            refs: node.refs,
            children: node.children,
            blob: Blob::reopen(at, size)?,
        });
    }
    let mut roots = BTreeMap::new();
    for (id, mut store) in stores.into_iter().enumerate() {
        store.free.extend(
            store
                .entries
                .iter()
                .enumerate()
                .rev()
                .filter_map(|(i, e)| e.is_none().then_some(PtrAddress(i as u32))),
        );
        let store = Arc::new(Mutex::new(store));
        for &addr in groups[id].keys() {
            roots.insert(
                (id + 1, addr),
                Tree(Arc::new(Snapshot {
                    store: store.clone(),
                    root: addr,
                })),
            );
        }
    }
    pairs
        .into_iter()
        .map(|pair| {
            if pair.0 == 0 {
                Ok(Tree::default())
            } else {
                roots
                    .get(&pair)
                    .cloned()
                    .ok_or_else(|| "Missing radix snapshot".into())
            }
        })
        .collect()
}
