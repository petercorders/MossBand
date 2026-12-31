use super::*;
use crate::test_support;
use crate::workspace::tests::{fixture_git, Fixture, BEFORE_REMOVAL};
use std::{cell::RefCell, collections::BTreeMap, rc::Rc};

/// Nothing in `folder` can be moved while the returned value lives.
#[cfg(unix)]
fn block_moves(folder: &Path, _: &Path) -> test_support::Denied {
    test_support::deny_changes(folder)
}

/// Windows moves no folder that a file is open in, so `inside` is held open.
#[cfg(windows)]
fn block_moves(_: &Path, inside: &Path) -> File {
    File::open(inside).unwrap()
}

/// A project with a remote that has everything, and a worktree made from it that is finished.
struct Lab {
    fixture: Fixture,
    workspace: Workspace,
    main: String,
    tree: Worktree,
}

/// Every file and folder below, with what is in it.
fn content(folder: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut found = BTreeMap::new();
    for entry in fs::read_dir(folder).unwrap() {
        let path = entry.unwrap().path();
        if fs::symlink_metadata(&path).unwrap().is_dir() {
            found.append(&mut content(&path));
            found.insert(path, Vec::new());
        } else {
            let bytes = fs::read(&path).unwrap();
            found.insert(path, bytes);
        }
    }
    found
}

impl Lab {
    fn new() -> Self {
        let fixture = Fixture::new(true);
        fs::write(fixture.repo.join(".gitignore"), ".env\nbuild/\n").unwrap();
        fixture_git(&fixture.repo, &["add", "."]);
        fixture_git(&fixture.repo, &["commit", "-qm", "ignore"]);
        let origin = fixture.repo.with_file_name("origin.git");
        let origin = origin.to_str().unwrap();
        fixture_git(&fixture.repo, &["init", "-q", "--bare", origin]);
        fixture_git(&fixture.repo, &["remote", "add", "origin", origin]);
        fixture_git(&fixture.repo, &["push", "-q", "origin", "main"]);
        let main = fixture.register().id;
        let workspace = fixture.workspace();
        let room = workspace.create(&main, "finished").unwrap();
        let tree = workspace.resolve(&room.id).unwrap();
        Self {
            fixture,
            workspace,
            main,
            tree,
        }
    }

    fn git(&self, args: &[&str]) {
        fixture_git(&self.tree.path, args);
    }

