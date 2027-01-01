use super::*;
use crate::test_support::{end_process, make_executable, process_runs, sh_path, symlink};
use crate::workspace::tests::{fixture_git, Fixture};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    net::{Shutdown, TcpListener},
    path::PathBuf,
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::Instant,
};

/// Whether the test goes on here. On Windows it first runs itself outside the job of cargo's
/// runner, which the app's ref updates and pulls have to be able to leave.
fn require_remote_pin() -> bool {
    #[cfg(windows)]
    if crate::test_support::ran_outside_the_runner(thread::current().name().unwrap()) {
        return false;
    }
    static SUPPORTED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    let supported = *SUPPORTED.get_or_init(|| {
        let fixture = Fixture::new(false);
        fixture_git(
            &fixture.repo,
            &["remote", "add", "origin", "https://example.test/repo"],
        );
        remote::supports_url_reset(&Job::default(), &fixture.repo, "origin").unwrap()
    });
    if !supported {
        assert!(
            std::env::var_os("MOSSBAND_TEST_REMOTE_GIT").is_none(),
            "the selected Git lacks URL resets"
        );
        super::super::tests::skipped("remote URL resets (Git 2.46)");
    }
    supported
}

#[test]
fn redirect_output_with_unicode_punctuation_is_safe() {
    let redact = remote::Redact::default();
    let safe = redact.text("→https://user:dummy@example.test/repo");
    assert_eq!(safe, "→https://example.test/repo");
}

#[test]
fn legacy_git_cannot_review_or_change_a_remote() {
    let fixture = Fixture::new(true);
    // Git before 2.46 keeps the configured URLs when an empty value is appended.
    let fake = legacy_git(fixture.dir.path());
    fixture_git(
        &fixture.repo,
        &["remote", "add", "origin", "https://example.test/repo"],
    );
    let workspace = fixture.workspace();
    let room = fixture.register();
    let tree = workspace.resolve(&room.id).unwrap();
    let job = Job::with_git(fake);
    let refused = inspect(&tree, &job, &[]).map(|_| ()).unwrap_err();
    assert_eq!(refused.code, Code::PushGitVersion, "{refused:?}");
    assert!(!remote::supports_url_reset(&job, &tree.path, "origin").unwrap());
}

#[cfg(unix)]
fn legacy_git(folder: &Path) -> PathBuf {
    let script = folder.join("legacy-git");
    fs::write(
        &script,
        r#"#!/bin/sh
case " $* " in
  *' remote get-url '* )
    if [ "${GIT_CONFIG_COUNT:-0}" -gt 0 ]; then
      printf 'retained-url\nnew-url\n'
      exit 0
    fi ;;
  *' ls-remote '*|*' fetch '*|*' push '*) exit 99 ;;
esac
exec /usr/bin/git "$@"
"#,
    )
    .unwrap();
    make_executable(&script);
    script
}

/// The same as a program: the app starts no script on Windows.
#[cfg(windows)]
fn legacy_git(folder: &Path) -> PathBuf {
    let command = crate::git_binary::command();
    let git = crate::git_binary::windows::real(Path::new(command.get_program())).unwrap();
    let source = folder.join("legacy-git.rs");
    let program = r#"fn main() {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let has = |name: &str| args.iter().any(|arg| arg == name);
    if has("remote") && has("get-url") {
        if std::env::var_os("GIT_CONFIG_COUNT").is_some() {
            print!("retained-url\nnew-url\n");
            return;
        }
    } else if has("ls-remote") || has("fetch") || has("push") {
        std::process::exit(99);
    }
    let done = std::process::Command::new(REAL_GIT).args(&args).status().unwrap();
    std::process::exit(done.code().unwrap_or(1));
}
"#;
    fs::write(&source, program.replace("REAL_GIT", &format!("{git:?}"))).unwrap();
    let fake = folder.join("legacy-git.exe");
    let built = std::process::Command::new("rustc")
        .arg(&source)
        .arg("-o")
        .arg(&fake)
        .output()
        .unwrap();
    assert!(built.status.success(), "{built:?}");
    fake
}

struct Lab {
    fixture: Fixture,
    workspace: Workspace,
    tree: Worktree,
    bare: PathBuf,
    pushes: Pushes,
}

impl Lab {
    fn new(initial: bool) -> Self {
        let fixture = Fixture::new(true);
        let bare = fixture.dir.path().join("server.git");
        fs::create_dir(&bare).unwrap();
        fixture_git(
            &bare,
            &["init", "--bare", "-q", "-b", "main", "--template="],
        );
        fixture_git(
            &fixture.repo,
            &["remote", "add", "origin", bare.to_str().unwrap()],
        );
        if initial {
            fixture_git(&fixture.repo, &["push", "origin", "main"]);
        }
        let checkout = fixture.dir.path().join("linked work");
        fixture_git(
            &fixture.repo,
            &["worktree", "add", "-b", "topic", checkout.to_str().unwrap()],
        );
        let workspace = fixture.workspace();
        workspace.register(&fixture.repo).unwrap();
        let room = workspace
            .snapshot(false)
            .unwrap()
            .rooms
            .into_iter()
            .find(|room| room.branch.as_deref() == Some("topic"))
            .unwrap();
        let tree = workspace.resolve(&room.id).unwrap();
        Self {
            fixture,
            workspace,
            tree,
            bare,
            pushes: Pushes::default(),
        }
    }

    fn action(&self, action: Action) -> Result<Answer, Fault> {
        self.pushes.dispatch(&self.workspace, &self.tree.id, action)
    }

    fn check(&self) -> View {
        let Answer::Checked { view } = self.action(Action::Check { pending: None }).unwrap() else {
            panic!("expected checked status")
        };
        view
    }

    fn publish(&self, view: &View) -> Result<Answer, Fault> {
        self.action(Action::Push {
            review: view.review.unwrap(),
        })
    }

    fn git(&self, args: &[&str]) {
        fixture_git(&self.tree.path, args);
    }

    fn commit(&self, content: &str) {
        fs::write(self.tree.path.join("readme.txt"), content).unwrap();
        self.git(&["commit", "-qam", content]);
    }

    fn set_hook(&self, name: &str, script: &str) {
        let hooks = if name == "pre-push" {
            self.fixture.repo.join(".git/hooks")
        } else {
            self.bare.join("hooks")
        };
        fs::create_dir_all(&hooks).unwrap();
        let hook = hooks.join(name);
        fs::write(&hook, format!("#!/bin/sh\n{script}\n")).unwrap();
        make_executable(&hook);
    }

    fn tip(&self) -> Option<String> {
        local_optional(
            &Job::default(),
            &self.bare,
            &["rev-parse", "--verify", "refs/heads/topic"],
        )
        .unwrap()
    }

    fn seed_topic(&self) {
        self.git(&["push", "origin", "topic"]);
    }

