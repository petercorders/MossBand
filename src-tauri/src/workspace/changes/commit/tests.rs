use super::*;
use crate::test_support::{
    end_process, make_executable, process_runs, sh_path, sh_save_last_pid, symlink, Held,
};
use crate::workspace::tests::{fixture_git, Fixture};
#[cfg(target_os = "macos")]
use std::process::Stdio;

struct Repo {
    fixture: Fixture,
    tree: Worktree,
}

impl Repo {
    fn new(linked: bool) -> Self {
        let fixture = Fixture::new(true);
        fixture_git(&fixture.repo, &["config", "user.name", "Fixture"]);
        fixture_git(&fixture.repo, &["config", "user.email", "fixture"]);
        fixture_git(&fixture.repo, &["config", "commit.gpgsign", "false"]);
        fixture_git(&fixture.repo, &["config", "core.hooksPath", ".git/hooks"]);
        let room = fixture.register();
        let workspace = fixture.workspace();
        let id = if linked {
            workspace.create(&room.id, "topic").unwrap().id
        } else {
            room.id
        };
        let tree = workspace.resolve(&id).unwrap();
        Self { fixture, tree }
    }

    fn git(&self, args: &[&str]) -> Vec<u8> {
        git(&self.tree.path, args, TIME).unwrap()
    }

    fn perform(&self, args: &[&str]) {
        fixture_git(&self.tree.path, args);
    }

    fn write(&self, path: &str, bytes: impl AsRef<[u8]>) {
        fs::write(self.tree.path.join(path), bytes).unwrap();
    }

    fn index(&self) -> Vec<u8> {
        fs::read(self.tree.admin.join("index")).unwrap()
    }

    fn action(&self, action: Action) -> Result<Answer, Fault> {
        dispatch(&self.tree, &self.fixture.data, action)
    }

    fn prepare(&self, path: &str) -> Result<Answer, Fault> {
        self.action(Action::Prepare {
            files: vec![pick(path)],
        })
    }

    fn commit(&self, review: &Review) -> Result<Answer, Fault> {
        self.send(review, "00000000-0000-4000-8000-000000000001")
    }

    fn send(&self, review: &Review, attempt: &str) -> Result<Answer, Fault> {
        let copy = serde_json::from_value(serde_json::to_value(review).unwrap()).unwrap();
        self.action(Action::Commit {
            review: copy,
            message: "Review from Mossband".into(),
            attempt: attempt.into(),
        })
    }
}

fn pick(path: &str) -> Selection {
    Selection {
        path: path.into(),
        previous: None,
    }
}

fn reviewed(answer: Answer) -> (Review, Vec<ReviewedFile>) {
    match answer {
        Answer::Prepared { review, files } => (review, files),
        other => panic!("expected review, got {other:?}"),
    }
}

#[test]
fn commits_only_reviewed_work_in_a_linked_tree_and_rejects_replay() {
    let repo = Repo::new(true);
    repo.write("readme.txt", "reviewed\n");
    repo.write("keep.txt", [255, 1, 2, 13, 10]);
    repo.perform(&["add", "keep.txt"]);
    repo.write("keep.txt", "other bytes on disk\n");
    repo.write("unselected.txt", "unselected\n");
    let staged = repo.git(&["ls-files", "-v", "--stage", "-z", "--", "keep.txt"]);
    let (review, files) = reviewed(repo.prepare("readme.txt").unwrap());
    assert!(files[0].patch.contains("-original\n+reviewed\n"));
    assert_eq!(review.branch, "refs/heads/topic");
    assert!(matches!(
        repo.commit(&review).unwrap(),
        Answer::Committed { .. }
    ));
    assert_eq!(repo.git(&["show", "HEAD:readme.txt"]), b"reviewed\n");
    assert_eq!(
        repo.git(&["ls-tree", "--name-only", "HEAD"]),
        b"readme.txt\n"
    );
    assert_eq!(
        repo.git(&["ls-files", "-v", "--stage", "-z", "--", "keep.txt"]),
        staged
    );
    assert_eq!(repo.git(&["show", ":keep.txt"]), [255, 1, 2, 13, 10]);
    assert_eq!(
        repo.git(&["diff", "--cached", "--name-only"]),
        b"keep.txt\n"
    );
    assert_eq!(
        fs::read(repo.tree.path.join("keep.txt")).unwrap(),
        b"other bytes on disk\n"
    );
    assert_eq!(
        fs::read(repo.tree.path.join("unselected.txt")).unwrap(),
        b"unselected\n"
    );
    let head = repo.git(&["rev-parse", "HEAD"]);
    assert_eq!(repo.git(&["rev-parse", "HEAD@{0}"]), head);
    assert!(matches!(
        repo.commit(&review).unwrap(),
        Answer::Committed { .. }
    ));
    assert_eq!(
        repo.send(&review, "00000000-0000-4000-8000-000000000002")
            .unwrap_err()
            .code,
        Code::CommitHeadChanged
    );
    assert_eq!(repo.git(&["rev-parse", "HEAD"]), head);
    assert!(matches!(
        repo.action(Action::Status).unwrap(),
        Answer::Committed { .. }
    ));
}

#[test]
fn blocks_changes_after_review_and_leaves_the_index_byte_for_byte() {
    let repo = Repo::new(false);
    repo.write("readme.txt", "shown\n");
    repo.write("other.txt", "already staged\n");
    repo.perform(&["add", "other.txt"]);
    let before = repo.index();
    let head = repo.git(&["rev-parse", "HEAD"]);
    let (review, _) = reviewed(repo.prepare("readme.txt").unwrap());
    repo.write("readme.txt", "written after review\n");
    let error = repo.commit(&review).unwrap_err();
    assert_eq!(error.code, Code::CommitChanged);
    assert_eq!(error.value.as_deref(), Some("readme.txt"));
    assert_eq!(repo.index(), before);
    assert_eq!(repo.git(&["rev-parse", "HEAD"]), head);
}

#[test]
fn blocks_changes_while_the_ref_is_prepared_and_releases_its_own_locks() {
    let repo = Repo::new(false);
    repo.write("readme.txt", "shown\n");
    let (review, _) = reviewed(repo.prepare("readme.txt").unwrap());
    let before = repo.index();
    let head = repo.git(&["rev-parse", "HEAD"]);
    let target = repo.tree.path.join("readme.txt");
    let receipt = repo
        .fixture
        .data
        .join("commit-attempts")
        .join(format!("{}.json", repo.tree.checkout().unwrap()));
    transaction::BEFORE_FINAL_CHECK.with(|callback| {
        callback.replace(Some(Box::new(move || {
            let record: serde_json::Value =
                serde_json::from_slice(&fs::read(receipt).unwrap()).unwrap();
            assert_eq!(record["outcome"], "Pending");
            fs::write(target, "late write\n").unwrap()
        })));
    });
    assert_eq!(repo.commit(&review).unwrap_err().code, Code::CommitChanged);
    assert_eq!(repo.index(), before);
    assert_eq!(repo.git(&["rev-parse", "HEAD"]), head);
    assert!(!repo.tree.admin.join("HEAD.lock").exists());
    assert!(!repo.tree.admin.join("index.lock").exists());
    assert!(!repo.tree.admin.join("refs/heads/main.lock").exists());
}

