use super::*;
use crate::workspace::tests::{fixture_git, Fixture};
use std::os::unix::fs::{symlink, PermissionsExt};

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
    transaction::BEFORE_FINAL_CHECK.with(|callback| {
        callback.replace(Some(Box::new(move || {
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
    fs::set_permissions(
        repo.tree.path.join(&path),
        fs::Permissions::from_mode(0o755),
    )
    .unwrap();
    let files = vec![pick("readme.txt"), pick(&path)];
    let (review, patches) = reviewed(repo.action(Action::Prepare { files }).unwrap());
    assert!(patches[0].new_mode.is_none());
    assert_eq!(patches[1].new_mode.as_deref(), Some("100755"));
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
        .starts_with(b"100755 "));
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
fn permits_text_attributes_when_they_leave_the_reviewed_bytes_alone() {
    let repo = Repo::new(false);
    repo.write(".gitattributes", "*.txt text=auto\n");
    repo.write("readme.txt", "raw line\n");
    assert!(matches!(
        repo.prepare("readme.txt").unwrap(),
        Answer::Prepared { .. }
    ));
    repo.write("readme.txt", "different line\r\n");
    assert_eq!(
        repo.prepare("readme.txt").unwrap_err().code,
        Code::CommitFilter
    );
}

#[test]
fn tells_why_repository_states_hooks_signing_and_identity_block_commits() {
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
    verify(Code::CommitSigning);
    repo.perform(&["config", "commit.gpgsign", "false"]);
    repo.perform(&["config", "core.fsmonitor", "./external-fsmonitor"]);
    verify(Code::CommitHook);
    repo.perform(&["config", "--unset", "core.fsmonitor"]);
    let hooks = repo.tree.admin.join("test-hooks");
    fs::create_dir(&hooks).unwrap();
    let hook = hooks.join("pre-commit");
    fs::write(&hook, b"#!/bin/sh\ntouch HOOK_RAN\n").unwrap();
    fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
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
