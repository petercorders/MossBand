use super::*;
use crate::workspace::tests::{fixture_git, Fixture};
use std::{
    cell::Cell,
    fs as disk, io,
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
};

thread_local! {
    pub(super) static FAIL_CLEAR_SYNC: Cell<bool> = const { Cell::new(false) };
}

#[test]
fn a_failed_discard_after_destroy_is_listed_on_the_next_launch() {
    let lab = Lab::new();
    let opened = lab.open();
    lab.write(&opened, 1, "draft to discard").unwrap();
    lab.drafts
        .schedule_close(&lab.data, &[stamp(&opened, 2)])
        .unwrap();
    let folder = lab.data.join(FOLDER);
    disk::set_permissions(&folder, disk::Permissions::from_mode(0o500)).unwrap();
    lab.drafts.window_closed(&lab.data);
    disk::set_permissions(&folder, disk::Permissions::from_mode(0o700)).unwrap();
    let reopened = Drafts::default();
    let offers = reopened.list(&lab.data, true).unwrap();
    assert!(offers.discard_incomplete);
    assert_eq!(offers.entries.len(), 1);
    let remaining = &offers.entries[0];
    reopened
        .discard(&lab.data, &remaining.id, &remaining.revision)
        .unwrap();
    assert!(!reopened.list(&lab.data, true).unwrap().discard_incomplete);
    assert!(!reopened.waiting(&lab.data));
}

#[test]
fn drafts_stay_within_reach_while_the_app_starts_a_process() {
    let lab = Lab::new();
    let opened = lab.open();
    lab.write(&opened, 1, "first").unwrap();

    let started = recovery::tests::Starting::at_next_lock();
    lab.write(&opened, 2, "second").unwrap();
    assert!(started.borrow().is_some());
    lab.write(&opened, 3, "third").unwrap();
    assert!(!lab.drafts.waiting(&lab.data));
    let offer = lab.offer();
    assert_eq!(lab.record(&offer).text, "third");
    lab.drafts
        .saved(&lab.data, stamp(&opened, 4), &opened.disk.version, "next")
        .unwrap();
    assert!(lab
        .drafts
        .list(&lab.data, false)
        .unwrap()
        .entries
        .is_empty());
}

#[test]
fn resolving_a_failed_discard_keeps_the_other_draft() {
    let lab = Lab::new();
    let other = lab.open();
    lab.write(&other, 1, "keep this").unwrap();
    disk::write(lab.root.join("discard.txt"), "original").unwrap();
    let target = lab
        .drafts
        .open(&lab.data, Root::fixture(&lab.root), "discard.txt", None)
        .unwrap();
    lab.write(&target, 1, "remove this").unwrap();
    lab.drafts
        .schedule_close(&lab.data, &[stamp(&target, 2)])
        .unwrap();
    assert!(!lab.drafts.list(&lab.data, true).unwrap().discard_incomplete);

    let folder = lab.data.join(FOLDER);
    disk::set_permissions(&folder, disk::Permissions::from_mode(0o500)).unwrap();
    lab.drafts.window_closed(&lab.data);
    disk::set_permissions(&folder, disk::Permissions::from_mode(0o700)).unwrap();

    let reopened = Drafts::default();
    let offers = reopened.list(&lab.data, true).unwrap();
    assert!(offers.discard_incomplete);
    let pending = offers
        .entries
        .iter()
        .find(|draft| draft.original.ends_with("discard.txt"))
        .unwrap();
    reopened
        .discard(&lab.data, &pending.id, &pending.revision)
        .unwrap();
    let offers = reopened.list(&lab.data, true).unwrap();
    assert!(!offers.discard_incomplete);
    assert_eq!(offers.entries.len(), 1);
    assert_eq!(
        reopened
            .load(
                &lab.data,
                &offers.entries[0].id,
                &offers.entries[0].revision
            )
            .unwrap()
            .text,
        "keep this"
    );
}