#[test]
fn future_commit_receipts_block_reconciliation() {
    for native in [false, true] {
        let repo = Repo::new(false);
        if native {
            hook(&repo, "pre-commit", "exit 0");
        }
        repo.write("readme.txt", "shown\n");
        let (review, _) = reviewed(repo.prepare("readme.txt").unwrap());
        repo.commit(&review).unwrap();
        let path = repo
            .fixture
            .data
            .join("commit-attempts")
            .join(format!("{}.json", repo.tree.checkout().unwrap()));
        let mut json: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        json["format"] = 2.into();
        let future = serde_json::to_vec(&json).unwrap();
        fs::write(&path, &future).unwrap();
        let result = repo.action(Action::Status);
        assert_eq!(result.unwrap_err().code, Code::CommitUnknown);
        assert_eq!(fs::read(path).unwrap(), future);
    }
}

#[test]
fn reopening_finishes_the_index_after_the_ref_write_without_replaying() {
    let repo = Repo::new(false);
    repo.write("readme.txt", "shown\n");
    repo.write("staged.txt", "untouched\n");
    repo.perform(&["add", "staged.txt"]);
    let (review, _) = reviewed(repo.prepare("readme.txt").unwrap());
    let before = repo.index();
    let old = repo.git(&["rev-parse", "HEAD"]);
    transaction::AFTER_PUBLISH.with(|callback| {
        callback.replace(Some(Box::new(|| {
            panic!("interrupt before reconciling the index")
        })));
    });
    let lost = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| repo.commit(&review)));
    assert!(lost.is_err());
    assert!(repo.tree.admin.join("index.lock").exists());
    assert_eq!(repo.index(), before);
    let head = repo.git(&["rev-parse", "HEAD"]);
    assert_ne!(head, old);
    assert!(
        matches!(repo.action(Action::Status).unwrap(), Answer::Committed { commit, .. } if commit == object_line(&head).unwrap())
    );
    assert_eq!(repo.git(&["show", ":readme.txt"]), b"shown\n");
    assert_eq!(repo.git(&["show", ":staged.txt"]), b"untouched\n");
    assert!(matches!(
        repo.commit(&review).unwrap(),
        Answer::Committed { .. }
    ));
    assert_eq!(repo.git(&["rev-parse", "HEAD"]), head);
    assert!(!repo.tree.admin.join("index.lock").exists());
}

#[test]
fn reopening_after_index_exchange_preserves_later_staging() {
    let repo = Repo::new(false);
    repo.write("readme.txt", "shown\n");
    let (review, _) = reviewed(repo.prepare("readme.txt").unwrap());
    transaction::AFTER_INDEX.with(|callback| {
        callback.replace(Some(Box::new(|| {
            panic!("interrupt after the index exchange")
        })));
    });
    let lost = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| repo.commit(&review)));
    assert!(lost.is_err());
    assert!(!repo.tree.admin.join("HEAD.lock").exists());
    repo.write("later.txt", "staged after interruption\n");
    repo.perform(&["add", "later.txt"]);
    let later = repo.index();
    let head = repo.git(&["rev-parse", "HEAD"]);
    assert!(
        matches!(repo.action(Action::Status).unwrap(), Answer::Committed { commit, index_warning: false, .. } if commit == object_line(&head).unwrap())
    );
    assert_eq!(repo.index(), later);
}

#[test]
fn reopening_can_confirm_the_attempt_after_the_branch_advances() {
    let repo = Repo::new(false);
    repo.write("readme.txt", "shown\n");
    let (review, _) = reviewed(repo.prepare("readme.txt").unwrap());
    let index = repo.index();
    transaction::AFTER_PUBLISH.with(|callback| {
        callback.replace(Some(Box::new(|| {
            panic!("interrupt before recording the ref write")
        })));
    });
    assert!(
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| repo.commit(&review))).is_err()
    );
    let published = repo.git(&["rev-parse", "HEAD"]);
    let published = object_line(&published).unwrap();
    let advanced = repo.git(&[
        "commit-tree",
        "HEAD^{tree}",
        "-p",
        published,
        "-m",
        "Another Git operation",
    ]);
    repo.perform(&[
        "update-ref",
        "-m",
        "later ref update",
        "HEAD",
        object_line(&advanced).unwrap(),
        published,
    ]);
    assert!(
        matches!(repo.action(Action::Status).unwrap(), Answer::Committed { commit, index_warning: true, .. } if commit == published)
    );
    assert_eq!(repo.index(), index);
    assert!(!repo.tree.admin.join("index.lock").exists());
}

#[test]
fn supports_staged_renames_and_leaves_a_fully_staged_index_byte_for_byte() {
    let repo = Repo::new(false);
    repo.perform(&["mv", "readme.txt", "renamed.txt"]);
    let before = repo.index();
    let files = vec![Selection {
        path: "renamed.txt".into(),
        previous: Some("readme.txt".into()),
    }];
    let (review, patches) = reviewed(repo.action(Action::Prepare { files }).unwrap());
    assert!(patches[0].patch.is_empty());
    repo.commit(&review).unwrap();
    assert_eq!(repo.index(), before);
    assert_eq!(
        repo.git(&["ls-tree", "--name-only", "HEAD"]),
        b"renamed.txt\n"
    );
    assert_eq!(repo.git(&["show", "HEAD:renamed.txt"]), b"original\n");
}

#[test]
fn deletes_a_file_and_commits_an_untracked_executable_with_exact_line_endings() {
    let repo = Repo::new(false);
    let hangul: String = [0xc0c8, 32, 0xbb38, 0xc11c]
        .into_iter()
        .map(|ch| char::from_u32(ch).unwrap())
        .collect();
    let path = format!("{hangul}.sh");
    fs::remove_file(repo.tree.path.join("readme.txt")).unwrap();
    repo.write(&path, b"#!/bin/sh\r\nlast");
    make_executable(&repo.tree.path.join(&path));
    // Windows has no execute bit, and Git records a new file there as an ordinary one.
    let mode = if cfg!(windows) { "100644" } else { "100755" };
    let files = vec![pick("readme.txt"), pick(&path)];
    let (review, patches) = reviewed(repo.action(Action::Prepare { files }).unwrap());
    assert!(patches[0].new_mode.is_none());
    assert_eq!(patches[1].new_mode.as_deref(), Some(mode));
    assert!(patches[1].patch.contains("+#!/bin/sh\r\n"));
    repo.commit(&review).unwrap();
    assert_eq!(
        repo.git(&["show", &format!("HEAD:{path}")]),
        b"#!/bin/sh\r\nlast"
    );
    assert!(repo
        .git(&["ls-tree", "--name-only", "HEAD", "--", "readme.txt"])
        .is_empty());
    assert!(repo
        .git(&["ls-tree", "HEAD", "--", &path])
        .starts_with(format!("{mode} ").as_bytes()));
}