    fn write(&self, name: &str, text: &str) {
        let path = self.tree.path.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    fn commit(&self) {
        self.write("work.txt", "work\n");
        self.git(&["add", "--", "work.txt"]);
        self.git(&["commit", "-qm", "work"]);
    }

    fn look(&self) -> Removal {
        self.workspace.removal(&self.tree).unwrap()
    }

    fn codes(&self) -> Vec<Code> {
        self.look().blocks.iter().map(|block| block.code).collect()
    }

    /// Neither shown as removable nor removed by one who agrees all the same. Nothing is touched.
    fn keeps(&self, code: Code) -> Fault {
        let before = content(&self.tree.path);
        let look = self.look();
        assert_eq!(self.codes(), [code]);
        let refused = self.workspace.remove(&self.tree, &look.stamp).unwrap_err();
        assert_eq!(refused, look.blocks[0]);
        self.is_there(&before);
        refused
    }

    fn is_there(&self, before: &BTreeMap<PathBuf, Vec<u8>>) {
        assert!(*before == content(&self.tree.path), "something was touched");
        self.tree.verify().unwrap();
    }

    fn is_gone(&self) {
        assert!(!self.tree.path.exists() && !self.tree.admin.exists());
        let rooms = self.workspace.snapshot(false).unwrap().rooms;
        assert!(rooms.iter().all(|room| room.id != self.tree.id));
    }
}

#[test]
fn a_finished_worktree_goes_and_its_branch_and_commits_stay() {
    let lab = Lab::new();
    let other = lab.workspace.create(&lab.main, "other").unwrap();
    lab.commit();
    lab.git(&["push", "-q", "origin", "finished"]);
    lab.write(".env", "KEY=1\n");
    lab.write("build/deep/out.bin", "made\n");
    lab.write("build/reports/HEAD", "heading\n");
    lab.write("build/reports/objects", "a report\n");
    lab.write("build/reports/refs", "another report\n");
    let around = [
        content(&lab.fixture.repo.join(".git/refs")),
        content(&other.path),
    ];
    let git_link = fs::read(lab.tree.path.join(".git")).unwrap();

    let look = lab.look();
    assert_eq!(look.blocks, []);
    assert_eq!(look.branch.as_deref(), Some("finished"));
    // What Git would delete without a word is named, single files first.
    assert_eq!(look.ignored, [".env", "build/"]);
    lab.workspace.remove(&lab.tree, &look.stamp).unwrap();

    lab.is_gone();
    assert!(
        around
            == [
                content(&lab.fixture.repo.join(".git/refs")),
                content(&other.path)
            ]
    );
    fixture_git(&lab.fixture.repo, &["cat-file", "-e", "finished:work.txt"]);
    let commit = fs::read_to_string(lab.fixture.repo.join(".git/refs/heads/finished")).unwrap();
    assert_eq!(commit.trim(), look.commit);
    let kept = kept_folder(&lab);
    assert_eq!(fs::read(kept.join(".env")).unwrap(), b"KEY=1\n");
    assert_eq!(
        fs::read(kept.join("build/deep/out.bin")).unwrap(),
        b"made\n"
    );
    fixture_git(
        &lab.fixture.repo,
        &[
            "worktree",
            "add",
            "-q",
            lab.tree.path.to_str().unwrap(),
            "finished",
        ],
    );
    assert_eq!(fs::read(lab.tree.path.join("work.txt")).unwrap(), b"work\n");
    assert!(!kept.join(".git").exists());
    let saved_link = kept
        .join(kept.file_name().unwrap())
        .with_extension("git-link");
    assert_eq!(fs::read(saved_link).unwrap(), git_link);
}

#[test]
fn keeps_edited_staged_and_deleted_files() {
    let lab = Lab::new();
    lab.write("readme.txt", "edited\n");
    let fault = lab.keeps(Code::WorktreeEdited);
    assert_eq!(
        fault,
        counted(Code::WorktreeEdited, &["readme.txt".into()]).unwrap()
    );
    lab.git(&["add", "."]);
    lab.keeps(Code::WorktreeEdited);
    lab.git(&["reset", "-q", "--hard"]);
    fs::remove_file(lab.tree.path.join("readme.txt")).unwrap();
    lab.keeps(Code::WorktreeEdited);
    lab.git(&["reset", "-q", "--hard"]);
    assert_eq!(lab.codes(), []);
}

#[test]
fn keeps_new_files_also_where_the_settings_leave_them_out() {
    let lab = Lab::new();
    lab.write("notes/新 しい.txt", "only here\n");
    let fault = lab.keeps(Code::WorktreeUntracked);
    assert_eq!(fault.value.as_deref(), Some("1"));
    assert!(format!("{fault:?}").contains("notes/新 しい.txt"));
    lab.git(&["config", "status.showUntrackedFiles", "no"]);
    lab.keeps(Code::WorktreeUntracked);
}

#[test]
fn keeps_changes_that_git_was_told_not_to_see() {
    for mark in ["assume-unchanged", "skip-worktree"] {
        let lab = Lab::new();
        lab.git(&["update-index", &format!("--{mark}"), "readme.txt"]);
        lab.write("readme.txt", "mine\n");
        lab.keeps(Code::WorktreeHidden);
    }
    // What a sparse checkout leaves out is not there to lose.
    let lab = Lab::new();
    lab.git(&["sparse-checkout", "set", "--no-cone", "/.gitignore"]);
    assert!(!lab.tree.path.join("readme.txt").exists());
    assert_eq!(lab.codes(), []);
}

#[test]
fn keeps_commits_that_no_remote_has() {
    let lab = Lab::new();
    lab.commit();
    let fault = lab.keeps(Code::WorktreeUnpushed);
    assert_eq!(fault.value.as_deref(), Some("1"));
    // Another branch here is no remote.
    lab.git(&["branch", "copy"]);
    lab.keeps(Code::WorktreeUnpushed);
    lab.git(&["push", "-q", "origin", "finished"]);
    assert_eq!(lab.codes(), []);
    // Without any remote nothing was pushed.
    lab.git(&["remote", "remove", "origin"]);
    let fault = lab.keeps(Code::WorktreeUnpushed);
    assert_eq!(fault.value.as_deref(), Some("3"));
}

#[test]
fn keeps_commits_that_no_branch_has() {
    let lab = Lab::new();
    lab.git(&["switch", "-q", "--detach"]);
    let look = lab.look();
    assert_eq!((look.blocks, look.branch), (vec![], None));
    lab.commit();
    let fault = lab.keeps(Code::WorktreeLoose);
    assert_eq!(fault.value.as_deref(), Some("1"));
    // A tag is no branch, and with a branch it still has to be pushed.
    lab.git(&["tag", "mark"]);
    lab.keeps(Code::WorktreeLoose);
    lab.git(&["branch", "rescue"]);
    lab.keeps(Code::WorktreeUnpushed);
}

#[test]
fn private_worktree_refs_are_included_in_the_removal_review() {
    let lab = Lab::new();
    let before = lab.look();
    let commit = git(
        &lab.tree.path,
        &[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture",
            "commit-tree",
            "HEAD^{tree}",
            "-m",
            "private work",
        ],
        CHECKING,
    )
    .unwrap();
    let hash = std::str::from_utf8(&commit).unwrap().trim();
    lab.git(&["update-ref", "refs/worktree/saved", hash]);
    let after = lab.look();
    assert!(after.commits.iter().any(|commit| commit.hash == hash));
    assert_ne!(before.stamp, after.stamp);
}

#[test]
fn keeps_a_worktree_with_a_git_operation_under_way() {
    let lab = Lab::new();
    lab.commit();
    lab.git(&["push", "-q", "origin", "finished"]);
    // Stopped with nothing changed, which Git itself removes.
    lab.git(&[
        "-c",
        r#"sequence.editor=f() { sed 's/^pick /edit /' "$1" > "$1.edited" && mv "$1.edited" "$1"; }; f"#,
        "rebase",
        "-q",
        "-i",
        "HEAD~1",
    ]);
    let fault = lab.keeps(Code::WorktreeBusy);
    assert_eq!(fault.value.as_deref(), Some("rebase"));
    lab.git(&["rebase", "--abort"]);
    lab.git(&["bisect", "start"]);
    assert_eq!(
        lab.keeps(Code::WorktreeBusy).value.as_deref(),
        Some("bisect")
    );
    lab.git(&["bisect", "reset"]);
    for (file, name) in UNDER_WAY {
        let path = lab.tree.admin.join(file);
        fs::write(&path, "").unwrap();
        assert_eq!(lab.keeps(Code::WorktreeBusy).value.as_deref(), Some(name));
        fs::remove_file(path).unwrap();
    }
    assert_eq!(lab.codes(), []);
}

#[test]
fn keeps_a_locked_worktree_and_the_main_one() {
    let lab = Lab::new();
    let path = lab.tree.path.to_str().unwrap();
    lab.git(&["worktree", "lock", path]);
    assert_eq!(lab.keeps(Code::WorktreeLocked), Code::WorktreeLocked.into());
    lab.git(&["worktree", "unlock", path]);
    let reason = "on a disk";
    lab.git(&["worktree", "lock", "--reason", reason, path]);
    let said = Fault::said(Code::WorktreeLocked, reason);
    assert_eq!(lab.keeps(Code::WorktreeLocked), said);

    let main = lab.workspace.resolve(&lab.main).unwrap();
    let before = content(&main.path);
    let look = lab.workspace.removal(&main).unwrap();
    assert_eq!(look.blocks, [Code::WorktreeMain.into()]);
    lab.workspace.remove(&main, &look.stamp).unwrap_err();
    assert!(before == content(&main.path));
    let rooms = lab.workspace.snapshot(false).unwrap().rooms;
    let mains: Vec<_> = rooms.iter().filter(|room| room.main).collect();
    assert_eq!((mains.len(), &mains[0].id), (1, &lab.main));
}

#[test]
fn keeps_submodules() {
    let lab = Lab::new();
    let library = Fixture::new(true);
    lab.git(&[
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "--quiet",
        "add",
        library.repo.to_str().unwrap(),
        "library",
    ]);
    lab.git(&["commit", "-qm", "library"]);
    lab.git(&["push", "-q", "origin", "finished"]);
    lab.keeps(Code::WorktreeSubmodules);
    // Taken out again, its repository is still in the worktree's Git folder.
    lab.git(&["rm", "-qf", "library"]);
    lab.git(&["commit", "-qm", "no library"]);
    lab.git(&["push", "-q", "origin", "finished"]);
    lab.keeps(Code::WorktreeSubmodules);
}

#[test]
fn keeps_what_is_inside_an_ignored_folder_and_known() {
    let lab = Lab::new();
    let inner = lab.tree.path.join("build").join("inner");
    lab.git(&["worktree", "add", "-q", "--detach", inner.to_str().unwrap()]);
    fs::write(inner.join("unsaved.txt"), "work\n").unwrap();
    let fault = lab.keeps(Code::WorktreeNested);
    assert_eq!(fault.value.as_deref(), inner.to_str());
    lab.git(&["worktree", "remove", "--force", inner.to_str().unwrap()]);
    assert_eq!(lab.codes(), []);

    // Another project on the list.
    let other = lab.tree.path.join("build").join("other");
    fs::create_dir_all(&other).unwrap();
    fixture_git(&other, &["init", "-q", "-b", "main"]);
    Fixture::commit(&other);
    lab.workspace.register(&other).unwrap();
    let fault = lab.keeps(Code::WorktreeNested);
    assert_eq!(fault.value.as_deref(), other.to_str());
}

#[test]
fn keeps_an_unregistered_repository_in_an_ignored_folder() {
    let mut outcomes = Vec::new();
    for (bare, grouped) in [(false, true), (true, true), (true, false)] {
        let lab = Lab::new();
        let inner = lab.tree.path.join(if grouped {
            Path::new("build").join("inner")
        } else {
            "archive".into()
        });
        fs::create_dir_all(&inner).unwrap();
        if bare {
            fixture_git(
                &lab.fixture.repo,
                &["clone", "-q", "--bare", ".", inner.to_str().unwrap()],
            );
        } else {
            fixture_git(&inner, &["init", "-q", "-b", "main"]);
            lab.write("build/inner/local.txt", "work kept only here\n");
            fixture_git(&inner, &["add", "--", "local.txt"]);
            fixture_git(&inner, &["commit", "-qm", "local work"]);
        }
        if !grouped {
            let rules = content(&inner)
                .into_keys()
                .filter(|path| path.is_file())
                .map(|path| {
                    // In an ignore rule a backslash escapes; only `/` separates.
                    let path = path.strip_prefix(&lab.tree.path).unwrap();
                    format!("/{}\n", path.to_str().unwrap().replace('\\', "/"))
                })
                .collect::<String>();
            let info = lab.fixture.repo.join(".git/info");
            fs::create_dir_all(&info).unwrap();
            fs::write(info.join("exclude"), rules).unwrap();
        }

        let look = lab.look();
        let before = content(&inner);
        let result = lab.workspace.remove(&lab.tree, &look.stamp);
        let reason = look
            .blocks
            .iter()
            .find(|block| block.code == Code::WorktreeNested);
        outcomes.push((
            (bare, grouped),
            inner.is_dir() && content(&inner) == before,
            reason.is_some_and(|block| block.value.as_deref() == inner.to_str()),
            result.err().map(|fault| fault.code),
        ));
    }
    assert_eq!(
        outcomes,
        [
            ((false, true), true, true, Some(Code::WorktreeNested)),
            ((true, true), true, true, Some(Code::WorktreeNested)),
            ((true, false), true, true, Some(Code::WorktreeNested)),
        ]
    );
}

#[test]
fn keeps_what_cannot_be_checked() {
    let lab = Lab::new();
    let index = lab.tree.admin.join("index");
    let healthy = fs::read(&index).unwrap();
    fs::write(&index, "damaged").unwrap();
    let before = content(&lab.tree.path);
    let look = lab.look();
    // Each question that Git could not answer.
    assert_eq!(look.blocks.len(), 3);
    assert!(look
        .blocks
        .iter()
        .all(|one| one.code == Code::WorktreeUnchecked));
    let refused = lab.workspace.remove(&lab.tree, &look.stamp).unwrap_err();
    assert_eq!(refused.code, Code::WorktreeUnchecked);
    lab.is_there(&before);
    fs::write(&index, healthy).unwrap();
    assert_eq!(lab.codes(), []);

    // A branch without a commit has nothing to compare with a remote.
    lab.git(&["switch", "-q", "--orphan", "empty"]);
    lab.keeps(Code::WorktreeUnchecked);
}

#[test]
fn an_ignored_path_that_disappears_still_produces_a_stamp() {
    let lab = Lab::new();
    let relative = Path::new("build/cache.txt");
    lab.write(relative.to_str().unwrap(), "cache");
    let mut present = Sha256::new();
    lab.tree.ignored_stamp(relative, &mut present).unwrap();
    fs::remove_file(lab.tree.path.join(relative)).unwrap();
    let mut gone = Sha256::new();
    lab.tree.ignored_stamp(relative, &mut gone).unwrap();
    assert_ne!(present.finalize(), gone.finalize());

    // Windows calls a name under a file missing, so there it is a name it refuses.
    let inaccessible = Path::new(if cfg!(windows) {
        "read|me"
    } else {
        "readme.txt/cache.txt"
    });
    assert!(lab
        .tree
        .ignored_stamp(inaccessible, &mut Sha256::new())
        .is_err());
}

#[test]
fn removal_review_expires_when_an_existing_ignored_descendant_is_edited() {
    let lab = Lab::new();
    let relative = "build/deep/notes.txt";
    lab.write(relative, "before");
    let before = lab.look();
    assert_eq!(before.ignored, ["build/"]);
    lab.write(relative, "user edits");
    assert_eq!(
        lab.workspace
            .remove(&lab.tree, &before.stamp)
            .unwrap_err()
            .code,
        Code::WorktreeRemovalChanged
    );
    assert_eq!(
        fs::read_to_string(lab.tree.path.join(relative)).unwrap(),
        "user edits"
    );
}

#[test]
fn keeps_what_changed_after_it_was_shown() {
    let lab = Lab::new();
    lab.write(".env", "KEY=1\n");
    let changes: [(&str, &dyn Fn()); 6] = [
        ("an ignored file came", &|| lab.write("build/out.bin", "1")),
        ("one was written again", &|| lab.write(".env", "KEY=2\n")),
        ("a new file came", &|| lab.write("new.txt", "1")),
        ("it was edited", &|| lab.write("readme.txt", "edited\n")),
        ("it was committed and pushed", &|| {
            lab.git(&["add", "."]);
            lab.git(&["commit", "-qm", "all"]);
            lab.git(&["push", "-q", "origin", "finished"]);
        }),
        ("another branch was checked out", &|| {
            lab.git(&["switch", "-q", "-c", "next"])
        }),
    ];
    for (name, change) in changes {
        let shown = lab.look().stamp;
        assert_eq!(shown, lab.look().stamp, "looking changes nothing");
        change();
        let before = content(&lab.tree.path);
        let refused = lab.workspace.remove(&lab.tree, &shown).unwrap_err();
        assert_eq!(refused, Code::WorktreeRemovalChanged.into(), "{name}");
        lab.is_there(&before);
    }
    // The branch of the same stamp is not on its remote any more.
    let shown = lab.look().stamp;
    lab.git(&["update-ref", "-d", "refs/remotes/origin/finished"]);
    let before = content(&lab.tree.path);
    let refused = lab.workspace.remove(&lab.tree, &shown).unwrap_err();
    assert_eq!(refused.code, Code::WorktreeUnpushed);
    lab.is_there(&before);
}

#[test]
fn checks_late_tracked_untracked_and_ignored_writes_after_the_move() {
    for name in [
        "late.txt",
        "readme.txt",
        ".env",
        "build/deep/output",
        "build/new-file",
    ] {
        let lab = Lab::new();
        lab.write(".env", "KEY=1\n");
        lab.write("build/deep/output", "before");
        lab.git(&["config", "status.showUntrackedFiles", "no"]);
        let shown = lab.look();
        let late = lab.tree.path.join(name);
        let path = late.clone();
        BEFORE_REMOVAL.set(Some(Box::new(move || fs::write(path, "late\n").unwrap())));
        let refused = lab.workspace.remove(&lab.tree, &shown.stamp).unwrap_err();
        assert!(BEFORE_REMOVAL.take().is_none());
        assert_eq!(refused.code, Code::WorktreeRemovalChanged, "{name}");
        assert_eq!(fs::read_to_string(late).unwrap(), "late\n");
        lab.tree.verify().unwrap();
        assert!(lab
            .workspace
            .snapshot(false)
            .unwrap()
            .kept_removals
            .is_empty());
    }
}

// Windows will not move a folder that a file is open in, and has no openat.
#[cfg(unix)]
#[test]
fn keeps_files_and_new_files_written_through_open_handles_after_removal() {
    use rustix::fs::{openat, Mode, OFlags};
    use std::io::Write;

    let lab = Lab::new();
    let mut open_file = OpenOptions::new()
        .append(true)
        .open(lab.tree.path.join("readme.txt"))
        .unwrap();
    let open_dir = File::open(&lab.tree.path).unwrap();
    let (repo, admin) = (lab.fixture.repo.clone(), lab.tree.admin.clone());
    kept::CHECKPOINT.set(Some(Box::new(move |phase| {
        if phase == "moved" {
            fixture_git(&repo, &["worktree", "prune", "--expire=now"]);
            assert!(admin.is_dir(), "Git pruned the record during removal");
        }
    })));
    lab.workspace.remove(&lab.tree, &lab.look().stamp).unwrap();
    kept::CHECKPOINT.set(None);
    lab.is_gone();

    open_file.write_all(b"more text").unwrap();
    let mut created = File::from(
        openat(
            &open_dir,
            "new.txt",
            OFlags::CREATE | OFlags::WRONLY,
            Mode::RUSR,
        )
        .unwrap(),
    );
    created.write_all(b"new file").unwrap();
    let kept = kept_folder(&lab);
    assert_eq!(kept.parent(), lab.tree.path.parent());
    assert!(fs::read(kept.join("readme.txt"))
        .unwrap()
        .ends_with(b"more text"));
    assert_eq!(fs::read(kept.join("new.txt")).unwrap(), b"new file");
    assert!(!lab.tree.path.exists());
}

fn kept_folder(lab: &Lab) -> PathBuf {
    let notices = Workspace::new(lab.workspace.data().to_owned(), Known::default())
        .snapshot(true)
        .unwrap()
        .kept_removals;
    assert_eq!(notices.len(), 1);
    assert_eq!(notices[0].code, Code::WorktreeFilesKept);
    PathBuf::from(notices[0].value.as_ref().unwrap())
}

// Only Unix lets another process keep a lock by holding a copy of its descriptor.
#[cfg(unix)]
#[test]
fn a_duplicate_removal_lock_does_not_hide_the_kept_folder() {
    let lab = Lab::new();
    lab.write(".env", "keep");
    remove_with_taken_staging_name(&lab);
    let journals = lab.workspace.data().join("worktree-removals");
    let journal = fs::read_dir(&journals)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let lock = lab.workspace.lock("worktrees.lock").unwrap();
    let record: serde_json::Value = serde_json::from_slice(&fs::read(&journal).unwrap()).unwrap();
    let path = Path::new(record["kept"].as_str().unwrap());
    assert_eq!(fs::read(path.join(".env")).unwrap(), b"keep");
    let inherited = lock.0.try_clone().unwrap();
    drop(lock);
    // The original Git registration is gone, but both the journal and checkout still exist.
    let snapshot = lab.workspace.snapshot(true).unwrap();
    assert!(journal.is_file());
    assert_eq!(fs::read(path.join(".env")).unwrap(), b"keep");
    assert_eq!(
        snapshot.kept_removals,
        [Fault::with(Code::WorktreeFilesKept, path.display())]
    );
    drop(inherited);
}

#[cfg(windows)]
#[test]
fn a_worktree_with_an_open_file_is_not_removed() {
    let lab = Lab::new();
    lab.write(".env", "keep");
    let before = content(&lab.tree.path);
    let shown = lab.look();
    let open = OpenOptions::new()
        .append(true)
        .open(lab.tree.path.join(".env"))
        .unwrap();
    let result = lab.workspace.remove(&lab.tree, &shown.stamp);
    assert_eq!(result.unwrap_err().code, Code::WorktreeMoveFailed);
    drop(open);
    lab.is_there(&before);
    assert_eq!(lab.codes(), []);
}

#[test]
fn a_missing_kept_folder_is_distinct_from_a_busy_snapshot() {
    let lab = Lab::new();
    remove_with_taken_staging_name(&lab);
    let path = kept_folder(&lab);
    let journals = lab.workspace.data().join("worktree-removals");
    assert_eq!(fs::read_dir(&journals).unwrap().count(), 1);
    let known = Fault::with(Code::WorktreeFilesKept, path.display());
    assert_eq!(
        lab.workspace.snapshot(true).unwrap().kept_removals,
        [known.clone()]
    );
    let busy = lab.workspace.lock("worktrees.lock").unwrap();
    fs::remove_dir_all(path).unwrap();
    assert_eq!(lab.workspace.snapshot(true).unwrap().kept_removals, [known]);
    assert_eq!(fs::read_dir(&journals).unwrap().count(), 1);
    drop(busy);
    assert!(lab
        .workspace
        .snapshot(true)
        .unwrap()
        .kept_removals
        .is_empty());
    assert_removal_cleaned(&lab);
    let _busy = lab.workspace.lock("worktrees.lock").unwrap();
    assert!(lab
        .workspace
        .snapshot(true)
        .unwrap()
        .kept_removals
        .is_empty());
}

#[test]
fn a_folder_returned_during_cleanup_keeps_its_journal() {
    let lab = Lab::new();
    lab.write(".env", "keep");
    remove_with_taken_staging_name(&lab);
    let kept = kept_folder(&lab);
    let elsewhere = lab.fixture.repo.with_file_name("temporarily moved");
    fs::rename(&kept, &elsewhere).unwrap();
    kept::CHECKPOINT.set(Some(Box::new(move |phase| {
        if phase == "trash metadata cleared" {
            fs::rename(&elsewhere, &kept).unwrap();
        }
    })));
    lab.workspace.snapshot(true).unwrap();
    kept::CHECKPOINT.set(None);
    let next = lab.workspace.snapshot(true).unwrap().kept_removals;
    assert_eq!(next.len(), 1);
    let path = Path::new(next[0].value.as_ref().unwrap());
    assert_eq!(fs::read(path.join(".env")).unwrap(), b"keep");
    assert_eq!(
        fs::read_dir(lab.workspace.data().join("worktree-removals"))
            .unwrap()
            .count(),
        1
    );
}

#[test]
fn a_busy_snapshot_keeps_known_notices_and_does_not_publish_an_active_move() {
    let lab = Lab::new();
    let next = lab.workspace.create(&lab.main, "another").unwrap();
    let next = lab.workspace.resolve(&next.id).unwrap();
    assert!(!lab.workspace.remove(&lab.tree, &lab.look().stamp).unwrap());
    let known = lab.workspace.snapshot(true).unwrap().kept_removals;
    assert_eq!(known.len(), 1);
    let workspace = lab.fixture.workspace();
    kept::CHECKPOINT.set(Some(Box::new(move |phase| {
        if phase == "parked" {
            assert!(workspace.try_lock("worktrees.lock").is_err());
            assert_eq!(workspace.snapshot(true).unwrap().kept_removals, known);
        }
    })));
    let shown = lab.workspace.removal(&next).unwrap();
    assert!(!lab.workspace.remove(&next, &shown.stamp).unwrap());
    kept::CHECKPOINT.set(None);
    assert_eq!(lab.workspace.snapshot(true).unwrap().kept_removals.len(), 2);
}

fn assert_removal_cleaned(lab: &Lab) {
    let vault = lab.fixture.repo.join(".git/mossband-removed");
    let journal = lab.workspace.data().join("worktree-removals");
    assert_eq!(fs::read_dir(vault).unwrap().count(), 0);
    assert_eq!(fs::read_dir(journal).unwrap().count(), 0);
    assert!(lab
        .workspace
        .snapshot(true)
        .unwrap()
        .kept_removals
        .is_empty());
}

// Windows will not move a folder that a file is open in, and has no openat.
#[cfg(unix)]
#[test]
fn trash_uses_the_original_name_and_keeps_open_inodes() {
    use rustix::fs::{openat, Mode, OFlags};
    use std::io::Write;

    let lab = Lab::new();
    lab.write(".env", "keep");
    let mut open = OpenOptions::new()
        .append(true)
        .open(lab.tree.path.join(".env"))
        .unwrap();
    let directory = File::open(&lab.tree.path).unwrap();
    let trash = tempfile::tempdir().unwrap();
    let destination = trash.path().join(lab.tree.path.file_name().unwrap());
    let target = destination.clone();
    kept::TEST_TRASH.set(Some(Box::new(move |source| {
        assert_eq!(source.file_name(), target.file_name());
        fs::rename(source, target).unwrap();
    })));
    assert!(lab.workspace.remove(&lab.tree, &lab.look().stamp).unwrap());
    open.write_all(b" writing").unwrap();
    let new = openat(
        &directory,
        "late",
        OFlags::CREATE | OFlags::WRONLY,
        Mode::RUSR,
    )
    .unwrap();
    File::from(new).write_all(b"new file").unwrap();
    assert_eq!(fs::read(destination.join(".env")).unwrap(), b"keep writing");
    assert_eq!(fs::read(destination.join("late")).unwrap(), b"new file");
    assert!(!destination.join(".git").exists());
    lab.is_gone();
    assert_removal_cleaned(&lab);
}

#[test]
fn a_taken_trash_name_and_trash_refusal_leave_the_kept_folder() {
    let lab = Lab::new();
    lab.write(".env", "keep");
    let trash = tempfile::tempdir().unwrap();
    let taken = trash.path().join(lab.tree.path.file_name().unwrap());
    fs::create_dir(&taken).unwrap();
    let destination = taken.clone();
    kept::TEST_TRASH.set(Some(Box::new(move |source| {
        use crate::workspace::push::pull::move_exclusive;
        assert_eq!(source.file_name(), destination.file_name());
        assert!(move_exclusive(source, &destination).is_err());
    })));
    assert!(!lab.workspace.remove(&lab.tree, &lab.look().stamp).unwrap());
    assert!(kept::TEST_TRASH.take().is_none());
    assert_eq!(fs::read_dir(taken).unwrap().count(), 0);
    let kept = kept_folder(&lab);
    assert_eq!(kept.parent(), lab.tree.path.parent());
    assert_eq!(fs::read(kept.join(".env")).unwrap(), b"keep");
    lab.is_gone();
}

#[test]
fn a_taken_staging_name_is_never_replaced() {
    let lab = Lab::new();
    remove_with_taken_staging_name(&lab);
    let parent = lab.tree.path.parent().unwrap();
    assert_eq!(kept_folder(&lab).parent(), Some(parent));
    assert!(fs::read_dir(parent)
        .unwrap()
        .map(Result::unwrap)
        .any(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with(".mossband-trash-")
                && entry
                    .path()
                    .join(lab.tree.path.file_name().unwrap())
                    .is_dir()
        }));
}