#[test]
fn a_later_close_does_not_clear_an_unresolved_discard() {
    let lab = Lab::new();
    let first = lab.open();
    lab.write(&first, 1, "still here").unwrap();
    lab.drafts
        .schedule_close(&lab.data, &[stamp(&first, 2)])
        .unwrap();
    let folder = lab.data.join(FOLDER);
    disk::set_permissions(&folder, disk::Permissions::from_mode(0o500)).unwrap();
    lab.drafts.window_closed(&lab.data);
    disk::set_permissions(&folder, disk::Permissions::from_mode(0o700)).unwrap();

    let reopened = Drafts::default();
    disk::write(lab.root.join("second.txt"), "original").unwrap();
    let second = reopened
        .open(&lab.data, Root::fixture(&lab.root), "second.txt", None)
        .unwrap();
    reopened
        .write(
            &lab.data,
            stamp(&second, 1),
            &second.disk.version,
            "discard this",
        )
        .unwrap();
    reopened
        .schedule_close(&lab.data, &[stamp(&second, 2)])
        .unwrap();
    reopened.cancel_close(&lab.data).unwrap();
    assert!(reopened.list(&lab.data, true).unwrap().discard_incomplete);
    reopened
        .schedule_close(&lab.data, &[stamp(&second, 3)])
        .unwrap();
    reopened.window_closed(&lab.data);
    let pending = Drafts::default().list(&lab.data, true).unwrap();
    assert!(pending.discard_incomplete);
    assert_eq!(pending.entries.len(), 1);
    assert!(pending.entries[0].original.ends_with("file.txt"));
}

#[test]
fn a_saved_draft_with_failed_cleanup_is_visible_and_can_be_removed() {
    let lab = Lab::new();
    let opened = lab.open();
    lab.write(&opened, 1, "now saved").unwrap();
    let folder = lab.data.join(FOLDER);
    disk::set_permissions(&folder, disk::Permissions::from_mode(0o500)).unwrap();
    let result = lab
        .drafts
        .saved(&lab.data, stamp(&opened, 2), &opened.disk.version, "saved");
    disk::set_permissions(&folder, disk::Permissions::from_mode(0o700)).unwrap();
    assert!(result.is_err());
    assert!(lab.drafts.waiting(&lab.data));
    let offer = lab.drafts.list(&lab.data, true).unwrap().entries.remove(0);
    lab.drafts
        .discard(&lab.data, &offer.id, &offer.revision)
        .unwrap();
    assert!(!lab.drafts.waiting(&lab.data));
}

#[test]
fn an_old_discard_stamp_cannot_be_scheduled_for_close() {
    let lab = Lab::new();
    let opened = lab.open();
    lab.write(&opened, 2, "newest draft").unwrap();
    let workspace = Workspace::new(lab.data.clone(), Default::default());
    let answer = lab.drafts.dispatch(
        &workspace,
        Action::DiscardOnClose {
            stamps: vec![stamp(&opened, 1)],
        },
    );
    assert!(matches!(answer, Err(error) if error.code == Code::DraftChanged));
    lab.drafts.window_closed(&lab.data);
    assert_eq!(lab.record(&lab.offer()).text, "newest draft");
}

#[test]
fn stale_writes_cannot_replace_a_newer_checkpoint_or_a_completed_save() {
    let lab = Lab::new();
    let opened = lab.open();
    lab.write(&opened, 3, "newer").unwrap();
    lab.write(&opened, 2, "late").unwrap();
    let offer = lab.offer();
    assert_eq!(lab.record(&offer).text, "newer");
    lab.drafts
        .saved(&lab.data, stamp(&opened, 4), &opened.disk.version, "saved")
        .unwrap();
    lab.write(&opened, 4, "late after save").unwrap();
    assert!(lab
        .drafts
        .list(&lab.data, false)
        .unwrap()
        .entries
        .is_empty());

    let reopened = lab.open();
    lab.write(&reopened, 1, "new session").unwrap();
    lab.write(&opened, 8, "old session").unwrap();
    let offer = lab.offer();
    assert_eq!(lab.record(&offer).text, "new session");
}

#[test]
fn late_save_completion_preserves_a_newer_checkpoint() {
    let lab = Lab::new();
    let opened = lab.open();
    lab.write(&opened, 3, "new edits").unwrap();
    let result = lab
        .drafts
        .saved(&lab.data, stamp(&opened, 2), &opened.disk.version, "saved");
    assert_eq!(lab.record(&lab.offer()).text, "new edits");
    assert_eq!(result.unwrap_err().code, Code::DraftChanged);
}