#[test]
fn tells_why_partly_staged_protected_filtered_binary_and_special_files_are_blocked() {
    let repo = Repo::new(false);
    repo.write("readme.txt", "index changes\n");
    repo.perform(&["add", "readme.txt"]);
    repo.write("readme.txt", "work changes\n");
    assert_eq!(
        repo.prepare("readme.txt").unwrap_err().code,
        Code::CommitPartlyStaged
    );
    repo.write("intent.txt", "");
    repo.perform(&["add", "-N", "intent.txt"]);
    assert_eq!(
        repo.prepare("intent.txt").unwrap_err().code,
        Code::CommitPartlyStaged
    );
    repo.write(".env", "private\n");
    assert_eq!(
        repo.prepare(".env").unwrap_err().code,
        Code::CommitProtected
    );
    repo.write(".gitattributes", "*.lfs filter=lfs\n");
    repo.perform(&["config", "filter.lfs.clean", "touch FILTER_RAN"]);
    repo.write("asset.lfs", "never run the filter\n");
    assert_eq!(
        repo.prepare("asset.lfs").unwrap_err().code,
        Code::CommitFilter
    );
    assert!(!repo.tree.path.join("FILTER_RAN").exists());
    repo.write("opaque.dat", b"\x00");
    assert_eq!(
        repo.prepare("opaque.dat").unwrap_err().code,
        Code::CommitUnreadable
    );
    symlink(".env", repo.tree.path.join("link.txt")).unwrap();
    assert_eq!(
        repo.prepare("link.txt").unwrap_err().code,
        Code::CommitUnreadable
    );
    let head = repo.git(&["rev-parse", "HEAD"]);
    let head = object_line(&head).unwrap();
    repo.perform(&[
        "update-index",
        "--add",
        "--cacheinfo",
        &format!("160000,{head},library"),
    ]);
    assert_eq!(
        repo.prepare("library").unwrap_err().code,
        Code::CommitSpecial
    );
}

#[test]
fn legacy_crlf_attribute_cannot_bypass_the_conversion_check() {
    let repo = Repo::new(false);
    repo.write(".gitattributes", "*.txt crlf=input\n");
    repo.write("readme.txt", "changed\r\n");
    repo.perform(&["add", "--", "readme.txt"]);
    assert_eq!(repo.git(&["show", ":readme.txt"]), b"changed\n");
    repo.perform(&["restore", "--staged", "readme.txt"]);
    assert_eq!(
        repo.prepare("readme.txt").unwrap_err().code,
        Code::CommitFilter
    );
}

#[test]
fn permits_text_attributes_when_they_leave_the_reviewed_bytes_alone() {
    let repo = Repo::new(false);
    repo.write(".gitattributes", "*.txt text=auto\n");
    repo.write("readme.txt", "raw line\n");
    assert!(matches!(
        repo.prepare("readme.txt").unwrap(),
        Answer::Prepared { .. }
    ));
    repo.write("readme.txt", "different line\r\n");
    // On Windows the converted file is committed instead.
    if cfg!(unix) {
        assert_eq!(
            repo.prepare("readme.txt").unwrap_err().code,
            Code::CommitFilter
        );
    }
}

fn hook(repo: &Repo, name: &str, body: &str) {
    let hooks = repo.tree.path.join("test-hooks");
    fs::create_dir_all(&hooks).unwrap();
    repo.perform(&["config", "core.hooksPath", "test-hooks"]);
    let hook = hooks.join(name);
    fs::write(&hook, format!("#!/bin/sh\nset -eu\n{body}\n")).unwrap();
    make_executable(&hook);
}

fn parity_repo(linked: bool) -> Repo {
    let repo = Repo::new(linked);
    repo.write("keep.txt", "staged, unselected\n");
    repo.perform(&["add", "keep.txt"]);
    repo.write("keep.txt", "worktree, unselected\n");
    repo.write("readme.txt", "reviewed\n");
    repo.write("new.txt", "reviewed new file\n");
    repo.write("extra.txt", "added by hook\n");
    repo.write(".env", "FIXTURE_PRIVATE_TEXT\n");
    let log = r#"
here=$PWD
if [ "$PWD" -ef "CHECKOUT" ]; then here='<checkout>'; fi
index=$(basename "$GIT_INDEX_FILE" | sed -E 's/next-index-[0-9]+[.]lock/next-index.lock/')
{
    printf 'cwd:%s argc:%s index:%s editor:%s work:%s\n' "$here" "$#" "$index" "$GIT_EDITOR" "${GIT_WORK_TREE-}"
    for arg do
        case "$arg" in
            */COMMIT_EDITMSG) printf 'COMMIT_EDITMSG\n' ;;
            *) printf '<%s>\n' "$arg" ;;
        esac
    done
    git ls-files --stage
} >> hook-log
"#
    .replace("CHECKOUT", &sh_path(&repo.tree.path));
    hook(
        &repo,
        "pre-commit",
        &format!(
            r#"
printf 'pre-commit\n' >> hook-log
{log}
printf 'fixed by hook\n' > readme.txt
git add readme.txt extra.txt
git add -f .env
"#
        ),
    );
    hook(
        &repo,
        "prepare-commit-msg",
        &format!(
            r#"
printf 'prepare-commit-msg\n' >> hook-log
{log}
printf '\nPrepared by hook\n' >> "$1"
"#
        ),
    );
    hook(
        &repo,
        "commit-msg",
        &format!(
            r#"
printf 'commit-msg\n' >> hook-log
{log}
printf '\nChecked by hook\n' >> "$1"
"#
        ),
    );
    hook(
        &repo,
        "post-commit",
        &format!(
            r#"
printf 'post-commit\n' >> hook-log
{log}
exit 17
"#
        ),
    );
    repo
}