    fn other_advance(&self) {
        let other = self.fixture.dir.path().join("other clone");
        if !other.exists() {
            fixture_git(
                self.fixture.dir.path(),
                &[
                    "clone",
                    "-q",
                    "--template=",
                    self.bare.to_str().unwrap(),
                    "other clone",
                ],
            );
            fixture_git(&other, &["checkout", "-q", "topic"]);
        }
        fs::write(other.join("remote.txt"), "other work").unwrap();
        fixture_git(&other, &["add", "--", "remote.txt"]);
        fixture_git(&other, &["commit", "-qm", "other work"]);
        fixture_git(&other, &["push", "origin", "topic"]);
    }
}

#[test]
fn new_remote_branch_uploads_one_reviewed_ref_and_unlocks_removal() {
    if !require_remote_pin() {
        return;
    }
    let lab = Lab::new(true);
    lab.commit("topic subject");
    lab.git(&["tag", "-am", "tag subject", "never-send"]);
    lab.git(&["config", "push.followTags", "true"]);
    lab.git(&["config", "remote.origin.mirror", "true"]);
    lab.git(&[
        "config",
        "remote.origin.push",
        "refs/heads/main:refs/heads/never-send",
    ]);
    assert!(lab
        .workspace
        .removal(&lab.tree)
        .unwrap()
        .blocks
        .iter()
        .any(|fault| fault.code == Code::WorktreeUnpushed));
    let check = lab.check();
    assert!(check.checked_at > 0);
    assert!(check.state == State::NewBranch);
    assert_eq!(
        check
            .commits
            .iter()
            .map(|commit| commit.title.as_str())
            .collect::<Vec<_>>(),
        ["topic subject"]
    );
    let Answer::Pushed {
        view,
        tracking_warning,
    } = lab.publish(&check).unwrap()
    else {
        panic!("expected push")
    };
    assert!(!tracking_warning);
    assert!(view.state == State::Current);
    assert_eq!(lab.tip(), check.head);
    let unexpected = local(
        &Job::default(),
        &lab.bare,
        &["for-each-ref", "refs/tags", "refs/heads/never-send"],
    )
    .unwrap();
    assert!(unexpected.is_empty());
    let removal = lab.workspace.removal(&lab.tree).unwrap();
    assert!(!removal
        .blocks
        .iter()
        .any(|fault| fault.code == Code::WorktreeUnpushed));
    lab.workspace.remove(&lab.tree, &removal.stamp).unwrap();
    assert!(!lab.tree.path.exists());
}

#[test]
fn a_retargeted_local_remote_invalidates_the_review() {
    if !require_remote_pin() {
        return;
    }
    let lab = Lab::new(false);
    let other = lab.fixture.dir.path().join("other.git");
    fixture_git(
        &lab.tree.path,
        &["init", "--bare", "-q", other.to_str().unwrap()],
    );
    let link = lab.fixture.dir.path().join("link");
    symlink(&lab.bare, &link).unwrap();
    lab.git(&["remote", "set-url", "origin", link.to_str().unwrap()]);
    let view = lab.check();
    // Windows removes a link to a folder as a folder.
    if cfg!(windows) {
        fs::remove_dir(&link).unwrap();
    } else {
        fs::remove_file(&link).unwrap();
    }
    symlink(&other, &link).unwrap();
    let result = lab.publish(&view);
    assert!(!other.join("refs/heads/topic").exists());
    assert!(lab.tip().is_none());
    assert_eq!(result.err().unwrap().code, Code::PushChanged);
}

#[test]
fn ahead_current_behind_and_diverged_are_measured_on_the_remote() {
    if !require_remote_pin() {
        return;
    }
    let lab = Lab::new(true);
    lab.seed_topic();
    assert!(lab.check().state == State::Current);
    lab.commit("our subject");
    let ahead = lab.check();
    assert!(ahead.state == State::Ahead);
    assert_eq!(ahead.commits[0].title, "our subject");
    lab.git(&["reset", "--hard", "HEAD^"]);
    lab.other_advance();
    let behind = lab.check();
    assert!(behind.state == State::Behind);
    assert_eq!(behind.behind, 1);
    assert!(behind.review.is_none());
    assert!(behind.commits.is_empty());
    lab.commit("diverged subject");
    let diverged = lab.check();
    assert!(diverged.state == State::Diverged);
    assert_eq!(diverged.behind, 1);
    assert_eq!(diverged.commits[0].title, "diverged subject");
    assert!(diverged.review.is_none());
}

#[test]
fn missing_remote_and_detached_head_have_no_review() {
    let lab = Lab::new(false);
    lab.git(&["remote", "remove", "origin"]);
    let view = lab.check();
    assert!(view.state == State::NoRemote);
    assert!(view.review.is_none());
    lab.git(&["checkout", "--detach", "-q"]);
    assert!(lab.check().state == State::NoBranch);

    let empty = Fixture::new(false);
    let room = empty.register();
    let workspace = empty.workspace();
    let tree = workspace.resolve(&room.id).unwrap();
    let (view, _) = inspect(&tree, &Job::default(), &[]).unwrap();
    assert!(view.state == State::NoCommit);
}

#[test]
fn review_stops_when_head_branch_or_config_changes() {
    if !require_remote_pin() {
        return;
    }
    let lab = Lab::new(true);
    lab.commit("review this");
    let check = lab.check();
    lab.commit("after confirmation");
    assert_eq!(lab.publish(&check).err().unwrap().code, Code::PushChanged);
    assert!(lab.tip().is_none());
    let check = lab.check();
    lab.git(&["config", "push.default", "matching"]);
    assert_eq!(lab.publish(&check).err().unwrap().code, Code::PushChanged);
    let check = lab.check();
    lab.git(&["switch", "-qc", "replacement"]);
    assert_eq!(lab.publish(&check).err().unwrap().code, Code::PushChanged);
    assert!(lab.tip().is_none());
}

#[test]
fn remote_advance_after_review_blocks_the_push() {
    if !require_remote_pin() {
        return;
    }
    let lab = Lab::new(true);
    lab.seed_topic();
    lab.commit("ours");
    let check = lab.check();
    lab.other_advance();
    let competitor = lab.tip();
    assert_eq!(
        lab.publish(&check).err().unwrap().code,
        Code::PushRemoteChanged
    );
    assert_eq!(lab.tip(), competitor);
    assert!(lab.check().state == State::Diverged);
}

#[test]
fn new_branch_review_identifies_changes_to_other_advertised_branches() {
    if !require_remote_pin() {
        return;
    }
    let lab = Lab::new(true);
    lab.commit("new topic");
    let review = lab.check();
    assert!(review.state == State::NewBranch);
    lab.git(&["push", "origin", "HEAD:refs/heads/other"]);
    assert_eq!(
        lab.publish(&review).err().unwrap().code,
        Code::PushNewBranchListChanged
    );
    assert!(lab.tip().is_none());
}