fn remove_with_taken_staging_name(lab: &Lab) {
    let parent = lab.tree.path.parent().unwrap().to_owned();
    let name = lab.tree.path.file_name().unwrap().to_owned();
    let staging = parent.clone();
    kept::CHECKPOINT.set(Some(Box::new(move |phase| {
        if phase == "before trash name" {
            let stage = fs::read_dir(&staging)
                .unwrap()
                .map(Result::unwrap)
                .find(|entry| {
                    entry
                        .file_name()
                        .to_string_lossy()
                        .starts_with(".mossband-trash-")
                })
                .unwrap();
            fs::create_dir(stage.path().join(&name)).unwrap();
        }
    })));
    kept::TEST_TRASH.set(Some(Box::new(|_| panic!("the taken name reached Trash"))));
    assert!(!lab.workspace.remove(&lab.tree, &lab.look().stamp).unwrap());
    kept::CHECKPOINT.set(None);
    assert!(kept::TEST_TRASH.take().is_some());
}

#[test]
fn trash_never_receives_a_replacement_folder() {
    let lab = Lab::new();
    lab.write(".env", "keep");
    let parent = lab.tree.path.parent().unwrap().to_owned();
    let name = lab.tree.path.file_name().unwrap().to_owned();
    let elsewhere = lab.fixture.repo.with_file_name("saved");
    let destination = elsewhere.clone();
    kept::CHECKPOINT.set(Some(Box::new(move |phase| {
        if phase == "trash name ready" {
            let stage = fs::read_dir(&parent)
                .unwrap()
                .map(Result::unwrap)
                .find(|entry| {
                    entry
                        .file_name()
                        .to_string_lossy()
                        .starts_with(".mossband-trash-")
                })
                .unwrap()
                .path();
            let source = stage.join(&name);
            fs::rename(&source, &destination).unwrap();
            fs::create_dir(&source).unwrap();
            fs::write(source.join("replacement"), "leave me").unwrap();
        }
    })));
    kept::TEST_TRASH.set(Some(Box::new(|_| {
        panic!("a different directory reached Trash")
    })));
    assert!(!lab.workspace.remove(&lab.tree, &lab.look().stamp).unwrap());
    kept::CHECKPOINT.set(None);
    assert!(kept::TEST_TRASH.take().is_some());
    assert_eq!(fs::read(elsewhere.join(".env")).unwrap(), b"keep");
    assert_removal_cleaned(&lab);
}