#[test]
fn native_partial_commit_matches_terminal_hooks_and_reports_tree_and_message_changes() {
    for linked in [false, true] {
        let terminal = parity_repo(linked);
        let app = parity_repo(linked);
        terminal.perform(&["add", "--", "new.txt"]);
        let committed = crate::git_binary::command()
            .current_dir(&terminal.tree.path)
            .env_clear()
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("PATH", "/usr/bin:/bin")
            .args([
                "commit",
                "--only",
                "-m",
                "Review from Mossband",
                "--",
                "readme.txt",
                "new.txt",
            ])
            .output()
            .unwrap();
        assert!(committed.status.success(), "{committed:?}");
        let before_review = app.index();
        let (review, _) = reviewed(
            app.action(Action::Prepare {
                files: vec![pick("readme.txt"), pick("new.txt")],
            })
            .unwrap(),
        );
        assert_eq!(review.execution.hooks, COMMIT_HOOKS);
        assert_eq!(app.index(), before_review);
        assert!(!app.tree.path.join("hook-log").exists());
        let Answer::Committed {
            effects: Some(effects),
            index_warning: false,
            ..
        } = app.commit(&review).unwrap()
        else {
            panic!("expected a committed receipt");
        };
        let effects = serde_json::to_value(effects).unwrap();
        assert_eq!(
            effects["changedPaths"],
            serde_json::json!([".env", "extra.txt", "readme.txt"])
        );
        let actual = effects["actualPatch"].as_str().unwrap();
        assert!(actual.contains("fixed by hook"));
        assert!(!actual.contains("FIXTURE_PRIVATE_TEXT"));
        assert_eq!(effects["postCommitProblem"], true);
        assert!(effects["actualMessage"]
            .as_str()
            .unwrap()
            .contains("Checked by hook"));

        for args in [
            &["rev-parse", "HEAD^{tree}"][..],
            &["log", "-1", "--format=%B"],
            &["ls-files", "--stage", "-v", "-z"],
            &["status", "--porcelain=v1", "-z"],
        ] {
            assert_eq!(terminal.git(args), app.git(args), "different for {args:?}");
        }
        for name in ["keep.txt", "readme.txt", "extra.txt", "new.txt"] {
            assert_eq!(
                fs::read(terminal.tree.path.join(name)).unwrap(),
                fs::read(app.tree.path.join(name)).unwrap()
            );
        }
        let log = |repo: &Repo| {
            fs::read_to_string(repo.tree.path.join("hook-log"))
                .unwrap()
                .replace(repo.tree.path.to_str().unwrap(), "<checkout>")
                .replace(&sh_path(&repo.tree.path), "<checkout>")
        };
        assert_eq!(log(&app), log(&terminal));
        assert!(!app.tree.admin.join("index.lock").exists());
        assert!(matches!(
            app.commit(&review).unwrap(),
            Answer::Committed { .. }
        ));
        assert_eq!(log(&app), log(&terminal));

        // Simulate losing the result before the app reconciles the journal.
        let record = app
            .fixture
            .data
            .join("commit-attempts")
            .join(format!("{}.json", app.tree.checkout().unwrap()));
        let mut pending: serde_json::Value =
            serde_json::from_slice(&fs::read(&record).unwrap()).unwrap();
        pending["result"] = serde_json::Value::Null;
        transaction::store(&record, &pending).unwrap();
        assert!(matches!(
            app.action(Action::Status).unwrap(),
            Answer::Committed {
                effects: Some(_),
                ..
            }
        ));
        assert_eq!(log(&app), log(&terminal));
    }
}

#[test]
fn hook_url_credentials_are_absent_from_the_error_and_saved_report() {
    let repo = Repo::new(false);
    repo.write("readme.txt", "reviewed\n");
    hook(
        &repo,
        "pre-commit",
        "echo 'failed https://test:hook-password@example.test/repo?token=hook-query' >&2\nexit 1",
    );
    let (review, _) = reviewed(repo.prepare("readme.txt").unwrap());
    let error = repo.commit(&review).unwrap_err();
    assert_eq!(error.code, Code::CommitHookFailed);
    let report = repo
        .fixture
        .data
        .join("commit-attempts")
        .join(format!("{}.report.json", repo.tree.checkout().unwrap()));
    for output in [
        serde_json::to_string(&error).unwrap(),
        fs::read_to_string(report).unwrap(),
    ] {
        assert!(output.contains("failed"));
        assert!(!output.contains("hook-password"));
        assert!(!output.contains("hook-query"));
    }
}

#[test]
fn prepublication_hook_failures_keep_worktree_edits_and_never_retry_the_attempt() {
    for name in &COMMIT_HOOKS[..3] {
        let repo = Repo::new(true);
        repo.write("readme.txt", "reviewed\n");
        hook(
            &repo,
            name,
            r#"
echo once >> hook-log
printf 'worktree edit\n' > readme.txt
printf '\23331mrejected\033[0m\nsecond line\007\n' >&2
head -c 20000 /dev/zero | tr '\000' 'x' >&2
exit 11
"#,
        );
        let head = repo.git(&["rev-parse", "HEAD"]);
        let before = repo.index();
        let (review, _) = reviewed(repo.prepare("readme.txt").unwrap());
        let error = repo.commit(&review).unwrap_err();
        assert_eq!(error.code, Code::CommitHookFailed, "{error:?}");
        assert_eq!(error.value.as_deref(), Some(*name));
        let safe = serde_json::to_value(error).unwrap();
        let output = safe["cause"]["detail"].as_str().unwrap();
        assert!(!output.contains('\u{1b}'));
        assert!(output.starts_with("rejected\nsecond line\\u{7}\n"));
        assert!(output.len() < 12_100);
        assert_eq!(repo.git(&["rev-parse", "HEAD"]), head);
        assert_eq!(repo.index(), before);
        assert_eq!(
            fs::read(repo.tree.path.join("readme.txt")).unwrap(),
            b"worktree edit\n"
        );
        assert!(matches!(
            repo.commit(&review).unwrap(),
            Answer::NotCommitted { .. }
        ));
        assert_eq!(
            fs::read(repo.tree.path.join("hook-log")).unwrap(),
            b"once\n"
        );
    }
}

#[test]
fn rollback_preserves_the_replaced_index_and_reports_all_retained_staging() {
    let repo = Repo::new(true);
    repo.write("new.txt", "reviewed new file\n");
    repo.write("restaged.txt", "reviewed then replaced\n");
    repo.write("same.txt", "externally restaged with identical content\n");
    repo.write("keep.txt", "already staged\n");
    repo.perform(&["add", "keep.txt"]);
    repo.write("keep.txt", "unrelated worktree content\n");
    hook(
        &repo,
        "pre-commit",
        "printf 'hook rewrite\n' > new.txt\nexit 5",
    );
    let head = repo.git(&["rev-parse", "HEAD"]);
    let unrelated = repo.git(&["ls-files", "-v", "--stage", "--debug", "--", "keep.txt"]);
    let (review, _) = reviewed(
        repo.action(Action::Prepare {
            files: vec![pick("new.txt"), pick("restaged.txt"), pick("same.txt")],
        })
        .unwrap(),
    );
    let path = repo.tree.path.clone();
    native::AFTER_GIT.with(|callback| {
        callback.replace(Some(Box::new(move || {
            fs::write(
                path.join("restaged.txt"),
                "new content from another writer\n",
            )
            .unwrap();
            fs::write(path.join("outside.txt"), "added concurrently\n").unwrap();
            fixture_git(
                &path,
                &["add", "--", "restaged.txt", "same.txt", "outside.txt"],
            );
        })));
    });
    let Answer::NotCommitted {
        problem: Some(problem),
        retained_staging,
        ..
    } = repo.commit(&review).unwrap()
    else {
        panic!("expected failure with retained staging");
    };
    assert_eq!(problem.code, Code::CommitHookFailed);
    assert_eq!(retained_staging, ["new.txt", "restaged.txt", "same.txt"]);
    assert_eq!(repo.git(&["rev-parse", "HEAD"]), head);
    assert_eq!(repo.git(&["show", ":new.txt"]), b"reviewed new file\n");
    assert_eq!(
        repo.git(&["show", ":same.txt"]),
        b"externally restaged with identical content\n"
    );
    assert_eq!(
        repo.git(&["show", ":restaged.txt"]),
        b"new content from another writer\n"
    );
    assert_eq!(repo.git(&["show", ":outside.txt"]), b"added concurrently\n");
    assert_eq!(
        repo.git(&["ls-files", "-v", "--stage", "--debug", "--", "keep.txt"]),
        unrelated
    );
    assert_eq!(
        fs::read(repo.tree.path.join("new.txt")).unwrap(),
        b"hook rewrite\n"
    );
}