#[test]
fn out_of_order_writes_and_discard_have_one_result() {
    let lab = Lab::new();
    let opened = lab.open();
    std::thread::scope(|threads| {
        let first = threads.spawn(|| lab.write(&opened, 1, "first").unwrap());
        let second = threads.spawn(|| lab.write(&opened, 2, "second").unwrap());
        first.join().unwrap();
        second.join().unwrap();
    });
    assert_eq!(lab.record(&lab.offer()).text, "second");
    lab.drafts
        .discard_buffer(&lab.data, stamp(&opened, 2))
        .unwrap();
    lab.write(&opened, 2, "in flight").unwrap();
    assert!(lab
        .drafts
        .list(&lab.data, false)
        .unwrap()
        .entries
        .is_empty());
}

#[test]
fn a_moved_checkout_keeps_its_draft_and_a_removed_one_leaves_a_copy() {
    let repo = Fixture::new(true);
    let primary = repo.register();
    let workspace = repo.workspace();
    let room = workspace.create(&primary.id, "draft-move").unwrap();
    let tree = workspace.resolve(&room.id).unwrap();
    let opened = Drafts::default();
    let data = workspace.data();
    let read = opened
        .open(data, Root::worktree(&tree), "readme.txt", None)
        .unwrap();
    opened
        .write(
            data,
            stamp(&read, 1),
            &read.disk.version,
            "from the old location",
        )
        .unwrap();
    let stored = opened.list(data, false).unwrap().entries.remove(0);
    let record = opened.load(data, &stored.id, &stored.revision).unwrap();
    let moved = room.path.with_extension("moved");
    fixture_git(
        &repo.repo,
        &[
            "worktree",
            "move",
            room.path.to_str().unwrap(),
            moved.to_str().unwrap(),
        ],
    );
    workspace.snapshot(true).unwrap();
    let tree = workspace.resolve_checkout(&record.target.checkout).unwrap();
    assert_eq!(tree.path, moved);
    assert_eq!(
        opened
            .open(data, Root::worktree(&tree), "readme.txt", None)
            .unwrap()
            .offer
            .unwrap()
            .id,
        stored.id
    );

    fixture_git(&repo.repo, &["worktree", "remove", moved.to_str().unwrap()]);
    workspace.snapshot(true).unwrap();
    assert!(workspace.resolve_checkout(&record.target.checkout).is_err());
    assert_eq!(
        opened
            .load(data, &stored.id, &stored.revision)
            .unwrap()
            .text,
        "from the old location"
    );
    fixture_git(
        &repo.repo,
        &["worktree", "add", room.path.to_str().unwrap(), "draft-move"],
    );
    workspace.snapshot(true).unwrap();
    assert!(workspace.resolve_checkout(&record.target.checkout).is_err());
    let new_path = workspace
        .snapshot(false)
        .unwrap()
        .rooms
        .into_iter()
        .find(|one| one.path == room.path)
        .unwrap();
    let tree = workspace.resolve(&new_path.id).unwrap();
    assert!(opened
        .open(data, Root::worktree(&tree), "readme.txt", None)
        .unwrap()
        .offer
        .is_none());
}

#[test]
fn missing_renamed_and_replaced_files_never_get_written_by_recovery() {
    let lab = Lab::new();
    let opened = lab.open();
    lab.write(&opened, 1, "draft text").unwrap();
    let offer = lab.offer();
    let root = Root::fixture(&lab.root);
    let original = lab.root.join("file.txt");
    let renamed = lab.root.join("renamed.txt");
    disk::rename(&original, &renamed).unwrap();
    assert!(lab.preview(&offer).disk.is_none());
    assert!(lab
        .drafts
        .resume(
            &lab.data,
            root,
            &offer.id,
            &offer.revision,
            &opened.disk.version,
            None,
        )
        .is_err());
    assert!(!original.exists());
    assert_eq!(disk::read_to_string(&renamed).unwrap(), "original");
    disk::remove_file(renamed).unwrap();
    assert_eq!(lab.preview(&offer).text, "draft text");
    disk::write(&original, "replacement").unwrap();
    assert!(lab
        .drafts
        .resume(
            &lab.data,
            root,
            &offer.id,
            &offer.revision,
            &opened.disk.version,
            None
        )
        .is_err());
    let preview = lab.preview(&offer);
    assert!(preview.conflict);
    let latest = preview.disk.unwrap();
    assert!(lab
        .drafts
        .resume(
            &lab.data,
            root,
            &offer.id,
            &offer.revision,
            &latest.version,
            None
        )
        .is_ok());
    assert_eq!(disk::read_to_string(original).unwrap(), "replacement");
    assert_eq!(lab.record(&offer).text, "draft text");
}