#[test]
fn recursive_push_configuration_is_shown_and_explicit_no_takes_precedence() {
    if !require_remote_pin() {
        return;
    }
    let lab = Lab::new(true);
    lab.git(&["config", "submodule.recurse", ""]);
    assert!(lab.check().review.is_some());
    lab.git(&["config", "submodule.recurse", "true"]);
    let view = lab.check();
    assert!(view.state == State::Recursive && view.review.is_none());
    lab.git(&["config", "push.recurseSubmodules", "no"]);
    assert!(lab.check().review.is_some());
    lab.git(&["config", "push.recurseSubmodules", "on-demand"]);
    assert!(lab.check().state == State::Recursive);
}

#[test]
fn the_git_command_keeps_the_reviewed_endpoint_even_if_config_is_replaced() {
    if !require_remote_pin() {
        return;
    }
    let lab = Lab::new(true);
    lab.seed_topic();
    let head = lab.tip().unwrap();
    let job = Job::default();
    let (_, snapshot) = inspect(&lab.tree, &job, &[]).unwrap();
    let snapshot = snapshot.unwrap();
    let different_server = lab.fixture.dir.path().join("other bare");
    fs::create_dir(&different_server).unwrap();
    fixture_git(&different_server, &["init", "--bare", "-q", "--template="]);
    lab.git(&[
        "remote",
        "set-url",
        "origin",
        different_server.to_str().unwrap(),
    ]);
    lab.git(&[
        "remote",
        "set-url",
        "--add",
        "--push",
        "origin",
        different_server.to_str().unwrap(),
    ]);
    assert!(
        tips(&job, &lab.tree.path, &snapshot.target)
            .map(|(tips, _)| tips)
            .ok()
            == Some(Tips::Branch(head))
    );
    let journal = Journal::new(&lab.workspace, &lab.tree).unwrap();
    assert_eq!(
        send(&lab.tree, &job, &snapshot, &journal)
            .err()
            .unwrap()
            .code,
        Code::PushChanged
    );
    assert!(local(&job, &different_server, &["show-ref"]).is_err());
}

#[test]
fn select_remote_and_branch_and_reject_ambiguous_addresses() {
    if !require_remote_pin() {
        return;
    }
    let lab = Lab::new(true);
    lab.git(&["remote", "add", "other", lab.bare.to_str().unwrap()]);
    lab.git(&["config", "branch.topic.remote", "origin"]);
    lab.git(&["config", "branch.topic.merge", "refs/heads/review/tree"]);
    assert!(lab.check().state == State::Upstream);
    lab.git(&["config", "branch.topic.merge", "refs/heads/topic"]);
    let upstream = lab.check().remote.unwrap();
    assert_eq!(
        (upstream.name.as_str(), upstream.branch.as_str()),
        ("origin", "topic")
    );
    lab.git(&["config", "remote.pushDefault", "other"]);
    let default = lab.check().remote.unwrap();
    assert_eq!(
        (default.name.as_str(), default.branch.as_str()),
        ("other", "topic")
    );
    lab.git(&["config", "branch.topic.pushRemote", "origin"]);
    assert_eq!(lab.check().remote.unwrap().branch, "topic");
    lab.git(&[
        "config",
        "--add",
        "remote.origin.pushurl",
        lab.bare.to_str().unwrap(),
    ]);
    assert!(lab.check().state == State::NewBranch);
    lab.git(&[
        "config",
        "--add",
        "remote.origin.pushurl",
        lab.bare.to_str().unwrap(),
    ]);
    assert!(lab.check().state == State::Addresses);
    lab.git(&["config", "--unset-all", "remote.origin.pushurl"]);
    lab.git(&["config", "remote.origin.pushurl", "/another server"]);
    assert!(lab.check().state == State::Addresses);
    lab.git(&["config", "--unset", "remote.origin.pushurl"]);
    lab.git(&["config", "push.gpgSign", "true"]);
    assert!(lab.check().state == State::Signing);
    lab.git(&["config", "--unset", "push.gpgSign"]);
    lab.git(&[
        "config",
        "remote.origin.fetch",
        "+refs/heads/*:refs/local/*",
    ]);
    assert!(lab.check().state == State::Tracking);
}

#[test]
fn hook_runs_with_reviewed_oid_and_failure_output_is_safe() {
    if !require_remote_pin() {
        return;
    }
    let lab = Lab::new(true);
    lab.commit("new");
    let review = lab.check();
    lab.set_hook(
        "pre-push",
        "printf '%s\n' \"$1\" \"$2\" >&2\ncat >&2\nprintf 'nested: %s\\n' \"$(git rev-parse HEAD 2>&1)\" >&2\nprintf 'fetch: %s\\n' \"$(git config --get remote.origin.url)\" >&2\nprintf '\\23331mhook failed\\033[0m\\nsecond line\\007\\n' >&2\nexit 1",
    );
    let fault = lab.publish(&review).err().unwrap();
    assert_eq!(fault.code, Code::PushRejected);
    let value = serde_json::to_value(fault).unwrap();
    let output = value["detail"].as_str().unwrap();
    assert!(output.contains(&format!("origin\n{}", lab.bare.display())));
    assert!(output.contains(&format!(
        "{} {} refs/heads/topic",
        review.head.as_ref().unwrap(),
        review.head.as_ref().unwrap()
    )));
    assert!(output.contains("hook failed\nsecond line\\u{7}\n"));
    assert!(!output.contains('\u{1b}'));
    assert!(!output.contains("{\"event\":"));
    assert!(output.contains(&format!("fetch: {}", lab.bare.display())));
    assert!(lab.tip().is_none());
    assert!(lab.publish(&review).is_err());
}

#[test]
fn hook_failure_is_seen_after_large_output_and_the_lfs_alias_resolves() {
    if !require_remote_pin() {
        return;
    }
    let lab = Lab::new(true);
    lab.commit("large hook output");
    lab.git(&[
        "config",
        "url.https://fixture.invalid/.pushInsteadOf",
        "mossband-pin::",
    ]);
    let review = lab.check();
    lab.set_hook(
        "pre-push",
        r#"
        set -eu
        cat >/dev/null
        [ "$1" = origin ]
        raw=$(git config --get "remote.$1.pushurl")
        case "$raw" in mossband-pin::*) ;; *) exit 11 ;; esac
        # Git LFS checks pushInsteadOf first and uses the longest matching prefix.
        rule=$(git config --get-regexp '^url[.].*[.]pushinsteadof$' | awk -v alias="$raw" '
            index(alias, $NF) == 1 && length($NF) > longest {
                longest=length($NF); prefix=$NF; url=$0
                sub(/^url[.]/,"",url); sub(/[.]pushinsteadof .*$/,"",url)
            }
            END { print url substr(alias,length(prefix)+1) }')
        [ "$rule" = "$2" ]
        printf 'effective alias matches argument\n' >&2
        head -c 5500000 /dev/zero | tr '\000' 'x' >&2
        i=0
        while [ "$i" -lt 100 ]; do git rev-parse HEAD >/dev/null; i=$((i+1)); done
        exit 29
    "#,
    );
    let fault = lab.publish(&review).err().unwrap();
    assert_eq!(fault.code, Code::PushRejected);
    let fault = serde_json::to_value(fault).unwrap();
    assert!(fault["detail"]
        .as_str()
        .unwrap()
        .contains("effective alias matches argument"));
    assert!(lab.tip().is_none());
}