#[test]
fn rollback_keeps_a_replacement_index_with_identical_bytes() {
    let repo = Repo::new(false);
    repo.write("new.txt", "reviewed\n");
    hook(&repo, "pre-commit", "exit 5");
    let (review, _) = reviewed(repo.prepare("new.txt").unwrap());
    let index = repo.tree.admin.join("index");
    native::AFTER_GIT.with(|callback| {
        callback.replace(Some(Box::new(move || {
            let replacement = index.with_extension("writer");
            fs::copy(&index, &replacement).unwrap();
            fs::rename(replacement, index).unwrap();
        })));
    });
    let Answer::NotCommitted {
        retained_staging, ..
    } = repo.commit(&review).unwrap()
    else {
        panic!("expected a failed commit with staging to review");
    };
    assert_eq!(retained_staging, ["new.txt"]);
    assert_eq!(repo.git(&["ls-files", "--", "new.txt"]), b"new.txt\n");
}

#[test]
fn a_failed_prepublication_hook_can_roll_back_after_an_external_branch_rename() {
    let repo = Repo::new(false);
    repo.write("new.txt", "reviewed\n");
    hook(&repo, "pre-commit", "exit 5");
    let head = repo.git(&["rev-parse", "HEAD"]);
    let (review, _) = reviewed(repo.prepare("new.txt").unwrap());
    let path = repo.tree.path.clone();
    native::AFTER_GIT.with(|callback| {
        callback.replace(Some(Box::new(move || {
            fixture_git(&path, &["branch", "-m", "renamed"])
        })));
    });
    assert_eq!(
        repo.commit(&review).unwrap_err().code,
        Code::CommitHookFailed
    );
    assert_eq!(repo.git(&["rev-parse", "HEAD"]), head);
    assert_eq!(repo.git(&["symbolic-ref", "HEAD"]), b"refs/heads/renamed\n");
    assert_eq!(repo.git(&["ls-files", "--", "new.txt"]), b"");
}

#[test]
fn a_foreign_index_lock_blocks_rollback_and_status_retries_only_the_cleanup() {
    let repo = Repo::new(true);
    repo.write("new.txt", "reviewed new file\n");
    hook(&repo, "commit-msg", "echo once >> ran-hook\nexit 5");
    let (review, _) = reviewed(repo.prepare("new.txt").unwrap());
    let foreign = repo.tree.admin.join("index.lock");
    let lock = foreign.clone();
    native::AFTER_GIT.with(|callback| {
        callback.replace(Some(Box::new(move || {
            fs::write(lock, "another Git writer").unwrap()
        })));
    });
    let Answer::Blocked { problem, receipt } = repo.commit(&review).unwrap() else {
        panic!("expected blocked cleanup");
    };
    assert_eq!(problem.code, Code::CommitStageRollback);
    assert!(
        matches!(*receipt, Answer::NotCommitted { problem: Some(problem), .. } if problem.code == Code::CommitHookFailed)
    );
    assert_eq!(fs::read(&foreign).unwrap(), b"another Git writer");
    assert_eq!(repo.git(&["ls-files", "--", "new.txt"]), b"new.txt\n");
    assert!(matches!(
        repo.commit(&review).unwrap(),
        Answer::Blocked { .. }
    ));
    fs::remove_file(foreign).unwrap();
    assert!(matches!(
        repo.action(Action::Status).unwrap(),
        Answer::NotCommitted { .. }
    ));
    assert_eq!(repo.git(&["ls-files", "--", "new.txt"]), b"");
    assert_eq!(
        fs::read(repo.tree.path.join("ran-hook")).unwrap(),
        b"once\n"
    );
}

#[test]
fn recovery_after_the_staging_rename_requires_proof_of_ownership() {
    for intervening_writer in [false, true] {
        let repo = Repo::new(true);
        repo.write("new.txt", "reviewed new file\n");
        hook(&repo, "pre-commit", "touch ran-hook");
        let (review, _) = reviewed(repo.prepare("new.txt").unwrap());
        native::AFTER_SWAP.with(|callback| {
            callback.replace(Some(Box::new(|| panic!("interrupted after index rename"))));
        });
        let interrupted =
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| repo.commit(&review)));
        assert!(interrupted.is_err());
        assert!(!repo.tree.path.join("ran-hook").exists());
        assert_eq!(repo.git(&["ls-files", "--", "new.txt"]), b"new.txt\n");
        if intervening_writer {
            repo.write("other.txt", "stage from another writer\n");
            repo.perform(&["add", "--", "other.txt"]);
        }
        let Answer::NotCommitted {
            retained_staging, ..
        } = repo.action(Action::Status).unwrap()
        else {
            panic!("expected a recovered and unpublished attempt");
        };
        if intervening_writer {
            assert_eq!(retained_staging, ["new.txt"]);
            assert_eq!(
                repo.git(&["ls-files", "--", "new.txt", "other.txt"]),
                b"new.txt\nother.txt\n"
            );
        } else {
            assert!(retained_staging.is_empty());
            assert_eq!(repo.git(&["ls-files", "--", "new.txt"]), b"");
        }
        assert!(!repo.tree.admin.join("index.lock").exists());
    }
}

/// What a commit answers after the app ended Git. Unix asks Git to stop, and it takes its lock
/// with it. Windows can only end it, so the lock stays, and staging is undone after the user has
/// looked and removed it.
fn ended(repo: &Repo, result: Result<Answer, Fault>, code: Code) {
    if cfg!(unix) {
        assert_eq!(result.unwrap_err().code, code);
        return;
    }
    let Answer::Blocked { problem, receipt } = result.unwrap() else {
        panic!("expected Git's lock to block the cleanup");
    };
    assert_eq!(problem.code, Code::CommitStageRollback);
    assert!(
        matches!(*receipt, Answer::NotCommitted { problem: Some(problem), .. } if problem.code == code)
    );
    fs::remove_file(repo.tree.admin.join("index.lock")).unwrap();
    assert!(matches!(
        repo.action(Action::Status).unwrap(),
        Answer::NotCommitted { .. }
    ));
}

#[test]
fn timed_out_hook_releases_our_new_staging_without_losing_working_files() {
    let repo = Repo::new(false);
    repo.write("new.txt", "reviewed\n");
    hook(
        &repo,
        "pre-commit",
        "printf 'formatted\n' > new.txt\nsleep 120",
    );
    let before = repo.git(&["ls-files", "--stage", "-v", "-z"]);
    let (review, _) = reviewed(repo.prepare("new.txt").unwrap());
    // Windows takes seconds to start a hook's shell, and the hook has to have written first.
    let patience = Duration::from_millis(if cfg!(windows) { 15_000 } else { 750 });
    let result = native::with_deadline(patience, || repo.commit(&review));
    ended(&repo, result, Code::CommitRunTimeout);
    assert_eq!(repo.git(&["ls-files", "--stage", "-v", "-z"]), before);
    assert_eq!(
        fs::read(repo.tree.path.join("new.txt")).unwrap(),
        b"formatted\n"
    );
    assert!(!repo.tree.admin.join("index.lock").exists());
}

