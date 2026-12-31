use super::*;
use crate::workspace::{Folder, Project};
use std::{cell::RefCell, process::Command, thread, time::Instant};

thread_local! {
    static GATE: RefCell<Option<(String, PathBuf)>> = const { RefCell::new(None) };
}

fn recovery_fixture(root: &Path) -> (Worktree, PathBuf) {
    let path = root.join("checkout");
    let admin = path.join(".git");
    let stage = admin.join(format!("{PREFIX}test"));
    fs::create_dir_all(stage.join("old")).unwrap();
    fs::create_dir(stage.join("new")).unwrap();
    fs::write(admin.join("index"), b"old index").unwrap();
    fs::write(stage.join("index"), b"new index").unwrap();
    fs::hard_link(admin.join("index"), stage.join("original-index")).unwrap();
    let identity = archive_identity(&path).unwrap();
    let tree = Worktree {
        id: "test".into(),
        session_checkout: Some("test".into()),
        branch: Some("main".into()),
        project: Project::folder(Folder {
            id: "test".into(),
            path: path.clone(),
            identity: identity.clone(),
        }),
        identity,
        path,
        admin_identity: archive_identity(&admin).unwrap(),
        admin,
        pointers: Vec::new(),
    };
    (tree, stage)
}

#[test]
fn a_worktree_conflict_still_allows_restoring_the_missing_index() {
    let lab = tempfile::tempdir().unwrap();
    let (tree, stage) = recovery_fixture(&lab.path().canonicalize().unwrap());
    let index = tree.admin.join("index");
    let lock = tree.admin.join("index.lock");
    let live = tree.path.join("removed.txt");
    fs::write(&live, b"original").unwrap();
    let paths = vec![PathPair {
        before: Some(PathBuf::from("removed.txt")),
        after: None,
        old: Some(Capture::read(&live).unwrap()),
        new: None,
    }];
    let journal = Journal::new(&stage, "test", false, paths, &index).unwrap();
    move_exclusive(&live, &stage.join("old/0")).unwrap();
    fs::write(&live, b"user replacement").unwrap();
    fs::hard_link(stage.join("index"), stage.join(SWAP_INDEX)).unwrap();
    fs::hard_link(stage.join("index"), &lock).unwrap();
    move_exclusive(&index, &stage.join(crate::held_folder::DISPLACED)).unwrap();

    let error = journal
        .repair(&stage, &tree, &[], false, || Ok(true))
        .unwrap_err();

    assert_eq!(error.code, Code::PullUnknown);
    assert_eq!(fs::read(&index).unwrap(), b"old index");
    assert_eq!(fs::read(&lock).unwrap(), b"new index");
    assert_eq!(fs::read(&live).unwrap(), b"user replacement");
    assert_eq!(fs::read(stage.join("old/0")).unwrap(), b"original");
}

#[test]
fn unreadable_tracking_lock_keeps_recovery_pending_until_retry() {
    let lab = tempfile::tempdir().unwrap();
    let (tree, stage) = recovery_fixture(&lab.path().canonicalize().unwrap());
    let refs = tree.admin.join("refs");
    let lock = refs.join("tracking.lock");
    fs::create_dir(&refs).unwrap();
    fs::write(&lock, b"owned lock").unwrap();
    let expected_refs = [lock.clone()];
    let mut journal =
        Journal::new(&stage, "test", false, Vec::new(), &tree.admin.join("index")).unwrap();
    journal.record_refs(&stage, expected_refs.to_vec()).unwrap();
    #[cfg(unix)]
    let unblock = {
        let saved = tree.admin.join("refs-saved");
        fs::rename(&refs, &saved).unwrap();
        std::os::unix::fs::symlink("refs", &refs).unwrap();
        move || {
            fs::remove_file(&refs).unwrap();
            fs::rename(&saved, &refs).unwrap();
        }
    };
    #[cfg(windows)]
    let unblock = {
        use std::os::windows::fs::OpenOptionsExt;
        let held = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&lock)
            .unwrap();
        move || drop(held)
    };

    assert!(journal
        .repair(&stage, &tree, &expected_refs, false, || Ok(true))
        .is_err());
    unblock();
    assert_eq!(fs::read(&lock).unwrap(), b"owned lock");
    let recovered = Journal::load(&stage).unwrap();
    assert!(recovered.outcome() == Outcome::Unknown);
    recovered
        .repair(&stage, &tree, &expected_refs, false, || Ok(true))
        .unwrap();
    assert!(!lock.exists());
}

