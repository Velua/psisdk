use crate::{heap, radix_engine, radix_type_ids::RadixKind, Tree};
use std::collections::BTreeMap;
use std::ops::Bound::{Excluded, Included, Unbounded};

fn empty() -> Tree {
    fn send_sync<T: Send + Sync>() {}
    send_sync::<Tree>();
    if !heap::enabled() {
        heap::enable(16_384, 1 << 20).unwrap();
    }
    Tree::default()
}

#[test]
fn strict_seek_boundaries_and_maximum_keys() {
    let mut tree = empty();
    for op in 0..4 {
        assert_eq!(tree.seek(b"", op).unwrap(), None);
    }
    assert!(tree.seek(b"", 4).is_err());
    let max = vec![255; 1024];
    let keys: &[&[u8]] = &[b"", b"\0", b"\0\xff", b"\xff", &max];
    for k in keys {
        tree.put(k, k).unwrap();
    }
    let over = vec![255; 1025];
    assert!(tree.put(&over, b"").is_err());
    tree.remove(&over).unwrap();
    assert_eq!(tree.get(&over).unwrap(), None);
    assert_eq!(tree.seek(&over, 2).unwrap().unwrap(), max);
    for (i, k) in keys.iter().enumerate() {
        assert_eq!(tree.get(k).unwrap().as_deref(), Some(*k));
        assert!(tree.contains(k).unwrap());
        assert_eq!(tree.seek(k, 0).unwrap().as_deref(), Some(*k));
        assert_eq!(
            tree.seek(k, 1).unwrap().as_deref(),
            keys.get(i + 1).copied()
        );
        assert_eq!(
            tree.seek(k, 2).unwrap().as_deref(),
            keys.get(i.wrapping_sub(1)).copied()
        );
        assert_eq!(tree.seek(k, 3).unwrap().as_deref(), Some(max.as_slice()));
    }
}

type Model = BTreeMap<Vec<u8>, Vec<u8>>;

fn check(tree: &Tree, model: &Model, key: &[u8]) {
    assert_eq!(tree.contains(key).unwrap(), model.contains_key(key));
    assert_eq!(tree.get(key).unwrap().as_ref(), model.get(key));
    let expected = [
        model.range::<[u8], _>((Included(key), Unbounded)).next(),
        model.range::<[u8], _>((Excluded(key), Unbounded)).next(),
        model
            .range::<[u8], _>((Unbounded, Excluded(key)))
            .next_back(),
        model.last_key_value(),
    ];
    for (op, item) in expected.into_iter().enumerate() {
        assert_eq!(
            tree.seek(key, op as u8).unwrap().as_ref(),
            item.map(|(k, _)| k)
        );
    }
}

#[test]
fn native_page_splits_independent_snapshots_and_reclamation() {
    let mut tree = empty();
    let store = tree.0.store.clone();
    let mut model = Model::new();
    // Fan out over every possible branch and include external records.
    for i in 0..4096u32 {
        let k = i.to_le_bytes().to_vec();
        let value = vec![i as u8; if i % 11 == 0 { 1600 } else { 171 }];
        tree.put(&k, &value).unwrap();
        model.insert(k, value);
    }
    let stats = tree
        .with_session(|ses| radix_engine::Tree::new(ses.reader(), tree.0.root).stats())
        .unwrap();
    assert!(stats.count(RadixKind::Page) > 1);
    assert!(stats.count(RadixKind::KeyVal) > 1);
    assert!(stats.max_depth > 0);
    assert_eq!(stats.keys, model.len() as u64);

    let frozen = tree.clone();
    let mut branch = frozen.clone();
    branch.put(b"branch", b"only here").unwrap();
    branch.remove(&0u32.to_le_bytes()).unwrap();
    assert_eq!(branch.get(b"branch").unwrap().unwrap(), b"only here");
    assert!(!branch.contains(&0u32.to_le_bytes()).unwrap());
    assert!(!frozen.contains(b"branch").unwrap());

    let mut changed = model.clone();
    for i in (0..4096u32).step_by(3) {
        let key = i.to_le_bytes();
        if i % 2 == 0 {
            tree.remove(&key).unwrap();
            changed.remove(key.as_slice());
        } else {
            tree.put(&key, b"new").unwrap();
            changed.insert(key.to_vec(), b"new".to_vec());
        }
    }
    for i in (0..5000u32).step_by(5) {
        let key = i.to_le_bytes();
        check(&tree, &changed, &key);
        check(&frozen, &model, &key);
    }
    for key in changed.keys() {
        tree.remove(key).unwrap();
    }
    assert!(tree.is_empty());
    assert_eq!(tree.seek(b"", 3).unwrap(), None);
    drop(branch);
    check(&frozen, &model, &0u32.to_le_bytes());
    drop(frozen);
    store.lock().unwrap().assert_reclaimed();
}