#[test]
fn a_kept_folder_moved_or_deleted_by_the_user_is_forgotten() {
    for moved in [false, true] {
        let lab = Lab::new();
        lab.write(".env", "keep");
        assert!(!lab.workspace.remove(&lab.tree, &lab.look().stamp).unwrap());
        let kept = kept_folder(&lab);
        let elsewhere = lab.fixture.repo.with_file_name("saved-files");
        if moved {
            fs::rename(&kept, &elsewhere).unwrap();
        } else {
            fs::remove_dir_all(&kept).unwrap();
        }
        fs::create_dir(&kept).unwrap();
        fs::write(kept.join("replacement"), "keep this too").unwrap();
        assert!(lab
            .workspace
            .snapshot(true)
            .unwrap()
            .kept_removals
            .is_empty());
        assert_removal_cleaned(&lab);
        assert_eq!(
            fs::read(kept.join("replacement")).unwrap(),
            b"keep this too"
        );
        if moved {
            assert_eq!(fs::read(elsewhere.join(".env")).unwrap(), b"keep");
        }
    }
}

#[test]
fn cleanup_waits_for_the_checkout_volume_to_return() {
    let lab = Lab::new();
    lab.write(".env", "keep");
    assert!(!lab.workspace.remove(&lab.tree, &lab.look().stamp).unwrap());
    let kept = kept_folder(&lab);
    let original_parent = kept.parent().unwrap();
    let away = original_parent.with_extension("away");
    fs::rename(original_parent, &away).unwrap();
    // An unmounted disk can leave a directory of the same name behind.
    fs::create_dir(original_parent).unwrap();
    assert_eq!(
        lab.workspace.snapshot(true).unwrap().kept_removals[0].code,
        Code::WorktreeRemovalRecovery
    );
    assert_eq!(
        fs::read_dir(lab.fixture.repo.join(".git/mossband-removed"))
            .unwrap()
            .count(),
        1
    );
    assert_eq!(
        fs::read_dir(lab.workspace.data().join("worktree-removals"))
            .unwrap()
            .count(),
        1
    );
    fs::remove_dir(original_parent).unwrap();
    fs::rename(away, original_parent).unwrap();
    assert_eq!(kept_folder(&lab), kept);
    fs::remove_dir_all(kept).unwrap();
    assert!(lab
        .workspace
        .snapshot(true)
        .unwrap()
        .kept_removals
        .is_empty());
    assert_removal_cleaned(&lab);
}

