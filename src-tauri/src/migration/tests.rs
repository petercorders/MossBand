use super::*;
use std::{os::unix::fs::symlink, path::PathBuf};

struct Fixture {
    _root: tempfile::TempDir,
    old: PathBuf,
    new: PathBuf,
    old_web: PathBuf,
    new_web: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let data = root.path().join("Library/Application Support");
        let web = root.path().join("Library/WebKit");
        let fixture = Self {
            old: data.join(LEGACY_ID),
            new: data.join(RELEASE_ID),
            old_web: web.join(LEGACY_ID).join(WEBSITE_DATA),
            new_web: web.join(RELEASE_ID).join(WEBSITE_DATA),
            _root: root,
        };
        fs::create_dir_all(&fixture.new).unwrap();
        fixture
    }

    fn run(&self) -> io::Result<()> {
        migrate(&self.new, self._root.path())
    }
}

fn write(path: PathBuf, data: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, data).unwrap();
}

#[test]
fn copies_records_and_webkit_but_leaves_worktrees_and_ipc_in_place() {
    let f = Fixture::new();
    for entry in [
        "projects.json",
        "projects-saved-1.json",
        "projects-cleared.json",
        "projects-damaged-1/projects.json",
        ".record-empty-test/projects.json",
        "conversations-in-progress/worktree",
        "editor-recovery/revision/previous",
        "editor-drafts/worktree/draft",
        "editor-draft-discard.pending",
        "notifications.json",
        "forest-news.json",
        "commit-attempts/worktree.json",
        "push-attempts/worktree.json",
    ] {
        write(f.old.join(entry), entry);
    }
    for entry in ["instance.lock", "instance.pipe", "worktrees/tree/.git"] {
        write(f.old.join(entry), entry);
    }
    for item in [
        "Default/salt",
        "Default/origin/LocalStorage/localstorage.sqlite3",
        "LocalStorage/tauri_localhost_0.localstorage",
    ] {
        write(f.old_web.join(item), item);
    }
    write(f.old_web.join("ResourceLoadStatistics/cache"), "cache");
    f.run().unwrap();
    assert_eq!(
        fs::read_to_string(f.new.join("projects.json")).unwrap(),
        "projects.json"
    );
    assert!(f.new.join("editor-drafts/worktree/draft").is_file());
    assert!(f.new.join("projects-damaged-1/projects.json").is_file());
    assert!(f.new.join(".record-empty-test/projects.json").is_file());
    assert!(f.new.join("editor-draft-discard.pending").is_file());
    assert!(f.new.join("notifications.json").is_file());
    assert!(f.new.join("commit-attempts/worktree.json").is_file());
    assert!(f.new.join("push-attempts/worktree.json").is_file());
    assert!(f
        .new_web
        .join("LocalStorage/tauri_localhost_0.localstorage")
        .is_file());
    assert!(f
        .new_web
        .join("Default/origin/LocalStorage/localstorage.sqlite3")
        .is_file());
    assert!(!f.new_web.join("ResourceLoadStatistics").exists());
    for entry in ["instance.lock", "instance.pipe", "worktrees/tree/.git"] {
        assert!(f.old.join(entry).is_file());
        assert!(!f.new.join(entry).exists());
    }
    assert!(f.old.join("editor-drafts/worktree/draft").is_file());
    assert!(f.old_web.join("Default/salt").is_file());
}

#[test]
fn a_retry_fills_missing_records_without_overwriting_and_later_runs_do_not_restore_deleted_data() {
    let f = Fixture::new();
    write(f.old.join("projects.json"), "legacy");
    write(f.old.join("conversations.json"), "resume");
    write(f.new.join("projects.json"), "new");
    mark(&f.new.join(PENDING)).unwrap();
    f.run().unwrap();
    assert_eq!(
        fs::read_to_string(f.new.join("projects.json")).unwrap(),
        "new"
    );
    assert_eq!(
        fs::read_to_string(f.new.join("conversations.json")).unwrap(),
        "resume"
    );
    fs::remove_file(f.new.join("conversations.json")).unwrap();
    f.run().unwrap();
    assert!(!f.new.join("conversations.json").exists());
}

#[test]
fn skips_populated_destinations_and_does_not_import_legacy_backups_into_a_new_history() {
    let f = Fixture::new();
    write(f.old.join("projects.json"), "legacy");
    write(f.old.join("projects-saved-1.json"), "legacy backup");
    write(f.new.join("projects.json"), "new");
    write(f.old_web.join("Default/salt"), "legacy salt");
    write(f.old_web.join("Default/origin/db"), "legacy");
    write(f.new_web.join("Default/salt"), "new salt");
    f.run().unwrap();
    assert!(!f.new.join("projects-saved-1.json").exists());
    assert!(!f.new_web.join("Default/origin/db").exists());
    assert_eq!(
        fs::read_to_string(f.new_web.join("Default/salt")).unwrap(),
        "new salt"
    );
    assert_eq!(
        fs::read_to_string(f.new.join("projects.json")).unwrap(),
        "new"
    );
}