#[test]
fn a_pending_result_is_kept_for_its_original_destination() {
    if !require_remote_pin() {
        return;
    }
    let lab = Lab::new(true);
    lab.commit("our commit");
    let first = lab.check();
    let first_target = first.remote.unwrap().key;
    let journal = Journal::new(&lab.workspace, &lab.tree).unwrap();
    journal.store(&first_target, first.head.as_deref()).unwrap();
    let alternative = lab.fixture.dir.path().join("alternative.git");
    fs::create_dir(&alternative).unwrap();
    fixture_git(&alternative, &["init", "--bare", "-q", "--template="]);
    lab.git(&["remote", "set-url", "origin", alternative.to_str().unwrap()]);
    let other = lab.check();
    assert!(other.unresolved);
    assert_eq!(other.observed, None);
    assert!(lab.publish(&other).is_ok());
    assert_eq!(journal.pending().unwrap()[0].target, first_target);
    lab.git(&["remote", "set-url", "origin", lab.bare.to_str().unwrap()]);
    let again = lab.check();
    assert_eq!(again.observed, Some(false));
    assert!(!again.unresolved);
    assert!(journal.pending().unwrap().is_empty());
}

#[test]
fn login_redaction_keeps_matching_owner_and_branch_names_visible() {
    if !require_remote_pin() {
        return;
    }
    let lab = Lab::new(false);
    let url = "https://fixture-owner:private-fixture-password@example.test/fixture-owner/repo.git";
    lab.git(&["remote", "set-url", "origin", url]);
    let job = Job::default();
    let config = Config::read(&job, &lab.tree.path).unwrap();
    let Destination::Ready(target) = config
        .destination(&job, &lab.tree.path, "fixture-owner/topic")
        .unwrap()
    else {
        panic!("expected a remote")
    };
    assert_eq!(
        target.display,
        "https://example.test/fixture-owner/repo.git"
    );
    assert_eq!(target.redact.label(&target.branch), "fixture-owner/topic");
    assert!(!target.redact.text(url).contains("private-fixture-password"));
    lab.git(&[
        "remote",
        "set-url",
        "origin",
        "https://other-login@example.test/fixture-owner/repo.git",
    ]);
    let config = Config::read(&job, &lab.tree.path).unwrap();
    let Destination::Ready(second) = config
        .destination(&job, &lab.tree.path, "fixture-owner/topic")
        .unwrap()
    else {
        panic!("expected a remote")
    };
    assert_eq!(target.key, second.key);
    lab.git(&[
        "remote",
        "set-url",
        "origin",
        "https://other-login@example.test/fixture-owner/repo.git?route=other",
    ]);
    let config = Config::read(&job, &lab.tree.path).unwrap();
    let Destination::Ready(third) = config
        .destination(&job, &lab.tree.path, "fixture-owner/topic")
        .unwrap()
    else {
        panic!("expected a remote")
    };
    assert_eq!(third.display, target.display);
    assert_ne!(target.key, third.key);
}

fn wait<T>(operation: impl Fn() -> Option<T>) -> T {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(result) = operation() {
            return result;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for test marker"
        );
        thread::sleep(Duration::from_millis(25));
    }
}

struct TestPids(Vec<u32>);

impl Drop for TestPids {
    fn drop(&mut self) {
        // Even a deliberately broken cancellation test cleans up its own hook process.
        for &pid in &self.0 {
            end_process(pid);
        }
    }
}

#[test]
fn cancel_kills_hook_and_child_and_parallel_confirmation_is_rejected() {
    if !require_remote_pin() {
        return;
    }
    let lab = Lab::new(true);
    lab.commit("new");
    let review = lab.check();
    let marker = lab.fixture.dir.path().join("hook-pids");
    // The shell of Git for Windows counts its own process ids.
    let ids = if cfg!(windows) {
        "sleep 1\necho \"$(cat /proc/$$/winpid) $(cat /proc/$child/winpid)\""
    } else {
        "echo \"$$ $child\""
    };
    lab.set_hook(
        "pre-push",
        &format!("sleep 60 &\nchild=$!\n{ids} > '{}'\nwait", sh_path(&marker)),
    );
    thread::scope(|scope| {
        let first = scope.spawn(|| lab.publish(&review));
        let pids = wait(|| {
            fs::read_to_string(&marker)
                .ok()
                .filter(|line| line.contains(' ') && line.ends_with('\n'))
        });
        let mut pids = TestPids(
            pids.split_whitespace()
                .map(|pid| pid.parse().unwrap())
                .collect(),
        );
        assert_eq!(lab.publish(&review).err().unwrap().code, Code::PushBusy);
        lab.pushes.cancel(&lab.tree.id);
        assert_eq!(first.join().unwrap().err().unwrap().code, Code::PushUnknown);
        while let Some(pid) = pids.0.last().copied() {
            wait(|| (!process_runs(pid)).then_some(()));
            pids.0.pop();
        }
    });
    assert!(lab.tip().is_none());
    assert_eq!(lab.check().observed, Some(false));
}

#[test]
fn lost_response_is_reconciled_by_an_explicit_read_without_another_push() {
    if !require_remote_pin() {
        return;
    }
    let lab = Lab::new(true);
    lab.commit("new");
    let check = lab.check();
    let wanted = check.head.clone().unwrap();
    let marker = lab.fixture.dir.path().join("received");
    lab.set_hook(
        "post-receive",
        &format!("touch '{}'\nsleep 60", sh_path(&marker)),
    );
    thread::scope(|scope| {
        let first = scope.spawn(|| lab.publish(&check));
        wait(|| marker.exists().then_some(()));
        lab.pushes.cancel(&lab.tree.id);
        assert_eq!(first.join().unwrap().err().unwrap().code, Code::PushUnknown);
    });
    assert_eq!(lab.tip().as_deref(), Some(wanted.as_str()));
    let before = fs::metadata(&marker).unwrap().modified().unwrap();
    // A new operations registry recovers the pending write even without webview storage.
    let Answer::Checked { view } = Pushes::default()
        .dispatch(
            &lab.workspace,
            &lab.tree.id,
            Action::Check { pending: None },
        )
        .unwrap()
    else {
        panic!("expected checked status")
    };
    assert_eq!(view.observed, Some(true));
    assert!(view.state == State::Current);
    assert!(view.review.is_none());
    assert_eq!(fs::metadata(marker).unwrap().modified().unwrap(), before);
    assert!(!lab
        .workspace
        .removal(&lab.tree)
        .unwrap()
        .blocks
        .iter()
        .any(|fault| fault.code == Code::WorktreeUnpushed));
}