#[test]
fn losing_the_target_or_replacing_the_draft_during_review_keeps_what_is_left() {
    let lab = Lab::new();
    let opened = lab.open();
    lab.write(&opened, 1, "old draft").unwrap();
    let old = lab.offer();
    let disk_version = lab.preview(&old).disk.unwrap().version;
    disk::remove_file(lab.root.join("file.txt")).unwrap();
    let root = Root::fixture(&lab.root);
    assert!(lab
        .drafts
        .resume(&lab.data, root, &old.id, &old.revision, &disk_version, None)
        .is_err());
    assert_eq!(lab.record(&old).text, "old draft");
    lab.write(&opened, 2, "new draft").unwrap();
    assert_eq!(
        lab.drafts
            .discard(&lab.data, &old.id, &old.revision)
            .unwrap_err()
            .code,
        Code::DraftChanged
    );
    assert_eq!(lab.record(&lab.offer()).text, "new draft");
}

#[test]
fn enospc_mid_checkpoint_keeps_the_good_copy_and_a_corrupt_entry_is_isolated() {
    let lab = Lab::new();
    let opened = lab.open();
    lab.write(&opened, 1, "verified").unwrap();
    let offer = lab.offer();
    let store = Store::open(&lab.data, false, None).unwrap().unwrap();
    let error = store
        .publish(&offer.id, b"not written", |file, _| {
            file.write_all(b"partial bytes")?;
            Err(io::Error::from_raw_os_error(libc::ENOSPC))
        })
        .unwrap_err();
    assert_eq!(error.code, Code::DiskFull);
    assert!(error.value.is_none());
    assert_eq!(
        store.read(&offer.id).unwrap().unwrap().record.text,
        "verified"
    );
    let corrupt = "a".repeat(64);
    store
        .publish(&corrupt, b"damaged", File::write_all)
        .unwrap();
    let mut unknown = store.read(&offer.id).unwrap().unwrap();
    unknown.schema = SCHEMA + 1;
    unknown.record.target.path = "future.txt".into();
    unknown.checksum = Envelope::checksum(&unknown.record, unknown.previous.as_deref()).unwrap();
    let future = unknown.record.target.id();
    let bytes = serde_json::to_vec(&unknown).unwrap();
    store.publish(&future, &bytes, File::write_all).unwrap();
    assert_eq!(
        store.read(&future).err().map(Fault::from).unwrap().code,
        Code::DraftNewer
    );
    drop(store);
    let list = lab.drafts.list(&lab.data, false).unwrap();
    assert!(list.unreadable);
    assert_eq!(list.entries[0].revision, offer.revision);
    assert_eq!(
        disk::read(lab.data.join(FOLDER).join(future)).unwrap(),
        bytes
    );
    assert_eq!(
        disk::read_to_string(lab.root.join("file.txt")).unwrap(),
        "original"
    );
    assert_eq!(
        disk::metadata(lab.data.join(FOLDER))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o700
    );
    assert_eq!(
        disk::metadata(lab.data.join(FOLDER).join(&offer.id))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );
}

#[test]
fn recovers_a_complete_pending_record_only_against_its_previous_revision() {
    let lab = Lab::new();
    let opened = lab.open();
    lab.write(&opened, 1, "published").unwrap();
    let original = lab.offer();
    let mut record = lab.record(&original);
    record.text = "complete but not exchanged".into();
    let (envelope, bytes) = Envelope::encode(record, Some(original.revision)).unwrap();
    let pending = lab.data.join(FOLDER).join(PENDING);
    disk::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&pending)
        .unwrap()
        .write_all(&bytes)
        .unwrap();
    let recovered = lab.offer();
    assert_eq!(recovered.revision, envelope.checksum);
    assert!(!pending.exists());
    assert_eq!(lab.record(&recovered).text, "complete but not exchanged");

    let mut older = envelope.record;
    older.text = "stale pending write".into();
    let (_, bytes) = Envelope::encode(older, envelope.previous).unwrap();
    disk::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&pending)
        .unwrap()
        .write_all(&bytes)
        .unwrap();
    assert_eq!(lab.offer().revision, recovered.revision);
}

