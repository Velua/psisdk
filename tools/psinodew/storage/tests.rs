use super::*;

fn database() -> Database {
    Database::open(
        Path::new(""),
        &DatabaseConfig::with_sizes(32 << 20),
        OpenMode::Temporary,
    )
    .unwrap()
}

#[test]
fn linked_revisions_survive_compaction_and_rollback() -> Result<()> {
    let db = database();
    let writer = db.start_write_session();
    let mut revision = SharedRoot::null();
    let mut data = Delta::new();
    for n in 0..1000u32 {
        data.put(&n.to_be_bytes(), &n.to_le_bytes())?;
    }
    writer.apply(&mut revision, &data, None)?;
    writer.edit_top_root(false, |root| writer.upsert_tree(root, b"first", &revision))?;
    writer.remove_range(&mut revision, &0u32.to_be_bytes(), &998u32.to_be_bytes())?;
    assert!(writer.is_empty(&revision, b"", &998u32.to_be_bytes())?);
    assert!(writer.get(&revision, &998u32.to_be_bytes())?.is_some());
    let failed = writer.edit_top_root(false, |root| {
        writer.remove(root, b"first")?;
        writer.upsert_tree(root, b"next", &revision)?;
        Err::<(), _>(Error::runtime("abandon"))
    });
    assert!(failed.is_err());
    let top = writer.get_top_root()?;
    assert!(writer.get_tree(&top, b"next")?.is_none());
    let first = writer.get_tree(&top, b"first")?.unwrap();
    assert_eq!(
        writer.get(&first, &12u32.to_be_bytes())?,
        Some(12u32.to_le_bytes().to_vec())
    );
    writer.remove_range(&mut revision, b"", b"")?;
    writer.upsert_tree(&mut revision, b"empty", &SharedRoot::null())?;
    assert!(writer.get_tree(&revision, b"empty")?.unwrap().is_null());
    assert!(writer.get_tree(&revision, b"missing")?.is_none());
    Ok(())
}

#[test]
fn views_share_reads_while_publications_are_private() -> Result<()> {
    let db = database();
    let writer = db.start_write_session();
    let mut root = SharedRoot::default();
    writer.upsert(&mut root, b"head", b"old")?;
    writer.set_top_root(root.clone())?;
    let fork = db.clone_view()?.start_write_session();
    assert!(!db.owns(&fork));
    fork.upsert(&mut root, b"head", b"new")?;
    fork.set_top_root(root.clone())?;
    assert_eq!(
        writer.get(&writer.get_top_root()?, b"head")?,
        Some(b"old".to_vec())
    );
    assert_eq!(
        fork.get(&fork.get_top_root()?, b"head")?,
        Some(b"new".to_vec())
    );
    let outside = database().start_write_session();
    assert!(outside.get(&root, b"head").is_err());
    assert!(outside.set_top_root(root.clone()).is_err());
    assert!(outside
        .upsert_tree(&mut SharedRoot::default(), b"x", &root)
        .is_err());
    Ok(())
}

#[test]
fn local_writer_holds_one_view_and_releases_on_abort() -> Result<()> {
    let db = database();
    let writer = db.start_write_session();
    let first = writer.begin_local()?.unwrap();
    assert!(writer.begin_local()?.is_none());
    let mut root = first.root();
    writer.upsert(&mut root, b"name", b"value")?;
    drop(first);
    assert!(writer.get_local_root().is_null());
    let second = writer.begin_local()?.unwrap();
    writer.commit_local(second, root)?;
    assert_eq!(
        writer.get(&writer.get_local_root(), b"name")?,
        Some(b"value".to_vec())
    );
    assert!(writer.get(&writer.get_top_root()?, b"name")?.is_none());
    Ok(())
}

#[test]
fn refuses_to_pretend_memory_is_durable() {
    let result = Database::open(
        Path::new("state"),
        &DatabaseConfig::with_sizes(32 << 20),
        OpenMode::ReadWrite,
    );
    assert!(result.is_err());
}

