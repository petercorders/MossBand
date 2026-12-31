use super::*;

const CRASH_REPO: &str = "MOSSBAND_TEST_REF_CRASH_REPO";
const PATIENCE: Duration = Duration::from_secs(15);

#[test]
fn ref_publisher_helper() {
    let Some(repo) = std::env::var_os(CRASH_REPO).map(PathBuf::from) else {
        return;
    };
    let journal = repo.join("attempt.lock");
    let lock = file_lock::exclusive(&journal, false).unwrap();
    let mut command = ref_command(&repo, &journal, "crash-test").unwrap();
    command.stdin(Stdio::inherit()).stdout(Stdio::inherit());
    let (mut git, _tree) = RefTree::spawn(command, &lock).unwrap();
    println!("publisher ready");
    assert!(git.wait().unwrap().success());
}

fn run_git(repo: &Path, args: &[&str]) -> String {
    let output = crate::git_binary::command()
        .current_dir(repo)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", repo.join("unused-global-config"))
        .args(["-c", "user.name=Fixture", "-c", "user.email=fixture"])
        .args(args)
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

#[test]
fn killed_publisher_leaves_the_journal_locked_until_git_exits() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path();
    run_git(repo, &["init", "-qb", "main"]);
    run_git(repo, &["commit", "--allow-empty", "-qm", "old"]);
    let old = run_git(repo, &["rev-parse", "HEAD"]);
    let new = run_git(
        repo,
        &["commit-tree", "HEAD^{tree}", "-p", &old, "-m", "new"],
    );
    let hook = repo.join(".git/hooks/reference-transaction");
    fs::create_dir_all(hook.parent().unwrap()).unwrap();
    fs::write(&hook, "#!/bin/sh\nexit 1\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o700)).unwrap();
    }
    run_git(repo, &["config", "core.hooksPath", ".git/hooks"]);

    let (input, mut offer) = io::pipe().unwrap();
    let name = format!("{}::ref_publisher_helper", module_path!());
    let name = name.split_once("::").unwrap().1;
    let mut app = Command::new(std::env::current_exe().unwrap())
        .args([name, "--exact", "--nocapture"])
        .env(CRASH_REPO, repo)
        .stdin(input)
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let (send, receive) = mpsc::channel();
    let stdout = app.stdout.take().unwrap();
    thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if send.send(line).is_err() {
                break;
            }
        }
    });
    let received = |answer: &str| {
        let deadline = Instant::now() + PATIENCE;
        while let Ok(line) =
            receive.recv_timeout(deadline.saturating_duration_since(Instant::now()))
        {
            if line.ends_with(answer) {
                return;
            }
        }
        panic!("missing {answer}");
    };
    received("publisher ready");
    writeln!(offer, "start\nupdate HEAD {new} {old}\nprepare").unwrap();
    received("prepare: ok");
    app.kill().unwrap();
    app.wait().unwrap();
    let lock = repo.join("attempt.lock");
    let blocked = file_lock::exclusive(&lock, false);
    assert!(blocked.is_err_and(|error| error.kind() == io::ErrorKind::WouldBlock));

    // The test owns the stdin pipe, so Git can publish even though the app is gone.
    writeln!(offer, "commit").unwrap();
    received("commit: ok");
    assert!(file_lock::exclusive(&lock, false)
        .is_err_and(|error| error.kind() == io::ErrorKind::WouldBlock));
    drop(offer);
    let deadline = Instant::now() + PATIENCE;
    loop {
        match file_lock::exclusive(&lock, false) {
            Ok(_) => break,
            Err(error)
                if error.kind() == io::ErrorKind::WouldBlock && Instant::now() < deadline =>
            {
                thread::sleep(Duration::from_millis(10));
            }
            Err(error) => panic!("journal lock did not clear after Git exited: {error}"),
        }
    }
    assert_eq!(run_git(repo, &["rev-parse", "refs/heads/main"]), new);
}