#[test]
fn hook_changes_after_review_require_another_confirmation() {
    let repo = Repo::new(true);
    repo.write("readme.txt", "reviewed\n");
    hook(&repo, "pre-commit", "touch first");
    let (review, _) = reviewed(repo.prepare("readme.txt").unwrap());
    hook(&repo, "pre-commit", "touch second");
    assert_eq!(
        repo.commit(&review).unwrap_err().code,
        Code::CommitSetupChanged
    );
    assert!(!repo.tree.path.join("first").exists());
    assert!(!repo.tree.path.join("second").exists());
}

#[test]
fn cancel_stops_git_and_hook_children_and_a_second_confirmation_is_busy() {
    let repo = Repo::new(true);
    repo.write("new.txt", "reviewed\n");
    hook(
        &repo,
        "pre-commit",
        &format!("sleep 120 &\n{}\nwait", sh_save_last_pid("child-pid")),
    );
    let head = repo.git(&["rev-parse", "HEAD"]);
    let index = repo.git(&["ls-files", "-v", "--stage", "--debug", "-z"]);
    let (review, _) = reviewed(repo.prepare("new.txt").unwrap());
    std::thread::scope(|scope| {
        let result = scope.spawn(|| repo.commit(&review));
        let setup_deadline = std::time::Instant::now() + Duration::from_secs(30);
        let pid = loop {
            if let Some(pid) = fs::read_to_string(repo.tree.path.join("child-pid"))
                .ok()
                .and_then(|value| value.trim().parse::<u32>().ok())
            {
                break pid;
            }
            assert!(
                std::time::Instant::now() < setup_deadline,
                "hook did not start"
            );
            std::thread::sleep(Duration::from_millis(15));
        };
        let deadline = std::time::Instant::now() + Duration::from_secs(8);
        // Taken before Cancel, while the sleep surely runs.
        let child = Held::new(pid);
        struct Cleanup<'a>(&'a Held);
        impl Drop for Cleanup<'_> {
            fn drop(&mut self) {
                self.0.end();
            }
        }
        let cleanup = Cleanup(&child);
        assert_eq!(repo.commit(&review).unwrap_err().code, Code::CommitBusy);
        let attempt = "00000000-0000-4000-8000-000000000001".to_owned();
        loop {
            let progress = repo
                .action(Action::Progress {
                    attempt: attempt.clone(),
                })
                .unwrap();
            if let Answer::Progress {
                active: true,
                hook: Some(hook),
                seconds: 1..,
            } = progress
            {
                assert_eq!(hook, "pre-commit");
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "no elapsed hook progress: {progress:?}"
            );
            std::thread::sleep(Duration::from_millis(15));
        }
        assert!(matches!(
            repo.action(Action::Cancel { attempt }).unwrap(),
            Answer::Done
        ));
        ended(&repo, result.join().unwrap(), Code::CommitCanceled);
        let deadline = std::time::Instant::now() + Duration::from_secs(8);
        while child.runs() {
            assert!(std::time::Instant::now() < deadline, "hook child survived");
            std::thread::sleep(Duration::from_millis(15));
        }
        std::mem::forget(cleanup);
    });
    assert_eq!(repo.git(&["rev-parse", "HEAD"]), head);
    assert_eq!(
        repo.git(&["ls-files", "-v", "--stage", "--debug", "-z"]),
        index
    );
    assert!(!repo.tree.admin.join("index.lock").exists());
}

#[test]
fn an_early_cancellation_is_kept_until_the_confirmed_attempt_starts() {
    let repo = Repo::new(true);
    repo.write("readme.txt", "reviewed\n");
    hook(&repo, "pre-commit", "touch ran-hook");
    let (review, _) = reviewed(repo.prepare("readme.txt").unwrap());
    let attempt = "00000000-0000-4000-8000-000000000001".to_owned();
    assert!(matches!(
        repo.action(Action::Cancel { attempt }).unwrap(),
        Answer::Done
    ));
    assert_eq!(repo.commit(&review).unwrap_err().code, Code::CommitCanceled);
    assert!(!repo.tree.path.join("ran-hook").exists());
    assert!(matches!(
        repo.commit(&review).unwrap(),
        Answer::NotCommitted { .. }
    ));
}

#[test]
fn a_commit_is_recovered_from_head_if_a_post_commit_hook_renames_the_branch() {
    let repo = Repo::new(true);
    repo.write("readme.txt", "reviewed\n");
    hook(&repo, "post-commit", "git branch -m renamed");
    let (review, _) = reviewed(repo.prepare("readme.txt").unwrap());
    let Answer::Committed {
        effects: Some(effects),
        ..
    } = repo.commit(&review).unwrap()
    else {
        panic!("expected an existing commit");
    };
    assert_eq!(
        serde_json::to_value(effects).unwrap()["branchUnverified"],
        true
    );
    assert_eq!(repo.git(&["symbolic-ref", "HEAD"]), b"refs/heads/renamed\n");
    assert_eq!(repo.git(&["show", "HEAD:readme.txt"]), b"reviewed\n");
}

#[test]
fn reports_a_reviewed_path_that_a_hook_dropped_from_the_candidate() {
    let repo = Repo::new(true);
    repo.write("other.txt", "initial\n");
    repo.perform(&["add", "other.txt"]);
    repo.perform(&["commit", "-m", "second file"]);
    repo.write("readme.txt", "reviewed\n");
    repo.write("other.txt", "also reviewed\n");
    hook(&repo, "pre-commit", "git restore --staged -- readme.txt");
    let (review, _) = reviewed(
        repo.action(Action::Prepare {
            files: vec![pick("readme.txt"), pick("other.txt")],
        })
        .unwrap(),
    );
    let Answer::Committed {
        effects: Some(effects),
        ..
    } = repo.commit(&review).unwrap()
    else {
        panic!("expected an existing commit");
    };
    assert_eq!(
        serde_json::to_value(effects).unwrap()["omittedPaths"],
        serde_json::json!(["readme.txt"])
    );
    assert_eq!(repo.git(&["show", "HEAD:readme.txt"]), b"original\n");
    assert_eq!(
        fs::read(repo.tree.path.join("readme.txt")).unwrap(),
        b"reviewed\n"
    );
}

#[test]
fn a_linked_worktree_uses_the_common_hook_directory() {
    let repo = Repo::new(true);
    repo.write("readme.txt", "reviewed\n");
    repo.perform(&["config", "--unset", "core.hooksPath"]);
    let hooks = repo.fixture.repo.join(".git/hooks");
    fs::create_dir_all(&hooks).unwrap();
    let hook = hooks.join("pre-commit");
    // Git for Windows' shell names folders its own way unless it is asked for the system's.
    let here = if cfg!(windows) { "pwd -W" } else { "pwd" };
    fs::write(&hook, format!("#!/bin/sh\n{here} > ran-in\n")).unwrap();
    make_executable(&hook);

    let (review, _) = reviewed(repo.prepare("readme.txt").unwrap());
    assert_eq!(review.execution.hooks, ["pre-commit"]);
    assert!(!repo.tree.path.join("ran-in").exists());
    assert!(matches!(
        repo.commit(&review).unwrap(),
        Answer::Committed { .. }
    ));
    let ran_in = fs::read_to_string(repo.tree.path.join("ran-in")).unwrap();
    assert_eq!(
        fs::canonicalize(ran_in.trim()).unwrap(),
        fs::canonicalize(&repo.tree.path).unwrap()
    );
}