#[test]
fn waits_for_the_legacy_app_to_quit_then_retries() {
    let f = Fixture::new();
    write(f.old.join("projects.json"), "legacy");
    write(f.old.join("instance.lock"), "lock");
    let running = File::open(f.old.join("instance.lock")).unwrap();
    flock(&running, FlockOperation::NonBlockingLockExclusive).unwrap();
    assert_eq!(f.run().unwrap_err().kind(), ErrorKind::WouldBlock);
    assert!(!f.new.join(DONE).exists());
    drop(running);
    f.run().unwrap();
    assert!(f.new.join("projects.json").is_file());
    assert!(f.old.join("instance.lock").is_file());
}

#[test]
fn waits_for_legacy_git_helpers_before_copying_their_journals() {
    for name in ["commit-attempts", "pull-attempts"] {
        let f = Fixture::new();
        let journal = f.old.join(name);
        write(journal.join("checkout.lock"), "");
        write(journal.join("checkout.json"), "in progress");
        let active = File::open(journal.join("checkout.lock")).unwrap();
        flock(&active, FlockOperation::NonBlockingLockExclusive).unwrap();
        assert_eq!(f.run().unwrap_err().kind(), ErrorKind::WouldBlock);
        assert!(!f.new.join(name).exists());
        write(journal.join("checkout.json"), "finished");
        drop(active);
        f.run().unwrap();
        assert_eq!(
            fs::read_to_string(f.new.join(name).join("checkout.json")).unwrap(),
            "finished"
        );
    }
}

#[test]
fn copies_pull_receipts_and_archive_tickets_without_removing_the_originals() {
    let f = Fixture::new();
    let files = [
        (
            "checkout.json",
            r#"{"attempt":"fixture","outcome":"Unknown"}"#,
        ),
        (
            "archives/fixture.json",
            r#"{"checkout":"fixture","archive":null}"#,
        ),
        (
            "archives/earlier.json",
            r#"{"checkout":"fixture","archive":null}"#,
        ),
    ];
    for (name, content) in files {
        write(f.old.join("pull-attempts").join(name), content);
    }
    f.run().unwrap();
    for (name, content) in files {
        let file = Path::new("pull-attempts").join(name);
        assert_eq!(fs::read_to_string(f.new.join(&file)).unwrap(), content);
        assert_eq!(fs::read_to_string(f.old.join(&file)).unwrap(), content);
    }
}

#[test]
fn detects_a_changed_legacy_journal_after_an_interrupted_import() {
    for receipt in [
        "commit-attempts/checkout.json",
        "pull-attempts/archives/fixture.json",
    ] {
        let f = Fixture::new();
        write(f.old.join(receipt), "finished later");
        write(f.new.join(receipt), "already copied");
        mark(&f.new.join(PENDING)).unwrap();
        assert_eq!(f.run().unwrap_err().kind(), ErrorKind::InvalidData);
        assert!(!f.new.join(DONE).exists());
        assert_eq!(
            fs::read_to_string(f.new.join(receipt)).unwrap(),
            "already copied"
        );
        assert_eq!(
            fs::read_to_string(f.old.join(receipt)).unwrap(),
            "finished later"
        );
    }
}

#[test]
fn an_interrupted_directory_copy_is_not_visible_and_the_next_start_retries() {
    let f = Fixture::new();
    write(f.old.join("editor-drafts/item/draft"), "draft");
    symlink("/dev/null", f.old.join("editor-drafts/link")).unwrap();
    assert!(f.run().is_err());
    assert!(!f.new.join(DONE).exists());
    assert!(!f.new.join("editor-drafts").exists());
    fs::remove_file(f.old.join("editor-drafts/link")).unwrap();
    f.run().unwrap();
    assert_eq!(
        fs::read_to_string(f.new.join("editor-drafts/item/draft")).unwrap(),
        "draft"
    );
}

#[test]
fn a_destination_created_after_staging_wins() {
    let f = Fixture::new();
    let staged = f.new.join("candidate");
    let destination = f.new.join("projects.json");
    write(staged.clone(), "old");
    write(destination.clone(), "new");
    publish(&staged, &destination).unwrap();
    assert_eq!(fs::read_to_string(destination).unwrap(), "new");
}