#[test]
fn valid_drafts_survive_limits_and_expired_ones_remain_reviewable() {
    let lab = Lab::new();
    let root = Root::fixture(&lab.root);
    let opened = lab.open();
    lab.write(&opened, 1, "first").unwrap();
    assert_eq!(
        lab.write(&opened, 2, "x\r\ny\n").unwrap_err().code,
        Code::MixedLineEndings
    );
    assert_eq!(
        lab.write(&opened, 3, &"x".repeat(MAX_BYTES + 1))
            .unwrap_err()
            .code,
        Code::FileTooLarge
    );
    let first = lab.offer();
    let mut record = lab.record(&first);
    record.written = now() - FRESH_SECONDS;
    let (_, bytes) = Envelope::encode(record, None).unwrap();
    let store = Store::open(&lab.data, false, None).unwrap().unwrap();
    store.publish(&first.id, &bytes, File::write_all).unwrap();
    drop(store);
    let old = lab.offer();
    assert!(old.expired);
    assert_eq!(lab.record(&old).text, "first");

    for index in 1..=COUNT_LIMIT {
        let path = format!("file-{index}.txt");
        disk::write(lab.root.join(&path), "original").unwrap();
        let opened = lab.drafts.open(&lab.data, root, &path, None).unwrap();
        let result = lab.write(&opened, 1, "another draft");
        if index == COUNT_LIMIT {
            assert_eq!(result.unwrap_err().code, Code::DraftLimit);
        } else {
            result.unwrap();
        }
    }
    assert_eq!(
        lab.drafts.list(&lab.data, false).unwrap().entries.len(),
        COUNT_LIMIT
    );
    assert_eq!(lab.record(&old).text, "first");
}

#[test]
fn a_failed_switch_does_not_discard_the_current_buffer() {
    let lab = Lab::new();
    let root = Root::fixture(&lab.root);
    let a = lab.open();
    lab.write(&a, 1, "first draft").unwrap();
    let first = lab.offer();
    disk::write(lab.root.join("other.txt"), "another file").unwrap();
    let b = lab.drafts.open(&lab.data, root, "other.txt", None).unwrap();
    lab.write(&b, 1, "do not lose this").unwrap();
    assert!(lab.drafts.list(&lab.data, true).unwrap().entries.is_empty());

    disk::remove_file(lab.root.join("file.txt")).unwrap();
    assert!(lab
        .drafts
        .resume(
            &lab.data,
            root,
            &first.id,
            &first.revision,
            &a.disk.version,
            Some(stamp(&b, 2))
        )
        .is_err());
    assert!(lab
        .drafts
        .open(&lab.data, root, "file.txt", Some(stamp(&b, 3)))
        .is_err());
    assert!(lab
        .drafts
        .list(&lab.data, false)
        .unwrap()
        .entries
        .into_iter()
        .any(|offer| lab.record(&offer).text == "do not lose this"));

    lab.drafts
        .schedule_close(&lab.data, &[stamp(&b, 4)])
        .unwrap();
    lab.drafts.cancel_close(&lab.data).unwrap();
    assert_eq!(lab.drafts.list(&lab.data, false).unwrap().entries.len(), 2);
    lab.drafts
        .schedule_close(&lab.data, &[stamp(&b, 5)])
        .unwrap();
    lab.drafts.window_closed(&lab.data);
    assert_eq!(lab.drafts.list(&lab.data, false).unwrap().entries.len(), 1);
    assert_eq!(lab.record(&first).text, "first draft");
}

#[test]
fn an_earlier_close_agreement_cannot_discard_a_newer_checkpoint() {
    let lab = Lab::new();
    let opened = lab.open();
    lab.write(&opened, 1, "before closing").unwrap();
    lab.drafts
        .schedule_close(&lab.data, &[stamp(&opened, 2)])
        .unwrap();
    lab.write(&opened, 3, "later checkpoint").unwrap();
    lab.drafts.window_closed(&lab.data);
    assert_eq!(lab.record(&lab.offer()).text, "later checkpoint");
}