#[test]
fn cleanup_waits_for_the_repository_volume_to_return() {
    let lab = Lab::new();
    assert!(!lab.workspace.remove(&lab.tree, &lab.look().stamp).unwrap());
    let kept = kept_folder(&lab);
    let vault = lab.fixture.repo.join(".git/mossband-removed");
    let away = vault.with_extension("away");
    fs::rename(&vault, &away).unwrap();
    fs::create_dir(&vault).unwrap();
    fs::remove_dir_all(kept).unwrap();
    lab.workspace.snapshot(true).unwrap();
    assert_eq!(
        fs::read_dir(lab.workspace.data().join("worktree-removals"))
            .unwrap()
            .count(),
        1
    );
    assert_eq!(fs::read_dir(&away).unwrap().count(), 1);
    fs::remove_dir(&vault).unwrap();
    fs::rename(away, vault).unwrap();
    assert!(lab
        .workspace
        .snapshot(true)
        .unwrap()
        .kept_removals
        .is_empty());
    assert_removal_cleaned(&lab);
}

#[test]
fn cleanup_reads_journals_from_before_the_trash_handoff() {
    let lab = Lab::new();
    assert!(!lab.workspace.remove(&lab.tree, &lab.look().stamp).unwrap());
    let kept = kept_folder(&lab);
    let journal = fs::read_dir(lab.workspace.data().join("worktree-removals"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let mut entry: serde_json::Value =
        serde_json::from_slice(&fs::read(&journal).unwrap()).unwrap();
    for field in ["parent", "vault", "stage"] {
        entry.as_object_mut().unwrap().remove(field).unwrap();
    }
    fs::write(journal, serde_json::to_vec(&entry).unwrap()).unwrap();
    assert_eq!(kept_folder(&lab), kept);
    fs::remove_dir_all(kept).unwrap();
    assert!(lab
        .workspace
        .snapshot(true)
        .unwrap()
        .kept_removals
        .is_empty());
    assert_removal_cleaned(&lab);
}

#[test]
fn a_taken_original_path_is_never_replaced() {
    let lab = Lab::new();
    let root = lab.tree.path.clone();
    let original = root.clone();
    BEFORE_REMOVAL.set(Some(Box::new(move || {
        fs::write(root.join("late.txt"), "keep").unwrap()
    })));
    kept::CHECKPOINT.set(Some(Box::new(move |phase| {
        if phase == "moved" {
            // On both platforms a plain rename can replace an existing empty directory.
            fs::create_dir(&original).unwrap();
        }
    })));
    let result = lab.workspace.remove(&lab.tree, &lab.look().stamp);
    kept::CHECKPOINT.set(None);
    let fault = result.unwrap_err();
    assert_eq!(fault.code, Code::WorktreeFilesKept);
    assert_eq!(fs::read_dir(&lab.tree.path).unwrap().count(), 0);
    assert_eq!(
        fs::read(kept_folder(&lab).join("late.txt")).unwrap(),
        b"keep"
    );
    assert!(!lab.tree.admin.exists());
    let listed = careful(
        &lab.fixture.repo,
        &["worktree", "list", "--porcelain"],
        CHECKING,
    )
    .unwrap();
    assert!(!String::from_utf8_lossy(&listed).contains(lab.tree.path.to_str().unwrap()));
}

#[test]
fn a_failed_move_changes_neither_files_nor_git_registration() {
    let lab = Lab::new();
    let parent = lab.tree.path.parent().unwrap().to_owned();
    let failed = parent.clone();
    let inside = lab.tree.path.join("readme.txt");
    let denied = Rc::new(RefCell::new(None));
    let kept = Rc::clone(&denied);
    lab.write(".env", "keep");
    let before = content(&lab.tree.path);
    let shown = lab.look();
    BEFORE_REMOVAL.set(Some(Box::new(move || {
        kept.replace(Some(block_moves(&failed, &inside)));
    })));
    let result = lab.workspace.remove(&lab.tree, &shown.stamp);
    assert!(denied.take().is_some());
    assert_eq!(result.unwrap_err().code, Code::WorktreeMoveFailed);
    lab.is_there(&before);
    assert_eq!(lab.codes(), []);
    assert!(lab
        .workspace
        .snapshot(true)
        .unwrap()
        .kept_removals
        .is_empty());
}

#[test]
fn a_failed_record_move_restores_the_folder_without_deleting_anything() {
    let lab = Lab::new();
    let parent = lab.tree.admin.parent().unwrap();
    let folder = parent.to_owned();
    let inside = lab.tree.admin.join("HEAD");
    let denied = Rc::new(RefCell::new(None));
    let kept_denied = Rc::clone(&denied);
    lab.write(".env", "keep");
    let before = content(&lab.tree.path);
    kept::CHECKPOINT.set(Some(Box::new(move |phase| {
        if phase == "checked" {
            kept_denied.replace(Some(block_moves(&folder, &inside)));
        }
    })));
    let result = lab.workspace.remove(&lab.tree, &lab.look().stamp);
    kept::CHECKPOINT.set(None);
    assert!(denied.take().is_some());
    assert_eq!(result.unwrap_err().code, Code::WorktreeMoveFailed);
    lab.is_there(&before);
    assert_eq!(lab.codes(), []);
}

#[test]
fn a_git_lock_taken_after_review_is_respected() {
    let lab = Lab::new();
    let admin = lab.tree.admin.clone();
    kept::CHECKPOINT.set(Some(Box::new(move |phase| {
        if phase == "journal" {
            fs::write(admin.join("locked"), "another program").unwrap();
        }
    })));
    let before = content(&lab.tree.path);
    let result = lab.workspace.remove(&lab.tree, &lab.look().stamp);
    kept::CHECKPOINT.set(None);
    assert_eq!(result.unwrap_err().code, Code::WorktreeLocked);
    lab.is_there(&before);
    assert_eq!(
        fs::read(lab.tree.admin.join("locked")).unwrap(),
        b"another program"
    );
    assert!(!lab.tree.admin.join("HEAD.lock").exists());
}

#[cfg(target_os = "linux")]
#[test]
fn a_worktree_on_another_volume_stays_on_that_volume() {
    let lab = Lab::new();
    let Ok(volume) = tempfile::tempdir_in("/dev/shm") else {
        return;
    };
    let (volume_path, identity) = match directory(volume.path()) {
        Err(fault) if fault.code == Code::FileIdentityUnsupported => return,
        found => found.unwrap(),
    };
    if identity.device == lab.tree.identity.device {
        return;
    }
    let other = volume_path.join("worktree");
    lab.git(&[
        "worktree",
        "add",
        "-qb",
        "on-another-volume",
        other.to_str().unwrap(),
    ]);
    fs::write(other.join(".env"), "keep").unwrap();
    let snapshot = lab.workspace.snapshot(true).unwrap();
    let tree = lab
        .workspace
        .resolve(
            &snapshot
                .rooms
                .iter()
                .find(|room| room.path == other)
                .unwrap()
                .id,
        )
        .unwrap();
    let shown = lab.workspace.removal(&tree).unwrap();
    lab.workspace.remove(&tree, &shown.stamp).unwrap();
    let kept = kept_folder(&lab);
    assert_eq!(kept.parent(), Some(volume_path.as_path()));
    assert_eq!(fs::read(kept.join(".env")).unwrap(), b"keep");
    assert!(!other.exists() && !tree.admin.exists());
}

#[test]
fn removal_recovers_after_exit_at_each_boundary() {
    for stage in [
        "journal",
        "locked",
        "head locked",
        "moved",
        "checked",
        "marker saved",
        "parked",
        "before trash name",
        "trash name ready",
        "trash inside before move",
        "trash inside after move",
        "trash returned",
        "trash metadata cleared",
        "restored",
        "taken",
    ] {
        let lab = Lab::new();
        lab.write(".env", "keep");
        let trash = tempfile::tempdir().unwrap();
        let child = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "workspace::removal::tests::exit_during_removal"])
            .env("MOSSBAND_REMOVAL_STAGE", stage)
            .env("MOSSBAND_REMOVAL_TEST_DATA", lab.workspace.data())
            .env("MOSSBAND_REMOVAL_TEST_TREE", &lab.tree.id)
            .env("MOSSBAND_REMOVAL_TEST_TRASH", trash.path())
            .status()
            .unwrap();
        assert_eq!(child.code(), Some(42), "{stage}");

        let restarted = Workspace::new(lab.workspace.data().to_owned(), Known::default());
        let snapshot = restarted.snapshot(true).unwrap();
        if matches!(
            stage,
            "trash inside after move" | "trash returned" | "trash metadata cleared"
        ) {
            assert!(snapshot.kept_removals.is_empty(), "{stage}");
            let destination = trash.path().join(lab.tree.path.file_name().unwrap());
            assert_eq!(fs::read(destination.join(".env")).unwrap(), b"keep");
            assert_removal_cleaned(&lab);
            lab.is_gone();
        } else if matches!(
            stage,
            "parked"
                | "taken"
                | "before trash name"
                | "trash name ready"
                | "trash inside before move"
        ) {
            let kept = kept_folder(&lab);
            assert_eq!(fs::read(kept.join(".env")).unwrap(), b"keep");
            #[cfg(unix)]
            if matches!(stage, "parked" | "taken") {
                assert_eq!(fs::read(kept.join("late")).unwrap(), b"late");
            }
            assert!(!lab.tree.admin.exists());
            assert!(snapshot.rooms.iter().all(|room| room.id != lab.tree.id));
            if stage == "taken" {
                assert_eq!(
                    fs::read(lab.tree.path.join("replacement")).unwrap(),
                    b"replacement"
                );
            }
        } else {
            assert!(snapshot.kept_removals.is_empty(), "{stage}");
            assert_eq!(fs::read(lab.tree.path.join(".env")).unwrap(), b"keep");
            if stage == "restored" {
                assert_eq!(fs::read(lab.tree.path.join("late")).unwrap(), b"late");
            }
            let current = restarted.resolve(&lab.tree.id).unwrap();
            assert_eq!(
                restarted.removal(&current).unwrap().blocks.len(),
                usize::from(stage == "restored")
            );
            assert!(!current.admin.join("locked").exists(), "{stage}");
            assert!(!current.admin.join("HEAD.lock").exists(), "{stage}");
        }
    }
}