#[test]
fn unreadable_push_remote_cannot_fall_back_to_origin() {
    let lab = Lab::new(false);
    let path = lab.fixture.repo.join(".git/config");
    let mut bytes = fs::read(&path).unwrap();
    bytes.extend_from_slice(b"[branch \"topic\"]\n\tpushRemote = team\xff\n");
    fs::write(path, bytes).unwrap();
    let job = Job::default();
    let config = Config::read(&job, &lab.tree.path).unwrap();
    assert!(matches!(
        config.destination(&job, &lab.tree.path, "topic"),
        Ok(Destination::Unavailable(State::Unsupported))
    ));
}

#[test]
fn adjacent_redirect_urls_hide_both_passwords() {
    let redact = remote::Redact::default();
    let safe = redact.text("https://one.test/path,https://user:dummy@two.test/repo");
    assert!(!safe.contains("dummy"));
}

#[test]
fn credentials_are_hidden_and_http_authentication_returns_without_prompting() {
    if !require_remote_pin() {
        return;
    }
    let lab = Lab::new(false);
    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = server.local_addr().unwrap();
    server.set_nonblocking(true).unwrap();
    let url =
        format!("http://safe-test-user:sensitive%3Atoken@{address}/repo.git?key=secret-query");
    lab.git(&["remote", "set-url", "origin", &url]);
    let config = Config::read(&Job::default(), &lab.tree.path).unwrap();
    let Destination::Ready(target) = config
        .destination(&Job::default(), &lab.tree.path, "topic")
        .unwrap()
    else {
        panic!("expected a remote")
    };
    assert_eq!(target.display, format!("http://{address}/repo.git"));
    let safe = target.redact.text(&format!(
        "{url}\nsensitive:token secret-query safe-test-user\n\u{202e}"
    ));
    for secret in ["sensitive", "secret-query", "safe-test-user", "\u{202e}"] {
        assert!(!safe.contains(secret));
    }
    let opened = AtomicBool::new(false);
    let done = AtomicBool::new(false);
    thread::scope(|scope| {
        scope.spawn(|| {
            while !done.load(Ordering::Relaxed) {
                if let Ok((mut stream, _)) = server.accept() {
                    // Windows hands the listener's non-blocking mode on to the connection.
                    stream.set_nonblocking(false).unwrap();
                    stream.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
                    let mut request = BufReader::new(&stream);
                    let mut line = Vec::new();
                    loop {
                        line.clear();
                        assert_ne!(request.read_until(b'\n', &mut line).unwrap(), 0);
                        if line == b"\r\n" {
                            break;
                        }
                    }
                    opened.store(true, Ordering::Relaxed);
                    stream.write_all(b"HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"Fixture\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
                    stream.shutdown(Shutdown::Write).unwrap();
                } else {
                    thread::sleep(Duration::from_millis(10));
                }
            }
        });
        let result = lab.action(Action::Check { pending: None });
        done.store(true, Ordering::Relaxed);
        let fault = result.err().unwrap();
        assert_eq!(fault.code, Code::PushAuthentication, "{fault:?}");
        let shown = serde_json::to_string(&fault).unwrap();
        for secret in ["sensitive", "secret-query", "safe-test-user"] {
            assert!(!shown.contains(secret));
        }
    });
    assert!(opened.load(Ordering::Relaxed));
}

impl Lab {
    fn update_remote(&self, edit: impl FnOnce(&Path)) -> PathBuf {
        let publish = self.fixture.dir.path().join("writer");
        if !publish.exists() {
            self.git(&["push", "origin", "topic"]);
            fixture_git(
                &self.tree.path,
                &[
                    "clone",
                    "-q",
                    "-b",
                    "topic",
                    self.bare.to_str().unwrap(),
                    publish.to_str().unwrap(),
                ],
            );
        }
        edit(&publish);
        fixture_git(&publish, &["add", "-A"]);
        fixture_git(
            &publish,
            &["commit", "--allow-empty", "-qm", "Remote change"],
        );
        fixture_git(&publish, &["push", "-q", "origin", "topic"]);
        publish
    }

    fn pull(&self, view: &View) -> Result<Answer, Fault> {
        self.action(Action::Pull {
            review: view.incoming.as_ref().unwrap().review.unwrap_or_else(|| {
                panic!("pull blocked: {:?}", view.incoming.as_ref().unwrap().blocks)
            }),
        })
    }

    fn check_with(&self, protect: impl Fn() -> pull::Local) -> View {
        let Answer::Checked { view } = self
            .pushes
            .dispatch_with(
                &self.workspace,
                &self.tree.id,
                Action::Check { pending: None },
                |_, _| Ok((protect(), ())),
            )
            .unwrap()
        else {
            panic!("check expected");
        };
        view
    }
}

#[test]
fn fast_forward_matches_git_pull_in_a_linked_checkout() {
    if !require_remote_pin() {
        return;
    }
    let lab = Lab::new(true);
    let old = head(&Job::default(), &lab.tree.path).unwrap().unwrap();
    let peer = lab.fixture.dir.path().join("terminal");
    // Clone before the upstream branch advances.
    lab.git(&["push", "origin", "topic"]);
    fixture_git(
        &lab.tree.path,
        &[
            "clone",
            "-q",
            "-b",
            "topic",
            lab.bare.to_str().unwrap(),
            peer.to_str().unwrap(),
        ],
    );
    let setup = |cwd: &Path| {
        fs::write(cwd.join("script"), "old").unwrap();
        fs::write(cwd.join("parking"), "base").unwrap();
        fs::write(cwd.join("Case.txt"), "case").unwrap();
        fs::write(cwd.join("shape"), "was a file").unwrap();
        fs::create_dir(cwd.join("reverse")).unwrap();
        fs::write(cwd.join("reverse/a"), "was a directory").unwrap();
        fixture_git(cwd, &["add", "-A"]);
        fixture_git(cwd, &["commit", "-qm", "Fixture changes"]);
    };
    let writer = lab.update_remote(setup);
    let first = lab.check();
    assert!(matches!(lab.pull(&first).unwrap(), Answer::Pulled { .. }));
    fixture_git(&peer, &["pull", "--ff-only"]);
    let previous = head(&Job::default(), &writer).unwrap().unwrap();
    assert_ne!(old, previous);
    lab.update_remote(|path| {
        fixture_git(path, &["mv", "Case.txt", "middle"]);
        fixture_git(path, &["mv", "middle", "case.txt"]);
        fs::write(path.join("script"), "new content").unwrap();
        // Windows has no executable bit on disk: Git takes it into the index instead.
        #[cfg(unix)]
        make_executable(&path.join("script"));
        #[cfg(windows)]
        fixture_git(path, &["update-index", "--chmod=+x", "script"]);
        fs::remove_file(path.join("shape")).unwrap();
        fs::create_dir(path.join("shape")).unwrap();
        fs::write(path.join("shape/a"), "now a directory").unwrap();
        fs::remove_dir_all(path.join("reverse")).unwrap();
        fs::write(path.join("reverse"), "now a file").unwrap();
        fs::rename(path.join("readme.txt"), path.join("renamed.txt")).unwrap();
    });
    for cwd in [&lab.tree.path, &peer] {
        fs::write(cwd.join("parking"), "staged elsewhere").unwrap();
        fixture_git(cwd, &["add", "parking"]);
        fs::write(cwd.join("parking"), "unstaged elsewhere").unwrap();
        fs::write(cwd.join("scratch"), "untracked elsewhere").unwrap();
    }
    let view = lab.check();
    let incoming = view.incoming.as_ref().unwrap();
    assert_eq!(incoming.commits[0].title, "Remote change");
    assert!(incoming.files.contains(&"shape/a".into()));
    assert!(incoming.files.contains(&"renamed.txt".into()));
    assert!(matches!(lab.pull(&view).unwrap(), Answer::Pulled { .. }));
    fixture_git(&peer, &["pull", "--ff-only"]);
    let job = Job::default();
    for args in [
        vec![
            "rev-parse",
            "HEAD^{tree}",
            "ORIG_HEAD",
            "refs/remotes/origin/topic",
        ],
        vec!["ls-files", "--stage", "-z"],
        vec!["status", "--porcelain=v1", "-z"],
        vec!["reflog", "-1", "--format=%H %gs", "HEAD"],
        vec!["reflog", "-1", "--format=%H %gs", "refs/heads/topic"],
    ] {
        let result = local(&job, &lab.tree.path, &args).unwrap();
        let result = if args[0] == "reflog" {
            let message = std::str::from_utf8(&result).unwrap().trim_end();
            let (action, attempt) = message.rsplit_once(" [").expect("attempt in reflog");
            assert!(attempt.starts_with("mossband-pull-") && attempt.ends_with(']'));
            format!("{action}\n").into_bytes()
        } else {
            result
        };
        assert_eq!(result, local(&job, &peer, &args).unwrap(), "{args:?}");
    }
    for path in [
        "script",
        "shape/a",
        "reverse",
        "case.txt",
        "renamed.txt",
        "parking",
        "scratch",
    ] {
        assert_eq!(
            fs::read(lab.tree.path.join(path)).unwrap(),
            fs::read(peer.join(path)).unwrap(),
            "{path}"
        );
    }
    // The executable bit is a file mode, which Windows does not have. The index is compared above.
    #[cfg(unix)]
    assert_eq!(
        std::os::unix::fs::PermissionsExt::mode(
            &fs::metadata(lab.tree.path.join("script"))
                .unwrap()
                .permissions()
        ) & 0o111,
        0o111
    );
    for checkout in [&lab.tree.path, &peer] {
        assert!(fs::read_dir(checkout)
            .unwrap()
            .any(|entry| entry.unwrap().file_name() == "case.txt"));
    }
    assert_eq!(
        head(&job, &lab.fixture.repo).unwrap().as_deref(),
        Some(old.as_str())
    );
}

#[test]
fn pull_checks_push_storage_before_changing_files() {
    if !require_remote_pin() {
        return;
    }
    let lab = Lab::new(true);
    lab.update_remote(|cwd| fs::write(cwd.join("readme.txt"), "remote").unwrap());
    let view = lab.check();
    let journal = Journal::new(&lab.workspace, &lab.tree).unwrap().0;
    fs::create_dir_all(journal.parent().unwrap()).unwrap();
    fs::write(&journal, b"{damaged").unwrap();
    assert_eq!(lab.pull(&view).err().unwrap().code, Code::PushStorage);
    assert_eq!(fs::read(&journal).unwrap(), b"{damaged");
    assert_eq!(
        fs::read(lab.tree.path.join("readme.txt")).unwrap(),
        b"original\n"
    );
}

#[test]
fn pull_protects_paths_and_makes_changed_reviews_spendable_only_once() {
    if !require_remote_pin() {
        return;
    }
    let lab = Lab::new(true);
    lab.update_remote(|cwd| {
        fs::write(cwd.join("readme.txt"), "new readme").unwrap();
        fs::write(cwd.join("Photo"), "added photo").unwrap();
    });
    let old = head(&Job::default(), &lab.tree.path).unwrap();
    let view = lab.check();
    fs::write(lab.tree.path.join("readme.txt"), "unstaged").unwrap();
    assert_eq!(lab.pull(&view).err().unwrap().code, Code::PullChanged);
    assert_eq!(lab.pull(&view).err().unwrap().code, Code::PullChanged);
    // The review exposes every independent source of work for an overlapping path.
    lab.git(&["add", "readme.txt"]);
    fs::write(lab.tree.path.join("readme.txt"), "unstaged after staging").unwrap();
    fs::write(lab.tree.path.join("photo"), "untracked with different case").unwrap();
    lab.git(&["config", "core.ignorecase", "true"]);
    let view = lab.check_with(|| pull::Local {
        resident: true,
        buffers: vec!["READme.txt".into()],
        drafts: vec!["Photo".into(), "unrelated".into()],
    });
    let incoming = view.incoming.unwrap();
    assert!(incoming.review.is_none());
    for (code, path) in [
        (Code::PullStaged, "readme.txt"),
        (Code::PullEdited, "readme.txt"),
        (Code::PullUntracked, "photo"),
        (Code::PullBuffer, "READme.txt"),
        (Code::PullDraft, "Photo"),
    ] {
        assert!(
            incoming.blocks.contains(&Fault::with(code, path)),
            "{code:?}"
        );
    }
    assert!(incoming.blocks.contains(&Code::PullResident.into()));
    assert_eq!(head(&Job::default(), &lab.tree.path).unwrap(), old);
    assert_eq!(
        fs::read_to_string(lab.tree.path.join("photo")).unwrap(),
        "untracked with different case"
    );
}

#[test]
fn pull_rechecks_the_remote_and_never_moves_a_branch_in_two_worktrees() {
    if !require_remote_pin() {
        return;
    }
    let lab = Lab::new(true);
    lab.update_remote(|cwd| fs::write(cwd.join("first"), "first").unwrap());
    let view = lab.check();
    let tip = view.incoming.as_ref().unwrap().tip.clone();
    lab.update_remote(|cwd| fs::write(cwd.join("second"), "second").unwrap());
    assert_eq!(lab.pull(&view).err().unwrap().code, Code::PullChanged);
    assert!(!lab.tree.path.join("first").exists());
    let duplicate = lab.fixture.dir.path().join("duplicate");
    lab.git(&[
        "worktree",
        "add",
        "--force",
        duplicate.to_str().unwrap(),
        "topic",
    ]);
    let incoming = lab.check().incoming.unwrap();
    assert!(incoming.blocks.contains(&Code::PullCheckout.into()));
    assert!(incoming.review.is_none());
    assert_ne!(incoming.tip, tip);
    assert!(!duplicate.join("first").exists());
}

#[test]
fn diverged_titles_and_repository_code_never_authorize_a_fast_forward() {
    if !require_remote_pin() {
        return;
    }
    let lab = Lab::new(true);
    lab.update_remote(|cwd| fs::write(cwd.join("a"), "remote").unwrap());
    let hook = "post-merge";
    let path = lab.fixture.repo.join(".git/hooks").join(hook);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, "#!/bin/sh\nexit 4\n").unwrap();
    make_executable(&path);
    let view = lab.check();
    assert!(view
        .incoming
        .unwrap()
        .blocks
        .contains(&Fault::with(Code::PullHook, hook)));
    lab.commit("Local change");
    let view = lab.check();
    assert!(view.state == State::Diverged);
    assert_eq!(view.commits[0].title, "Local change");
    let incoming = view.incoming.unwrap();
    assert_eq!(incoming.commits[0].title, "Remote change");
    assert!(incoming.review.is_none());
}