#[test]
fn adopted_delta_owns_its_keys_and_preserves_old_marks() -> Result<()> {
    let db = database();
    let writer = db.start_write_session();
    let mut changes = Delta::new();
    changes.put(b"row", b"first")?;
    let mark = changes.save();
    changes.put(b"row", b"second")?;
    let mut marked = SharedRoot::null();
    let mut latest = SharedRoot::null();
    writer.apply(&mut marked, &changes, Some(&mark))?;
    writer.apply(&mut latest, &changes, None)?;
    changes.put(b"row", b"third")?;
    changes.clear();
    assert_eq!(writer.get(&marked, b"row")?, Some(b"first".to_vec()));
    assert_eq!(writer.get(&latest, b"row")?, Some(b"second".to_vec()));
    changes.erase(b"row");
    changes.put(b"other", b"value")?;
    let mut fresh = SharedRoot::null();
    writer.apply(&mut fresh, &changes, None)?;
    writer.apply(&mut marked, &changes, None)?;
    assert!(writer.get(&marked, b"row")?.is_none());
    assert!(writer.get(&fresh, b"row")?.is_none());
    assert_eq!(writer.get(&fresh, b"other")?, Some(b"value".to_vec()));
    assert_eq!(writer.get(&latest, b"row")?, Some(b"second".to_vec()));
    Ok(())
}

#[test]
fn webtri_storage_contract() -> Result<()> {
    pager::enable(65536, 1 << 20).map_err(Error::runtime)?;
    linked_revisions_survive_compaction_and_rollback()?;
    adopted_delta_owns_its_keys_and_preserves_old_marks()?;
    pager::check().map_err(Error::runtime)?;
    assert_eq!(pager::stats(false).unwrap().live_bytes, 0);
    Ok(())
}

#[test]
fn paged_compaction_shares_surviving_external_values() -> Result<()> {
    pager::enable(16384, 1 << 20).map_err(Error::runtime)?;
    let db = database();
    let writer = db.start_write_session();
    let mut root = SharedRoot::null();
    for n in 0..300u32 {
        writer.upsert(&mut root, &n.to_be_bytes(), b"delete")?;
    }
    let large = vec![42u8; 768 << 10];
    writer.upsert(&mut root, b"keep", &large)?;
    let old = root.clone();
    let before = pager::stats(false).map_err(Error::runtime)?;
    writer.remove_range(&mut root, b"", b"keep")?;
    let after = pager::stats(false).map_err(Error::runtime)?;
    // Copying the surviving record into another tree would exceed this
    // cache and keep the duplicate alive alongside the old snapshot.
    assert!(after.live_bytes < before.live_bytes + large.len() as u64);
    assert_eq!(after.writes, before.writes);
    let tree = &root.0.as_ref().unwrap().tree;
    assert_eq!((tree.rows.size(), tree.removed), (1, 0));
    assert!(writer.get(&root, &0u32.to_be_bytes())?.is_none());
    assert_eq!(writer.get(&old, &0u32.to_be_bytes())?.unwrap(), b"delete");
    assert_eq!(writer.get(&root, b"keep")?.unwrap(), large);
    assert_eq!(writer.get(&old, b"keep")?.unwrap(), large);
    pager::check().map_err(Error::runtime)
}

#[test]
fn invalid_directories_leave_current_head_untouched() -> Result<()> {
    pager::enable(16384, 1 << 20).map_err(Error::runtime)?;
    let db = database();
    let writer = db.start_write_session();
    let mut child = SharedRoot::null();
    writer.upsert(&mut child, b"key", b"value")?;
    writer.edit_top_root(false, |r| writer.upsert_tree(r, b"child", &child))?;
    let prior = writer.get_top_root()?;
    let bytes = db.encode_roots().map_err(Error::runtime)?;
    let mut bad = bytes.clone();
    bad[0] ^= 1;
    assert!(db.restore_roots(&bad).unwrap_err().contains("digest"));
    let start = 8 + IDENTITY.len();
    let rejecting = |at: usize, value: u32, reason: &str| {
        // Give malformed metadata a valid outer checksum to exercise the
        // directory parser independently of its digest check.
        let mut bad = bytes.clone();
        bad[at..at + 4].copy_from_slice(&value.to_le_bytes());
        let end = bad.len() - 32;
        let digest = webtri::image::digest(&bad[..end]);
        bad[end..].copy_from_slice(&digest);
        let err = db.restore_roots(&bad).unwrap_err();
        assert!(err.contains(reason), "{err}");
    };
    rejecting(start, 0, "slot");
    rejecting(start + 12, u32::MAX, "count");
    rejecting(start + 16 + 12 + 12, u32::MAX, "key");
    rejecting(start + 16 + 12 + 12 + 4 + 5, 2, "forward");
    rejecting(start + 16 + 12 + 12 + 4 + 5, 0, "Unreachable");
    assert!(writer.get_top_root()?.ptr_eq(&prior));
    assert_eq!(db.encode_roots().map_err(Error::runtime)?, bytes);
    Ok(())
}