#[test]
fn exit_during_removal() {
    let Ok(stage) = std::env::var("MOSSBAND_REMOVAL_STAGE") else {
        return;
    };
    let data = std::env::var_os("MOSSBAND_REMOVAL_TEST_DATA").unwrap();
    let id = std::env::var("MOSSBAND_REMOVAL_TEST_TREE").unwrap();
    let workspace = Workspace::new(data.into(), Known::default());
    let tree = workspace.resolve(&id).unwrap();
    let shown = workspace.removal(&tree).unwrap();
    let destination = PathBuf::from(std::env::var_os("MOSSBAND_REMOVAL_TEST_TRASH").unwrap());
    let trash_stage = stage.clone();
    kept::TEST_TRASH.set(Some(Box::new(move |source| {
        if trash_stage == "trash inside before move" {
            std::process::exit(42);
        }
        fs::rename(source, destination.join(source.file_name().unwrap())).unwrap();
        if trash_stage == "trash inside after move" {
            std::process::exit(42);
        }
    })));
    let path = tree.path.clone();
    #[cfg(unix)]
    let mut open = File::open(&path).unwrap();
    kept::CHECKPOINT.set(Some(Box::new(move |phase| {
        if stage == "restored" && phase == "after locks" {
            fs::write(path.join("late"), "late").unwrap();
        }
        if stage == "taken" && phase == "moved" {
            fs::create_dir(&path).unwrap();
            fs::write(path.join("replacement"), "replacement").unwrap();
        }
        if stage == phase || (stage == "taken" && phase == "moved") {
            // Only Unix can create a file through a folder that was opened before it moved.
            #[cfg(unix)]
            if stage == "parked" || stage == "taken" {
                use rustix::fs::{openat, Mode, OFlags};
                use std::io::Write;
                open = File::from(
                    openat(&open, "late", OFlags::CREATE | OFlags::WRONLY, Mode::RUSR).unwrap(),
                );
                open.write_all(b"late").unwrap();
            }
            std::process::exit(42);
        }
    })));
    panic!(
        "removal returned before exit: {:?}",
        workspace.remove(&tree, &shown.stamp)
    );
}