#[test]
fn a_published_pull_keeps_open_original_inodes_past_worktree_removal() {
    if !require_remote_pin() {
        return;
    }
    let lab = Lab::new(true);
    lab.update_remote(|cwd| fs::write(cwd.join("readme.txt"), "remote replacement").unwrap());
    let mut external = fs::OpenOptions::new()
        .append(true)
        .open(lab.tree.path.join("readme.txt"))
        .unwrap();
    let view = lab.check();
    let lease = pull::share(&lab.tree, lab.workspace.data()).unwrap();
    assert_eq!(lab.pull(&view).err().unwrap().code, Code::PushBusy);
    drop(lease);
    assert!(matches!(
        lab.pull(&lab.check()).unwrap(),
        Answer::Pulled { .. }
    ));

    let common = lab.fixture.repo.join(".git");
    let saved = fs::read_dir(&common)
        .unwrap()
        .map(Result::unwrap)
        .find(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with("mossband-pull-")
        })
        .unwrap()
        .path();
    fixture_git(
        &lab.fixture.repo,
        &["worktree", "remove", lab.tree.path.to_str().unwrap()],
    );
    external.write_all(b"late editor text").unwrap();
    assert!(fs::read(saved.join("old/0"))
        .unwrap()
        .ends_with(b"late editor text"));
    assert!(fs::read_to_string(saved.join("original-paths.json"))
        .unwrap()
        .contains("readme.txt"));
}