pub(in crate::workspace::push) fn crash_at<T>(point: &str, work: impl FnOnce() -> T) -> T {
    let gate = tempfile::tempdir().unwrap();
    GATE.with(|configured| {
        *configured.borrow_mut() = Some((point.to_owned(), gate.path().join("reached")));
    });
    let result = work();
    GATE.with(|configured| configured.borrow_mut().take());
    result
}

pub(super) fn checkpoint(point: &str) {
    if std::env::var("MOSSBAND_PULL_TEST_POINT").as_deref() == Ok(point) {
        let ready = std::env::var_os("MOSSBAND_PULL_TEST_READY").unwrap();
        fs::write(ready, std::process::id().to_string()).unwrap();
        loop {
            thread::park();
        }
    }
}

pub(in crate::workspace::push::pull) fn kill_at_checkpoint(
    request: &impl Serialize,
    receipt: &Path,
    #[cfg(unix)] lease: &File,
) -> Option<Result<(), Fault>> {
    use std::{io::Write, process::Stdio};
    let (point, ready) = GATE.with(|configured| configured.borrow().clone())?;
    let mut command = Command::new(std::env::current_exe().unwrap());
    command
        .args([
            "--exact",
            "workspace::push::pull::finish::crash_helper",
            "--nocapture",
        ])
        .env("MOSSBAND_PULL_TEST_POINT", &point)
        .env("MOSSBAND_PULL_TEST_READY", &ready)
        .env("MOSSBAND_PULL_TEST_RECEIPT", receipt)
        .stdin(Stdio::piped())
        .stdout(Stdio::null());
    // Windows passes no lock on: the helper takes the lease itself, as the app's does.
    #[cfg(unix)]
    {
        use std::os::{fd::AsRawFd, unix::process::CommandExt};
        let fd = lease.as_raw_fd();
        command.env("MOSSBAND_PULL_TEST_LEASE", fd.to_string());
        unsafe {
            command.pre_exec(move || {
                if libc::fcntl(fd, libc::F_SETFD, 0) == -1 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }
    let mut child = command.spawn().unwrap();
    let mut input = child.stdin.take().unwrap();
    serde_json::to_writer(&mut input, request).unwrap();
    input.write_all(b"\n").unwrap();
    drop(input);
    let start = Instant::now();
    loop {
        if fs::read_to_string(&ready).is_ok_and(|pid| pid == child.id().to_string()) {
            break;
        }
        assert!(
            child.try_wait().unwrap().is_none(),
            "helper exited before {point}"
        );
        if start.elapsed() > Duration::from_secs(15) {
            child.kill().unwrap();
            child.wait().unwrap();
            panic!("helper did not reach {point}");
        }
        thread::sleep(Duration::from_millis(10));
    }
    child.kill().unwrap();
    let status = child.wait().unwrap();
    #[cfg(unix)]
    assert_eq!(
        std::os::unix::process::ExitStatusExt::signal(&status),
        Some(libc::SIGKILL)
    );
    // What `kill` leaves; a helper that panicked would have left another.
    #[cfg(windows)]
    assert_eq!(status.code(), Some(1));
    Some(Err(Code::PullUnknown.into()))
}

#[test]
fn retention_removes_only_expired_owned_unchanged_archives() {
    let lab = tempfile::tempdir().unwrap();
    let root = lab.path().canonicalize().unwrap();
    let common = root.join("git");
    let data = root.join("data");
    let receipts = data.join("pull-attempts");
    fs::create_dir_all(&common).unwrap();
    fs::create_dir_all(&receipts).unwrap();
    let checkout = "a".repeat(64);
    // The last receipt belongs to a later attempt. Its existence distinguishes this app
    //-data location from a second app with a separate set of receipts.
    fs::write(
        receipts.join(format!("{checkout}.json")),
        r#"{"format":1,"old":"","tip":"","attempt":"later","branch":"","outcome":"applied"}"#,
    )
    .unwrap();

    let index = root.join("index");
    fs::write(&index, "old index").unwrap();
    let now = KEEP_FOR.as_secs() + 500;
    let archive = |suffix: &str, outcome, settled_at| {
        let name = format!("{PREFIX}{suffix}");
        let stage = common.join(&name);
        fs::create_dir_all(stage.join("old")).unwrap();
        fs::create_dir(stage.join("new")).unwrap();
        fs::write(stage.join("index"), "candidate index").unwrap();
        fs::hard_link(&index, stage.join("original-index")).unwrap();
        fs::write(stage.join("old/0"), "original bytes").unwrap();
        fs::write(stage.join("checkout.txt"), "checkout").unwrap();
        fs::write(stage.join("original-paths.json"), r#"["file.txt"]"#).unwrap();
        fs::write(stage.join("published-paths.json"), "[null]").unwrap();
        let paths = vec![PathPair {
            before: Some(PathBuf::from("file.txt")),
            after: None,
            old: Some(Capture::read(&stage.join("old/0")).unwrap()),
            new: None,
        }];
        let mut journal = Journal::new(&stage, &checkout, false, paths, &index).unwrap();
        journal.prepare(&stage).unwrap();
        fs::create_dir_all(receipts.join("archives")).unwrap();
        record_file::store(
            &ticket(&receipts, &name),
            &Owner {
                checkout: checkout.clone(),
                archive: journal.archive.clone(),
            },
        )
        .unwrap();
        journal.outcome = outcome;
        journal.settled_at = settled_at;
        journal.store(&stage).unwrap();
        stage
    };
    let expired = archive("expired", Outcome::Applied, now - KEEP_FOR.as_secs());
    let recent = archive("recent", Outcome::Applied, now - KEEP_FOR.as_secs() + 1);
    let changed = archive("changed", Outcome::Applied, 1);
    fs::write(changed.join("old/0"), "more bytes from an editor").unwrap();
    let replaced = archive("replaced", Outcome::Applied, 1);
    let metadata = replaced.join("checkout.txt");
    fs::remove_file(&metadata).unwrap();
    fs::create_dir(&metadata).unwrap();
    fs::write(metadata.join("notes"), "keep me").unwrap();
    let open = archive("open", Outcome::Applied, 1);
    let held = File::open(open.join("old/0")).unwrap();
    let unknown = archive("unknown", Outcome::Unknown, 1);
    let foreign = common.join(format!("{PREFIX}similar-name"));
    fs::create_dir(&foreign).unwrap();
    fs::copy(recent.join(JOURNAL), foreign.join(JOURNAL)).unwrap();

    // A held file, or a probe that cannot inspect it, must keep the archive.
    #[cfg(target_os = "macos")]
    assert!(!closed_archive(&open));

    // Supply known probe results to test retention even when lsof cannot inspect the archives.
    let noted = collect(&common, &data, "", now, |path| path != open);
    assert!(!expired.exists());
    for path in [&recent, &changed, &open, &unknown, &foreign] {
        assert!(path.exists(), "{}", path.display());
    }
    assert_eq!(fs::read(metadata.join("notes")).unwrap(), b"keep me");
    for path in [&changed, &open, &unknown, &replaced] {
        assert!(noted
            .iter()
            .any(|entry| entry.folder.as_deref() == path.to_str()));
    }
    assert_eq!(
        fs::read(changed.join("old/0")).unwrap(),
        b"more bytes from an editor"
    );
    drop(held);
}