#[test]
fn reopen_root_graph_without_reading_pages() -> Result<()> {
    pager::enable(16384, 1 << 20).map_err(Error::runtime)?;
    let (image, pages, expected) = {
        let db = database();
        let writer = db.start_write_session();
        let mut source = SharedRoot::null();
        // The insertion order differs from key order. The directory must
        // resolve both previous and newly allocated, nonsequential slots.
        for i in 0..1200u32 {
            let n = i * 853 % 1200;
            writer.upsert(&mut source, &n.to_be_bytes(), &[n as u8; 1024])?;
        }
        let prior = source.clone();
        writer.set_head_cache(&prior)?;
        writer.remove(&mut source, &12u32.to_be_bytes())?;
        writer.upsert(&mut source, &33u32.to_be_bytes(), b"updated")?;
        writer.commit_local(writer.begin_local()?.unwrap(), source.clone())?;
        writer.edit_top_root(false, |root| {
            writer.upsert_tree(root, b"before", &prior)?;
            writer.upsert_tree(root, b"after", &source)?;
            writer.upsert_tree(root, b"null", &SharedRoot::null())?;
            writer.upsert_roots(
                root,
                b"list",
                &[prior.clone(), SharedRoot::null(), source.clone()],
            )
        })?;
        let expected = pager::stats(false).map_err(Error::runtime)?;
        // A private fork shares this store but must not become a durable
        // owner. Its exclusively occupied pages should be discarded too.
        let mut fork = source.clone();
        writer.upsert(&mut fork, b"unselected", &vec![1; 128 << 10])?;
        let before = pager::stats(false).map_err(Error::runtime)?;
        let image = db.encode_roots().map_err(Error::runtime)?;
        assert_eq!(
            pager::stats(false).map_err(Error::runtime)?.reads,
            before.reads
        );
        let pages = pager::save_metadata().map_err(Error::runtime)?;
        (image, pages, expected)
    };
    assert_eq!(pager::stats(false).map_err(Error::runtime)?.objects, 0);
    let hints = pager::load_metadata(&pages).map_err(Error::runtime)?;
    let before = pager::stats(false).map_err(Error::runtime)?;
    stage_open(image.clone()).map_err(Error::runtime)?;
    assert!(stage_open(image.clone()).is_err());
    {
        let db = database();
        let restored = pager::stats(false).map_err(Error::runtime)?;
        assert_eq!(
            (restored.reads, restored.writes),
            (before.reads, before.writes)
        );
        assert_eq!(
            (restored.objects, restored.live_bytes),
            (expected.objects, expected.live_bytes)
        );
        assert_eq!(db.encode_roots().map_err(Error::runtime)?, image);
        let warmed = pager::finish_reopen(&hints).map_err(Error::runtime)?;
        assert!(warmed <= hints.len());
        let w = db.start_write_session();
        let top = w.get_top_root()?;
        let head = w.get_head_cache()?;
        let local = w.get_local_root();
        assert!(head.ptr_eq(&w.get_tree(&top, b"before")?.unwrap()));
        assert!(local.ptr_eq(&w.get_tree(&top, b"after")?.unwrap()));
        assert!(w.get_tree(&top, b"null")?.unwrap().is_null());
        let mut list = Vec::new();
        assert!(w.get_into(&top, b"list", None, Some(&mut list))?);
        assert!(
            list.len() == 3 && list[0].ptr_eq(&head) && list[1].is_null() && list[2].ptr_eq(&local)
        );
        for i in 0..1200u32 {
            let key = i.to_be_bytes();
            let old = Some(vec![i as u8; 1024]);
            assert_eq!(w.get(&head, &key)?, old);
            let now = match i {
                12 => None,
                33 => Some(b"updated".to_vec()),
                _ => old,
            };
            assert_eq!(w.get(&local, &key)?, now);
        }
        let mut branch = local.clone();
        w.upsert(&mut branch, &12u32.to_be_bytes(), b"again")?;
        assert!(w.get(&local, &12u32.to_be_bytes())?.is_none());
        assert_eq!(w.get(&branch, &12u32.to_be_bytes())?.unwrap(), b"again");
        assert_eq!(db.encode_roots().map_err(Error::runtime)?, image);
        // The original directory has already been consumed.
        assert!(database().start_read_session().get_head_cache()?.is_null());
    }
    pager::check().map_err(Error::runtime)?;
    let end = pager::stats(false).map_err(Error::runtime)?;
    assert_eq!((end.objects, end.live_bytes), (0, 0));
    Ok(())
}