#[test]
fn a_directory_replacement_rolls_back_when_an_untracked_empty_directory_is_inside_it() {
    if !require_remote_pin() {
        return;
    }
    let lab = Lab::new(true);
    lab.update_remote(|cwd| {
        fs::create_dir(cwd.join("shape")).unwrap();
        fs::write(cwd.join("shape/leaf"), "initial").unwrap();
    });
    assert!(matches!(
        lab.pull(&lab.check()).unwrap(),
        Answer::Pulled { .. }
    ));
    let old = head(&Job::default(), &lab.tree.path).unwrap();
    let before = fs::read(lab.tree.admin.join("index")).unwrap();
    lab.update_remote(|cwd| {
        fs::remove_dir_all(cwd.join("shape")).unwrap();
        fs::write(cwd.join("shape"), "new").unwrap();
        fs::write(cwd.join("readme.txt"), "new readme").unwrap();
    });
    let extra = "shape/keep-empty";
    fs::create_dir(lab.tree.path.join(extra)).unwrap();
    let view = lab.check();
    assert_eq!(
        lab.pull(&view).err().unwrap(),
        Fault::with(Code::PullUntracked, extra)
    );
    assert_eq!(head(&Job::default(), &lab.tree.path).unwrap(), old);
    assert_eq!(fs::read(lab.tree.admin.join("index")).unwrap(), before);
    assert!(lab.tree.path.join(extra).is_dir());
    assert_eq!(
        fs::read(lab.tree.path.join("shape/leaf")).unwrap(),
        b"initial"
    );
    assert_ne!(
        fs::read(lab.tree.path.join("readme.txt")).unwrap(),
        b"new readme"
    );
}

fn crashed_pull(lab: &Lab, point: &str) -> (String, String, Vec<u8>) {
    let old = head(&Job::default(), &lab.tree.path).unwrap().unwrap();
    // Keep unrelated staged and unstaged bytes and two tracked paths in the transition.
    fs::write(lab.tree.path.join("unrelated"), "staged").unwrap();
    lab.git(&["add", "unrelated"]);
    fs::write(lab.tree.path.join("unrelated"), "unstaged").unwrap();
    lab.update_remote(|path| {
        fs::write(path.join("readme.txt"), "reviewed remote bytes").unwrap();
        fs::write(path.join("z-another"), "new tracked file").unwrap();
    });
    let view = lab.check();
    let tip = view.incoming.as_ref().unwrap().tip.clone();
    let index = fs::read(lab.tree.admin.join("index")).unwrap();
    let result = pull::crash_at(point, || lab.pull(&view));
    assert_eq!(result.err().unwrap().code, Code::PullUnknown);
    // update-ref is a separate process. EOF lets it abort while still holding
    // the inherited checkout lease, even after the helper is gone.
    let start = Instant::now();
    loop {
        match pull::share(&lab.tree, lab.workspace.data()) {
            Ok(lease) => {
                #[cfg(unix)]
                rustix::fs::flock(&lease, rustix::fs::FlockOperation::Unlock).unwrap();
                drop(lease);
                break;
            }
            Err(problem) => {
                assert!(problem.code == Code::PushBusy && start.elapsed() < Duration::from_secs(5))
            }
        }
        thread::sleep(Duration::from_millis(10));
    }
    (old, tip, index)
}