#[test]
fn live_tickets_keep_three_drafts_and_a_save_never_cleans_up_another_file() {
    let lab = Lab::new();
    let root = Root::fixture(&lab.root);
    let first = lab.open();
    let open = |name: &str| {
        disk::write(lab.root.join(name), "original").unwrap();
        lab.drafts.open(&lab.data, root, name, None).unwrap()
    };
    let second = open("second.txt");
    let third = open("third.txt");
    lab.write(&first, 1, "first draft").unwrap();
    lab.write(&third, 1, "third draft").unwrap();
    lab.write(&second, 2, "second draft").unwrap();
    lab.write(&second, 1, "late").unwrap();
    assert!(!lab.drafts.waiting(&lab.data));
    assert!(lab.drafts.list(&lab.data, true).unwrap().entries.is_empty());
    let restarted = Drafts::default();
    let texts = || {
        restarted
            .list(&lab.data, true)
            .unwrap()
            .entries
            .iter()
            .map(|offer| {
                restarted
                    .load(&lab.data, &offer.id, &offer.revision)
                    .unwrap()
                    .text
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(texts(), ["first draft", "second draft", "third draft"]);
    lab.drafts
        .saved(&lab.data, stamp(&first, 2), &first.disk.version, "new")
        .unwrap();
    lab.write(&first, 2, "late first after save").unwrap();
    lab.drafts
        .discard_buffer(&lab.data, stamp(&third, 2))
        .unwrap();
    assert_eq!(texts(), ["second draft"]);
}

#[test]
fn close_discard_validates_and_cancels_the_whole_set() {
    let lab = Lab::new();
    let first = lab.open();
    disk::write(lab.root.join("another.txt"), "original").unwrap();
    let second = lab
        .drafts
        .open(&lab.data, Root::fixture(&lab.root), "another.txt", None)
        .unwrap();
    lab.write(&first, 1, "keep first").unwrap();
    lab.write(&second, 2, "keep second").unwrap();
    assert_eq!(
        lab.drafts
            .schedule_close(&lab.data, &[stamp(&first, 2), stamp(&second, 1)])
            .unwrap_err()
            .code,
        Code::DraftChanged
    );
    assert!(!lab.data.join(CLOSE_PENDING).exists());
    let stamps = [stamp(&first, 2), stamp(&second, 3)];
    lab.drafts.schedule_close(&lab.data, &stamps).unwrap();
    assert_eq!(ClosePending::read(&lab.data).unwrap().ids.len(), 2);
    lab.drafts.cancel_close(&lab.data).unwrap();
    assert!(!lab.data.join(CLOSE_PENDING).exists());
    assert_eq!(lab.drafts.list(&lab.data, false).unwrap().entries.len(), 2);
    lab.drafts.schedule_close(&lab.data, &stamps).unwrap();
    lab.drafts.window_closed(&lab.data);
    assert!(!lab.drafts.waiting(&lab.data));
}

#[test]
fn an_unreadable_close_marker_cannot_reenable_cancelled_discard() {
    let lab = Lab::new();
    let opened = lab.open();
    lab.write(&opened, 1, "keep this after cancel").unwrap();
    lab.drafts
        .schedule_close(&lab.data, &[stamp(&opened, 2)])
        .unwrap();
    let pending = lab.data.join(CLOSE_PENDING);
    let marker = disk::read(&pending).unwrap();
    disk::write(&pending, "invalid marker").unwrap();
    assert!(lab.drafts.cancel_close(&lab.data).is_err());
    disk::write(&pending, marker).unwrap();
    lab.drafts.window_closed(&lab.data);
    let reopened = Drafts::default();
    let offers = reopened.list(&lab.data, true).unwrap();
    assert!(offers.discard_incomplete);
    assert_eq!(
        lab.record(&offers.entries[0]).text,
        "keep this after cancel"
    );
}

#[test]
fn the_next_edit_can_checkpoint_after_a_removed_draft_fails_to_sync() {
    let lab = Lab::new();
    let opened = lab.open();
    lab.write(&opened, 1, "saved edit").unwrap();
    FAIL_CLEAR_SYNC.set(true);
    assert!(lab
        .drafts
        .saved(&lab.data, stamp(&opened, 2), &opened.disk.version, "saved")
        .is_err());
    lab.drafts
        .write(&lab.data, stamp(&opened, 3), "saved", "next edit")
        .unwrap();
    assert_eq!(lab.record(&lab.offer()).text, "next edit");
}

#[test]
fn unedited_tabs_reserve_draft_slots_and_closing_one_releases_its_slot() {
    let lab = Lab::new();
    let root = Root::fixture(&lab.root);
    let open = |index| {
        let path = format!("tab-{index}.txt");
        disk::write(lab.root.join(&path), "original").unwrap();
        lab.drafts.open(&lab.data, root, &path, None).unwrap()
    };
    let tabs: Vec<_> = (0..COUNT_LIMIT).map(open).collect();
    assert!(tabs.iter().all(|tab| tab.write_blocked.is_none()));
    let extra = open(COUNT_LIMIT);
    assert_eq!(extra.write_blocked, Some(Code::DraftLimit));
    let workspace = Workspace::new(lab.data.clone(), Default::default());
    lab.drafts
        .dispatch(
            &workspace,
            Action::CloseEditor {
                ticket: tabs[0].ticket,
            },
        )
        .unwrap();
    let extra = open(COUNT_LIMIT);
    assert!(extra.write_blocked.is_none());
    lab.write(&extra, 1, "can now be protected").unwrap();
}

#[test]
fn keeps_draft_data_outside_the_checkout() {
    let lab = Lab::new();
    let inside = lab.root.join("app-data");
    disk::create_dir(&inside).unwrap();
    let opened = lab
        .drafts
        .open(&inside, Root::fixture(&lab.root), "file.txt", None)
        .unwrap();
    assert!(opened.unavailable);
    assert_eq!(
        lab.drafts
            .write(
                &inside,
                stamp(&opened, 1),
                &opened.disk.version,
                "private draft"
            )
            .unwrap_err()
            .code,
        Code::DraftUnavailable
    );
    assert!(!inside.join(FOLDER).exists());
    let other_repo = lab.data.parent().unwrap().join("another-checkout");
    let app_data = other_repo.join("app-data");
    disk::create_dir_all(&app_data).unwrap();
    disk::create_dir(other_repo.join(".git")).unwrap();
    let opened = lab
        .drafts
        .open(&app_data, Root::fixture(&lab.root), "file.txt", None)
        .unwrap();
    assert_eq!(
        lab.drafts
            .write(
                &app_data,
                stamp(&opened, 1),
                &opened.disk.version,
                "private draft"
            )
            .unwrap_err()
            .code,
        Code::DraftUnavailable
    );
    assert!(!app_data.join(FOLDER).exists());
}

fn stamp(open: &Opened, sequence: u64) -> Stamp {
    Stamp {
        ticket: open.ticket,
        sequence,
    }
}

struct Lab {
    _temp: tempfile::TempDir,
    root: PathBuf,
    data: PathBuf,
    drafts: Drafts,
}

impl Lab {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().canonicalize().unwrap();
        let root = base.join("checkout");
        let data = base.join("app");
        disk::create_dir(&root).unwrap();
        disk::create_dir(&data).unwrap();
        disk::write(root.join("file.txt"), "original").unwrap();
        Self {
            _temp: temp,
            root,
            data,
            drafts: Drafts::default(),
        }
    }

    fn open(&self) -> Opened {
        self.drafts
            .open(&self.data, Root::fixture(&self.root), "file.txt", None)
            .unwrap()
    }

    fn write(&self, open: &Opened, sequence: u64, text: &str) -> Result<(), Fault> {
        self.drafts
            .write(&self.data, stamp(open, sequence), &open.disk.version, text)
    }

    fn offer(&self) -> Offer {
        self.drafts
            .list(&self.data, false)
            .unwrap()
            .entries
            .remove(0)
    }

    fn record(&self, offer: &Offer) -> Record {
        self.drafts
            .load(&self.data, &offer.id, &offer.revision)
            .unwrap()
    }

    fn preview(&self, offer: &Offer) -> Preview {
        let record = self.record(offer);
        record.preview(Some(Root::fixture(&self.root)))
    }
}

#[test]
fn review4_unreadable_draft_allows_new_checkpoints() {
    if let Some(base) = std::env::var_os("MOSSBAND_REVIEW4_DRAFT_CHILD") {
        let base = Path::new(&base);
        let root = base.join("checkout");
        let data = base.join("app");
        let restarted = Drafts::default();
        let opened = restarted
            .open(&data, Root::fixture(&root), "file.txt", None)
            .unwrap();
        assert!(opened.unavailable);
        assert!(opened.offer.is_none());
        assert!(opened.disk.line_separator.is_some());
        for seq in 1..=3 {
            restarted
                .write(
                    &data,
                    stamp(&opened, seq),
                    &opened.disk.version,
                    "new typed text",
                )
                .unwrap();
        }
        super::super::kill_test_process();
    }
    let lab = Lab::new();
    let opened = lab.open();
    lab.write(&opened, 1, "earlier checkpoint").unwrap();
    let previous = lab.offer();
    let record_path = lab.data.join(FOLDER).join(&previous.id);
    disk::write(&record_path, b"truncated draft record").unwrap();
    use std::os::unix::process::ExitStatusExt;
    let child = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "editor::draft::tests::review4_unreadable_draft_allows_new_checkpoints",
        ])
        .env("MOSSBAND_REVIEW4_DRAFT_CHILD", lab.root.parent().unwrap())
        .status()
        .unwrap();
    assert_eq!(child.signal(), Some(libc::SIGKILL));

    let offers = Drafts::default().list(&lab.data, true).unwrap();
    assert!(offers.unreadable);
    assert_eq!(offers.entries.len(), 1);
    let offer = &offers.entries[0];
    let recovered = Drafts::default()
        .load(&lab.data, &offer.id, &offer.revision)
        .unwrap();
    assert_eq!(recovered.text, "new typed text");
    assert_eq!(offers.damaged.len(), 1);
    let damaged = &offers.damaged[0];
    assert_eq!(damaged.original, lab.root.join("file.txt"));
    assert_eq!(
        disk::read_to_string(damaged.archive.as_ref().unwrap()).unwrap(),
        "truncated draft record",
    );
    Drafts::default()
        .discard(&lab.data, &offer.id, &offer.revision)
        .unwrap();
    assert!(Drafts::default().waiting(&lab.data));
    assert_eq!(
        disk::read_to_string(lab.root.join("file.txt")).unwrap(),
        "original"
    );
}