#[test]
fn successful_git_exit_cleans_up_a_background_child_with_closed_pipes() {
    let repo = Repo::new(false);
    repo.write("readme.txt", "reviewed\n");
    hook(
        &repo,
        "post-commit",
        &format!(
            "sleep 120 </dev/null >/dev/null 2>&1 &\n{}",
            sh_save_last_pid("child-pid")
        ),
    );
    let (review, _) = reviewed(repo.prepare("readme.txt").unwrap());
    assert!(matches!(
        repo.commit(&review).unwrap(),
        Answer::Committed { .. }
    ));
    let pid: u32 = fs::read_to_string(repo.tree.path.join("child-pid"))
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while process_runs(pid) {
        if std::time::Instant::now() >= deadline {
            end_process(pid);
            panic!("post-commit left a running child");
        }
        thread::sleep(Duration::from_millis(15));
    }
}

#[cfg(target_os = "macos")]
#[test]
fn ssh_signing_uses_an_isolated_unlocked_agent_and_refuses_a_missing_key() {
    let repo = Repo::new(false);
    let key = repo.fixture.dir.path().join("fixture-key");
    let socket = repo.tree.path.join("test-agent.sock");
    let isolated = |tool: &str| {
        let mut command = Command::new(tool);
        command
            .env_clear()
            .env("HOME", repo.fixture.dir.path())
            .env("PATH", "/usr/bin:/bin")
            .env("SSH_AUTH_SOCK", &socket)
            .env("SSH_ASKPASS_REQUIRE", "never");
        command
    };
    assert!(isolated("/usr/bin/ssh-keygen")
        .args(["-q", "-t", "ed25519", "-N", ""])
        .arg("-f")
        .arg(&key)
        .status()
        .unwrap()
        .success());
    struct Agent(std::process::Child);
    impl Drop for Agent {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    let _agent = Agent(
        isolated("/usr/bin/ssh-agent")
            .args(["-D", "-a"])
            .arg(&socket)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let setup_deadline = std::time::Instant::now() + Duration::from_secs(30);
    while !socket.exists() {
        assert!(
            std::time::Instant::now() < setup_deadline,
            "test SSH agent did not start"
        );
        thread::sleep(Duration::from_millis(15));
    }
    assert!(isolated("/usr/bin/ssh-add")
        .arg(&key)
        .output()
        .unwrap()
        .status
        .success());
    let pubkey = key.with_extension("pub");
    repo.perform(&["config", "user.signingkey", pubkey.to_str().unwrap()]);
    repo.perform(&["config", "gpg.format", "ssh"]);
    repo.perform(&["config", "commit.gpgsign", "true"]);

    repo.write("signed.txt", "signed new file\n");
    let (review, _) = reviewed(repo.prepare("signed.txt").unwrap());
    assert_eq!(review.execution.signing.as_deref(), Some("ssh"));
    assert!(matches!(
        repo.commit(&review).unwrap(),
        Answer::Committed { .. }
    ));
    let object = repo.git(&["cat-file", "commit", "HEAD"]);
    assert!(String::from_utf8_lossy(&object).contains("gpgsig -----BEGIN SSH SIGNATURE-----"));
    assert_eq!(repo.git(&["show", "HEAD:signed.txt"]), b"signed new file\n");
    let head = repo.git(&["rev-parse", "HEAD"]);
    assert!(isolated("/usr/bin/ssh-add")
        .arg("-D")
        .output()
        .unwrap()
        .status
        .success());

    repo.write("unsigned.txt", "should be refused\n");
    let (review, _) = reviewed(repo.prepare("unsigned.txt").unwrap());
    let error = repo
        .send(&review, "00000000-0000-4000-8000-000000000007")
        .unwrap_err();
    assert_eq!(error.code, Code::CommitSigning, "{error:?}");
    assert_eq!(repo.git(&["rev-parse", "HEAD"]), head);
    assert_eq!(repo.git(&["ls-files", "--", "unsigned.txt"]), b"");
}

// Windows refuses a signed commit before any key is looked for; the test below says that.
#[cfg(unix)]
#[test]
fn ssh_signing_does_not_run_a_default_key_command() {
    let repo = Repo::new(false);
    repo.write("readme.txt", "reviewed\n");
    repo.perform(&["config", "gpg.format", "ssh"]);
    repo.perform(&["config", "commit.gpgsign", "true"]);
    repo.perform(&[
        "config",
        "gpg.ssh.defaultKeyCommand",
        "touch default-key-ran",
    ]);
    let (review, _) = reviewed(repo.prepare("readme.txt").unwrap());
    assert_eq!(review.execution.signing.as_deref(), Some("ssh"));
    assert_eq!(repo.commit(&review).unwrap_err().code, Code::CommitSigning);
    assert!(!repo.tree.path.join("default-key-ran").exists());
}

#[cfg(windows)]
#[test]
fn a_signed_commit_is_refused_before_anything_is_written() {
    let repo = Repo::new(false);
    repo.write("readme.txt", "reviewed\n");
    let (review, _) = reviewed(repo.prepare("readme.txt").unwrap());
    repo.perform(&["config", "gpg.format", "ssh"]);
    repo.perform(&["config", "commit.gpgsign", "true"]);
    repo.perform(&[
        "config",
        "gpg.ssh.defaultKeyCommand",
        "touch default-key-ran",
    ]);
    let index = repo.index();
    let head = repo.git(&["rev-parse", "HEAD"]);
    let objects = repo.git(&["count-objects"]);
    assert_eq!(repo.commit(&review).unwrap_err().code, Code::CommitSigning);
    assert_eq!(
        repo.prepare("readme.txt").unwrap_err().code,
        Code::CommitSigning
    );
    assert_eq!(repo.index(), index);
    assert_eq!(repo.git(&["rev-parse", "HEAD"]), head);
    assert_eq!(repo.git(&["count-objects"]), objects);
    // Preparing made the folder for the lock; no attempt is recorded in it.
    let attempts = fs::read_dir(repo.fixture.data.join("commit-attempts")).unwrap();
    assert!(attempts
        .map(|entry| entry.unwrap().path())
        .all(|path| path.extension().is_none_or(|kind| kind != "json")));
    assert!(!repo.tree.admin.join("index.lock").exists());
    assert!(!repo.tree.path.join("default-key-ran").exists());
}

#[test]
fn commits_a_crlf_file_under_autocrlf_as_git_itself_does() {
    // Git for Windows sets core.autocrlf=true by default.
    commits_crlf_as_git_does(true, "");
}

#[test]
fn commits_crlf_files_under_line_ending_attributes_as_git_itself_does() {
    for attributes in [
        "* text=auto\n",
        "* text=auto eol=lf\n",
        "*.txt text\n",
        "*.txt eol=crlf\n",
    ] {
        for autocrlf in [false, true] {
            commits_crlf_as_git_does(autocrlf, attributes);
        }
    }
}

#[test]
fn ident_encoding_and_unknown_attribute_values_still_refuse_crlf() {
    for attributes in [
        "* text=auto ident\n",
        "* text=auto working-tree-encoding=UTF-16\n",
        "* text=auto filter=lfs\n",
        "* text=sometimes eol=lf\n",
        "* eol=cr\n",
    ] {
        let repo = Repo::new(false);
        repo.write(".gitattributes", attributes);
        repo.write("readme.txt", "changed $Id$\r\n");
        let refused = repo.prepare("readme.txt").unwrap_err();
        assert_eq!(refused.code, Code::CommitFilter, "{attributes}");
    }
}

#[test]
fn refuses_when_the_held_crlf_file_may_count_as_binary() {
    let repo = Repo::new(false);
    repo.write("readme.txt", "lone\rreturn\r\n");
    repo.perform(&["add", "--", "readme.txt"]);
    repo.perform(&["commit", "-qm", "Binary to Git"]);
    repo.write(".gitattributes", "* text=auto\n");
    repo.write("readme.txt", "changed\r\n");
    let refused = repo.prepare("readme.txt").unwrap_err();
    assert_eq!(refused.code, Code::CommitFilter);
}

fn commits_crlf_as_git_does(autocrlf: bool, attributes: &str) {
    for native in [false, true] {
        let repo = || {
            let repo = Repo::new(false);
            if native {
                hook(&repo, "pre-commit", "exit 0");
            }
            // One file Git already holds with CRLF, which it then leaves so.
            repo.write("kept.txt", "old\r\n");
            repo.perform(&["add", "--", "kept.txt"]);
            repo.perform(&["commit", "-qm", "CRLF in the repository"]);
            let autocrlf = if autocrlf { "true" } else { "false" };
            repo.perform(&["config", "core.autocrlf", autocrlf]);
            if !attributes.is_empty() {
                repo.write(".gitattributes", attributes);
            }
            repo.write("readme.txt", "first\r\nsecond\r\n");
            repo.write("new.txt", "new\r\nmixed\n");
            repo.write("kept.txt", "changed\r\n");
            repo
        };
        let names = ["readme.txt", "new.txt", "kept.txt"];
        let files = || names.map(pick).into_iter().collect();
        let app = repo();
        if cfg!(unix) {
            // Elsewhere the conversion is somebody's own choice, and a commit is still refused.
            let refused = app.action(Action::Prepare { files: files() });
            assert_eq!(refused.unwrap_err().code, Code::CommitFilter);
            return;
        }
        let terminal = repo();
        terminal.perform(&["add", "--", "readme.txt", "new.txt", "kept.txt"]);
        terminal.perform(&["commit", "-qm", "Review from Mossband"]);
        // The review and the commit each run many Git programs within one limit, which a loaded
        // Windows runner used up. This test is about the bytes, not the time.
        let asked = std::time::Instant::now();
        let prepared = super::super::with_read_time(Duration::from_secs(60), || {
            app.action(Action::Prepare { files: files() })
        });
        eprintln!("the review took {:?}", asked.elapsed());
        let (review, _) = reviewed(prepared.unwrap());
        let Answer::Committed {
            effects,
            index_warning: false,
            ..
        } = super::super::with_read_time(Duration::from_secs(60), || app.commit(&review)).unwrap()
        else {
            panic!("expected a committed receipt");
        };
        // With hooks, what they left is reported: CRLF on disk is not a later edit.
        if let Some(effects) = effects {
            let effects = serde_json::to_value(effects).unwrap();
            assert_eq!(effects["workingPaths"], serde_json::json!([]));
        }
        for args in [
            &["rev-parse", "HEAD^{tree}"][..],
            &["show", "HEAD:readme.txt"],
            &["show", "HEAD:kept.txt"],
            &[
                // `status` may warn about the line endings it would convert.
                "-c",
                "core.safecrlf=false",
                "status",
                "--porcelain=v1",
                "-z",
                "--",
                "readme.txt",
                "new.txt",
                "kept.txt",
            ],
        ] {
            assert_eq!(
                terminal.git(args),
                app.git(args),
                "different for {args:?} with {attributes:?}, autocrlf {autocrlf}"
            );
        }
        assert_eq!(app.git(&["show", "HEAD:readme.txt"]), b"first\nsecond\n");
    }
}

#[test]
fn tells_why_repository_states_and_unsupported_hooks_block_commits() {
    let repo = Repo::new(false);
    let verify = |code| assert_eq!(repo.action(Action::Status).unwrap_err().code, code);
    let index = repo.tree.admin.join("index.lock");
    fs::write(&index, b"other process").unwrap();
    verify(Code::CommitLocked);
    assert_eq!(fs::read(&index).unwrap(), b"other process");
    fs::remove_file(index).unwrap();
    for name in ["MERGE_HEAD", "rebase-merge", "CHERRY_PICK_HEAD"] {
        let mark = repo.tree.admin.join(name);
        fs::write(&mark, b"").unwrap();
        verify(Code::CommitOperation);
        fs::remove_file(mark).unwrap();
    }

    repo.perform(&["config", "user.name", ""]);
    verify(Code::CommitIdentity);
    repo.perform(&["config", "user.name", "Fixture"]);
    repo.perform(&["config", "commit.gpgsign", "true"]);
    repo.write("readme.txt", "reviewed\n");
    if cfg!(windows) {
        assert_eq!(
            repo.prepare("readme.txt").unwrap_err().code,
            Code::CommitSigning
        );
    } else {
        let (signed, _) = reviewed(repo.prepare("readme.txt").unwrap());
        assert_eq!(signed.execution.signing.as_deref(), Some("openpgp"));
    }
    repo.perform(&["config", "commit.gpgsign", "false"]);
    repo.perform(&["config", "core.fsmonitor", "./external-fsmonitor"]);
    verify(Code::CommitHook);
    repo.perform(&["config", "--unset", "core.fsmonitor"]);
    let hooks = repo.tree.admin.join("test-hooks");
    fs::create_dir(&hooks).unwrap();
    let hook = hooks.join("reference-transaction");
    fs::write(&hook, b"#!/bin/sh\ntouch HOOK_RAN\n").unwrap();
    make_executable(&hook);
    repo.perform(&["config", "core.hooksPath", hooks.to_str().unwrap()]);
    verify(Code::CommitHook);
    assert!(!repo.tree.path.join("HOOK_RAN").exists());
    fs::remove_file(hook).unwrap();

    let head = repo.git(&["rev-parse", "HEAD:readme.txt"]);
    let head = object_line(&head).unwrap();
    let lines = format!("100644 {head} 1\tconflict.txt\n100644 {head} 2\tconflict.txt\n");
    git_output(
        &repo.tree.path,
        &["update-index", "--index-info"],
        TIME,
        Some(lines.into_bytes()),
        true,
    )
    .unwrap();
    verify(Code::CommitConflict);
    repo.perform(&["update-index", "--force-remove", "conflict.txt"]);
    repo.perform(&["switch", "--detach"]);
    verify(Code::CommitDetached);
}