#[test]
fn killed_pull_helper_recovers_each_durable_phase() {
    if !require_remote_pin() {
        return;
    }
    for point in [
        "recorded",
        "old-moved",
        "new-placed",
        "index-exchanged",
        "ref-committed",
    ] {
        let lab = Lab::new(true);
        let initial = fs::read(lab.tree.path.join("readme.txt")).unwrap();
        let (old, tip, original_index) = crashed_pull(&lab, point);
        let committed = point == "ref-committed";
        if point == "old-moved" {
            assert!(!lab.tree.path.join("readme.txt").exists(), "{point}");
        }
        if matches!(point, "index-exchanged" | "ref-committed") {
            assert_ne!(
                fs::read(lab.tree.admin.join("index")).unwrap(),
                original_index,
                "{point}"
            );
        }
        let repaired = lab.check();
        let recovery = repaired.recovery.as_ref().unwrap();
        assert!(
            recovery.manual.is_none(),
            "{point}: {}",
            serde_json::to_string(recovery).unwrap()
        );
        assert!(recovery.refreshed, "{point}");
        let json = serde_json::to_value(recovery).unwrap();
        assert_eq!(
            json["previous"],
            if committed { "applied" } else { "stopped" },
            "{point}"
        );
        assert_eq!(
            repaired.head.as_deref(),
            Some(if committed { &tip } else { &old }.as_str()),
            "{point}"
        );
        assert!(!lab.tree.admin.join("index.lock").exists(), "{point}");
        assert_eq!(
            fs::read(lab.tree.path.join("unrelated")).unwrap(),
            b"unstaged",
            "{point}"
        );
        assert_eq!(
            fs::read(lab.tree.path.join("readme.txt")).unwrap(),
            if committed {
                b"reviewed remote bytes".to_vec()
            } else {
                initial
            },
            "{point}"
        );
        if !committed {
            assert_eq!(
                fs::read(lab.tree.admin.join("index")).unwrap(),
                original_index,
                "{point}"
            );
            assert!(!lab.tree.path.join("z-another").exists(), "{point}");
        }
        assert_eq!(
            local(
                &Job::default(),
                &lab.tree.path,
                &["status", "--porcelain=v1", "-z"]
            )
            .unwrap(),
            b"AM unrelated\0",
            "{point}"
        );
        if committed {
            lab.update_remote(|path| {
                fs::write(path.join("readme.txt"), "the next remote change").unwrap()
            });
        }
        let next = lab.check();
        assert!(
            matches!(lab.pull(&next).unwrap(), Answer::Pulled { .. }),
            "{point}"
        );
    }
}

#[test]
fn killed_helper_completes_without_overwriting_an_independently_fetched_tracking_ref() {
    if !require_remote_pin() {
        return;
    }
    let lab = Lab::new(true);
    lab.git(&["config", "core.logAllRefUpdates", "false"]);
    let (old, tip, _) = crashed_pull(&lab, "ref-committed");
    // Another linked checkout can advance this shared ref independently.
    lab.git(&["update-ref", "refs/remotes/origin/topic", &old]);
    let view = lab.check();
    assert!(view.state == State::Current);
    assert_eq!(view.head.as_deref(), Some(tip.as_str()));
    let recovery = serde_json::to_value(view.recovery.unwrap()).unwrap();
    assert_eq!(recovery["previous"], "applied");
    assert!(!lab.tree.admin.join("index.lock").exists());
    assert_eq!(
        local_optional(
            &Job::default(),
            &lab.tree.path,
            &["rev-parse", "refs/remotes/origin/topic"]
        )
        .unwrap()
        .as_deref(),
        Some(old.as_str()),
    );
}

#[test]
fn an_ambiguous_pull_preserves_later_writes_and_foreign_index_lock() {
    if !require_remote_pin() {
        return;
    }
    let lab = Lab::new(true);
    let original = fs::read(lab.tree.path.join("readme.txt")).unwrap();
    let (old, _, _) = crashed_pull(&lab, "old-moved");
    let path = lab.tree.path.join("readme.txt");
    fs::write(&path, "external write after the helper died").unwrap();
    let work = lab.check();
    assert!(work.state == State::PullRecovery);
    let view = serde_json::to_value(work.recovery.unwrap()).unwrap();
    let backup = PathBuf::from(view["manual"]["folder"].as_str().unwrap());
    let name = view["manual"]["files"]
        .as_array()
        .unwrap()
        .iter()
        .find(|file| {
            file["original"] == "readme.txt" && file["saved"].as_str().unwrap().starts_with("old/")
        })
        .unwrap()["saved"]
        .as_str()
        .unwrap();
    assert_eq!(fs::read(backup.join(name)).unwrap(), original);
    assert_eq!(
        fs::read(&path).unwrap(),
        b"external write after the helper died"
    );
    assert_eq!(head(&Job::default(), &lab.tree.path).unwrap(), Some(old));

    let lock = lab.tree.admin.join("index.lock");
    fs::remove_file(&lock).unwrap();
    fs::write(&lock, "another Git writer owns this").unwrap();
    let attempt = view["manual"]["attempt"].as_str().unwrap().to_owned();
    assert!(lab
        .action(Action::AcknowledgePull {
            attempt: attempt.clone()
        })
        .is_err());
    assert!(lab.check().state == State::PullRecovery);
    assert_eq!(fs::read(&lock).unwrap(), b"another Git writer owns this");
    fs::remove_file(&lock).unwrap();
    let preserved = lab.fixture.dir.path().join("own-edits.txt");
    fs::rename(&path, &preserved).unwrap();
    fs::copy(backup.join(name), &path).unwrap();
    assert!(matches!(
        lab.action(Action::AcknowledgePull { attempt }).unwrap(),
        Answer::Done
    ));
    assert!(matches!(
        lab.pull(&lab.check()).unwrap(),
        Answer::Pulled { .. }
    ));
    assert_eq!(
        fs::read(preserved).unwrap(),
        b"external write after the helper died"
    );
    assert_eq!(fs::read(backup.join(name)).unwrap(), original);
}

#[test]
fn terminal_pull_after_interruption_requires_acknowledgement_and_can_resume() {
    if !require_remote_pin() {
        return;
    }
    let lab = Lab::new(true);
    let (_, tip, _) = crashed_pull(&lab, "recorded");
    lab.git(&["pull", "--ff-only", "origin", "topic"]);
    let view = lab.check();
    assert!(view.state == State::PullRecovery);
    assert_eq!(view.head.as_deref(), Some(tip.as_str()));
    let notice = serde_json::to_value(view.recovery.unwrap()).unwrap();
    let attempt = notice["manual"]["attempt"].as_str().unwrap().to_owned();
    assert!(matches!(
        lab.action(Action::AcknowledgePull { attempt }).unwrap(),
        Answer::Done
    ));
    assert!(lab.check().state == State::Current);
    lab.update_remote(|path| fs::write(path.join("readme.txt"), "further remote work").unwrap());
    assert!(matches!(
        lab.pull(&lab.check()).unwrap(),
        Answer::Pulled { .. }
    ));
}