#[test]
fn owned_reads_survive_overwrites_eviction_and_tree_drop() {
    let mut tree = empty();
    let original: Vec<u8> = (0..(128 << 10)).map(|i| (i % 251) as u8).collect();
    tree.put(b"first", &original).unwrap();
    let key: Vec<u8> = tree.seek(b"", 0).unwrap().unwrap();
    let bytes: Vec<u8> = tree.get(&key).unwrap().unwrap();
    tree.put(&key, b"replacement").unwrap();
    for i in 0..48 {
        tree.put(&[i], &vec![i; 128 << 10]).unwrap();
    }
    assert!(heap::stats(false).unwrap().evictions > 0);
    assert_eq!(tree.get(&key).unwrap().unwrap(), b"replacement");
    drop(tree);
    assert_eq!(key, b"first");
    assert_eq!(bytes, original);
}

#[test]
fn root_directory_rejects_bad_links_before_claiming_extents() {
    use crate::image::{decode, encode, Input};
    let mut tree = empty();
    tree.put(b"k", &[13; 512]).unwrap();
    let mut image = vec![];
    encode(&mut image, &[tree.clone(), tree.clone()]).unwrap();
    // Two identical root references. The external value and page each
    // appear only once. A second image with only one reference loses 8 B.
    let mut single = vec![];
    encode(&mut single, &[tree]).unwrap();
    assert_eq!(image.len(), single.len() + 8);
    assert_eq!(image.len(), 16 + 4 + 20 + 20 + 4);
    let check = |bytes: &[u8], reason: &str| {
        let err = decode(Input(bytes), &[1, 1]).unwrap_err();
        assert!(err.contains(reason), "{err}");
    };
    for n in 0..image.len() {
        assert!(decode(Input(&image[..n]), &[1, 1]).is_err());
    }
    assert!(decode(Input(&image), &[1, 2])
        .unwrap_err()
        .contains("Conflicting"));
    let mut bad = image.clone();
    bad[0..4].copy_from_slice(&3u32.to_le_bytes());
    check(&bad, "namespace");
    bad.clone_from(&image);
    bad[44..52].copy_from_slice(&image[24..32]);
    check(&bad, "Overlapping");
    bad.clone_from(&image);
    bad[60..64].copy_from_slice(&image[40..44]);
    check(&bad, "Forward");
    bad.clone_from(&image);
    bad[56..60].copy_from_slice(&(1u32 << 16).to_le_bytes());
    bad.truncate(60);
    check(&bad, "unreachable");
    bad.clone_from(&image);
    bad[20..24].copy_from_slice(&u32::MAX.to_le_bytes());
    check(&bad, "descriptor");
    bad.clone_from(&image);
    bad[40..44].copy_from_slice(&image[20..24]);
    check(&bad, "descriptor");
    bad.clone_from(&image);
    bad.push(0);
    check(&bad, "Trailing");
}

#[test]
fn extent_reopen_handles_reverse_order_and_rejects_aliases() {
    use crate::heap::Blob;
    let _ = empty();
    let (pages, extents) = {
        let blobs = [128, 49152, 256, 16384].map(|n| Blob::new(&vec![(n / 128) as u8; n]).unwrap());
        let pages = heap::save_metadata().unwrap();
        (pages, blobs.map(|b| b.location()))
    };
    let hints = heap::load_metadata(&pages).unwrap();
    let before = heap::stats(false).unwrap();
    let mut held = vec![];
    // Reserve the highest address first. Lower offsets must subsequently
    // carve holes out of the free extent, including a cross-page object.
    for i in [3, 0, 2, 1] {
        let (at, len) = extents[i];
        let b = Blob::reopen(at, len).unwrap();
        assert!(Blob::reopen(at, len).is_err());
        assert!(Blob::reopen(at + 1, len).is_err());
        if len > 128 {
            assert!(Blob::reopen(at + 128, len - 128).is_err());
        }
        held.push(b);
    }
    assert!(Blob::reopen(1 << 30, 128).is_err());
    assert!(Blob::reopen(u64::MAX - 127, 128).is_err());
    let after = heap::stats(false).unwrap();
    assert_eq!((after.reads, after.writes), (before.reads, before.writes));
    assert_eq!(after.objects, 4);
    heap::finish_reopen(&hints).unwrap();
    for blob in held {
        let (_, len) = blob.location();
        assert_eq!(blob.read().unwrap(), vec![(len / 128) as u8; len]);
    }
    let end = heap::stats(false).unwrap();
    assert_eq!((end.live_bytes, end.objects), (0, 0));
}