#[test]
fn names_stay_on_one_line_and_say_what_they_are() {
    assert_eq!(readable("文字 a.txt".as_bytes()), "文字 a.txt");
    assert_eq!(readable("a\nb\u{202e}c".as_bytes()), "a\\u{a}b\\u{202e}c");
    let names: Vec<_> = (1..=7).map(|name| name.to_string()).collect();
    let mut shown = Fault::said(Code::WorktreeEdited, "1, 2, 3, 4, 5, …");
    shown.value = Some("7".into());
    assert_eq!(counted(Code::WorktreeEdited, &names), Some(shown));
    assert_eq!(counted(Code::WorktreeEdited, &[]), None);
}

fn detached_commit(lab: &Lab, title: &str) -> String {
    lab.git(&["switch", "--detach", "-q"]);
    lab.git(&["commit", "--allow-empty", "-qm", title]);
    let output = careful(&lab.tree.path, &["rev-parse", "HEAD"], CHECKING).unwrap();
    lab.git(&["switch", "-q", "finished"]);
    String::from_utf8(output).unwrap().trim().to_owned()
}

#[test]
fn removal_consent_changes_when_only_the_head_reflog_grows() {
    let lab = Lab::new();
    let before = lab.look();
    let lost = detached_commit(&lab, "detached work");
    let shown = lab.look();
    assert_eq!(shown.blocks, []);
    assert_ne!(before.stamp, shown.stamp, "{lost} would be lost");
    assert_eq!(shown.commits.len(), 1);
    assert_eq!(shown.commits[0].hash, lost);
    assert_eq!(shown.commits[0].title, "detached work");
    assert_eq!(
        lab.workspace
            .remove(&lab.tree, &before.stamp)
            .unwrap_err()
            .code,
        Code::WorktreeRemovalChanged
    );
    lab.workspace.remove(&lab.tree, &shown.stamp).unwrap();
    lab.is_gone();
}

