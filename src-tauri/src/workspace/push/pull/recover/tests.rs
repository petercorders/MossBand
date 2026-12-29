use super::*;
use std::{cell::RefCell, process::Command, thread, time::Instant};

thread_local! {
    static GATE: RefCell<Option<(String, PathBuf)>> = const { RefCell::new(None) };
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
    lease: &File,
) -> Option<Result<(), Fault>> {
    use std::{
        io::Write,
        os::{fd::AsRawFd, unix::process::CommandExt},
        process::Stdio,
    };
    let (point, ready) = GATE.with(|configured| configured.borrow().clone())?;
    let fd = lease.as_raw_fd();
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
        .env("MOSSBAND_PULL_TEST_LEASE", fd.to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::null());
    unsafe {
        command.pre_exec(move || {
            if libc::fcntl(fd, libc::F_SETFD, 0) == -1 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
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
    use std::os::unix::process::ExitStatusExt;
    assert_eq!(status.signal(), Some(libc::SIGKILL));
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