#[test]
fn checkpoint_preserves_a_temporarily_unreadable_draft_and_can_retry() {
    let lab = Lab::new();
    let opened = lab.open();
    lab.write(&opened, 1, "previous draft").unwrap();
    let offer = lab.offer();
    let path = lab.data.join(FOLDER).join(&offer.id);
    let original = disk::read(&path).unwrap();
    let inode = disk::metadata(&path).unwrap().ino();
    disk::set_permissions(&path, disk::Permissions::from_mode(0o000)).unwrap();
    let denied = disk::read(&path).unwrap_err();
    assert_eq!(denied.kind(), io::ErrorKind::PermissionDenied);
    let tried = lab.write(&opened, 2, "latest edits");
    disk::set_permissions(&path, disk::Permissions::from_mode(0o600)).unwrap();
    assert_eq!(tried.unwrap_err().code, Code::DraftUnavailable);
    assert_eq!(disk::metadata(&path).unwrap().ino(), inode);
    assert_eq!(disk::read(&path).unwrap(), original);
    lab.write(&opened, 3, "latest edits").unwrap();
    assert_eq!(lab.record(&lab.offer()).text, "latest edits");
}

#[test]
fn checkpoint_keeps_future_drafts_in_their_original_slots() {
    let lab = Lab::new();
    let opened = lab.open();
    lab.write(&opened, 1, "current draft").unwrap();
    let path = lab.data.join(FOLDER).join(lab.offer().id);
    let future = br#"{"schema":4294967296,"record":{"body":"written by a newer version"}}"#;
    disk::write(&path, future).unwrap();
    let opened = lab.open();
    assert!(opened.unavailable);
    assert_eq!(opened.write_blocked, Some(Code::DraftNewer));
    assert_eq!(
        lab.write(&opened, 1, "latest edits").unwrap_err().code,
        Code::DraftNewer
    );
    assert_eq!(disk::read(&path).unwrap(), future);

    disk::write(lab.root.join("next.txt"), "another file").unwrap();
    let next = lab
        .drafts
        .open(&lab.data, Root::fixture(&lab.root), "next.txt", None)
        .unwrap();
    lab.write(&next, 1, "protected edits to the other file")
        .unwrap();
    assert_eq!(
        lab.record(&lab.offer()).text,
        "protected edits to the other file"
    );
    assert_eq!(disk::read(&path).unwrap(), future);
}

#[test]
fn checkpoint_preserves_a_future_versions_pending_draft() {
    let lab = Lab::new();
    let opened = lab.open();
    lab.write(&opened, 1, "current draft").unwrap();
    let path = lab.data.join(FOLDER).join(PENDING);
    let future = br#"{"schema":2,"record":{"body":"not published yet"}}"#;
    disk::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)
        .unwrap()
        .write_all(future)
        .unwrap();
    assert_eq!(
        lab.write(&opened, 2, "latest edits").unwrap_err().code,
        Code::DraftNewer
    );
    assert_eq!(disk::read(&path).unwrap(), future);
    assert_eq!(lab.record(&lab.offer()).text, "current draft");
}