#[test]
fn reflog_commits_that_survive_do_not_change_removal_consent() {
    let lab = Lab::new();
    let other = lab.workspace.create(&lab.main, "other").unwrap();
    let before = lab.look();
    let logged = detached_commit(&lab, "logged");
    fixture_git(&other.path, &["switch", "--detach", "-q", &logged]);
    fixture_git(&other.path, &["switch", "-q", "other"]);
    let tagged = detached_commit(&lab, "tagged");
    lab.git(&["tag", "kept", &tagged]);
    assert_eq!(before.stamp, lab.look().stamp);
    lab.workspace.remove(&lab.tree, &before.stamp).unwrap();
    lab.is_gone();
}

#[test]
fn an_amended_commit_in_the_branch_reflog_survives_removal() {
    let lab = Lab::new();
    lab.commit();
    let old = lab.look().commit;
    lab.git(&["commit", "--amend", "-qm", "amended work"]);
    lab.git(&["push", "-q", "origin", "finished"]);
    let shown = lab.look();
    assert_ne!(old, shown.commit);
    assert_eq!(shown.blocks, []);
    assert!(shown.commits.is_empty());
    lab.workspace.remove(&lab.tree, &shown.stamp).unwrap();
    lab.is_gone();
    let after = careful(
        &lab.fixture.repo,
        &["rev-list", "--all", "--reflog"],
        CHECKING,
    )
    .unwrap();
    assert!(String::from_utf8(after)
        .unwrap()
        .lines()
        .any(|hash| hash == old));
}

#[test]
fn unreadable_or_malformed_head_reflog_blocks_removal() {
    let lab = Lab::new();
    detached_commit(&lab, "detached work");
    let path = lab.tree.admin.join("logs/HEAD");
    let original = fs::read(&path).unwrap();
    let unreadable = test_support::deny_reads(&path);
    lab.keeps(Code::WorktreeUnchecked);
    drop(unreadable);
    fs::write(&path, b"malformed\n").unwrap();
    lab.keeps(Code::WorktreeUnchecked);
    fs::write(&path, original).unwrap();
    assert_eq!(lab.codes(), []);
}
