use super::{
    tests::{fixture_git, runs, Fixture},
    *,
};
use crate::test_support::symlink;
use crate::{
    agent::{self, Agent},
    editor::{self, Root},
    record_file::published,
};

struct Lab {
    _tmp: tempfile::TempDir,
    root: PathBuf,
    workspace: Workspace,
}

impl Lab {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let base = canonical(tmp.path()).unwrap();
        let root = base.join("writing");
        fs::create_dir(&root).unwrap();
        Self {
            _tmp: tmp,
            root,
            workspace: Workspace::new(base.join("data"), Known::default()),
        }
    }

    fn room(&self) -> Room {
        self.workspace.snapshot(false).unwrap().rooms.remove(0)
    }
}

#[test]
fn plain_folder_is_a_place_without_git_probes_or_git_operations() {
    let lab = Lab::new();
    let (project, count) = runs(|| lab.workspace.register(&lab.root).unwrap());
    assert_eq!(count, 0);
    let (room, count) = runs(|| {
        for fresh in [false, true, false] {
            let view = lab.workspace.snapshot(fresh).unwrap();
            assert!(view.warnings.is_empty());
            assert!(!view.rooms[0].git);
        }
        lab.room()
    });
    assert_eq!(count, 0);
    assert_eq!(room.path, lab.root);
    assert_eq!(room.project_id, project);
    let ((), count) = runs(|| {
        let tree = lab.workspace.resolve(&room.id).unwrap();
        assert!(tree.verify().is_ok());
        assert_eq!(
            lab.workspace.start(&room.id).unwrap_err().code,
            Code::FolderGitOptional
        );
        assert_eq!(tree.verify_git().unwrap_err().code, Code::FolderGitOptional);
        let expected = Start {
            branch: None,
            commit: "1".repeat(40),
        };
        let denied = lab
            .workspace
            .create_spot(&room.id, "second", None, &expected, None);
        assert_eq!(denied.err().unwrap().code, Code::FolderGitOptional);
        assert!(!lab.workspace.data().join("worktrees").exists());
        agent::select(&lab.workspace, &tree, Agent::ClaudeCode).unwrap();
        assert_eq!(
            agent::selected(&lab.workspace, &tree).unwrap(),
            Some(Agent::ClaudeCode)
        );
        fs::write(lab.root.join("note.txt"), "hello").unwrap();
        let list = serde_json::to_value(editor::list(Root::worktree(&tree), "").unwrap()).unwrap();
        assert_eq!(list["entries"][0]["name"], "note.txt");
    });
    assert_eq!(count, 0);
    assert!(!lab.root.join(".git").exists());
}

#[test]
fn missing_git_binary_is_injected_even_for_a_folder_with_git_metadata() {
    let lab = Lab::new();
    fixture_git(&lab.root, &["init", "-q", "--template="]);
    crate::git_binary::TEST_PATH.with_borrow_mut(|path| *path = Some(lab.root.join("no-git")));
    assert_eq!(crate::setup::git(), crate::setup::Tool::Missing);
    let (_, count) = runs(|| lab.workspace.register(&lab.root).unwrap());
    assert_eq!(count, 0);
    let (room, count) = runs(|| lab.room());
    assert_eq!(count, 0);
    assert!(!room.git);
    lab.workspace.resolve(&room.id).unwrap().verify().unwrap();
}

#[test]
fn connects_and_disconnects_without_changing_the_place_or_checkout_identity() {
    let lab = Lab::new();
    let id = lab.workspace.register(&lab.root).unwrap();
    let before = lab.room();
    let original = lab.workspace.resolve(&before.id).unwrap();
    agent::select(&lab.workspace, &original, Agent::ClaudeCode).unwrap();
    let stored = fs::read(lab.workspace.folders()).unwrap();
    fs::write(lab.root.join("draft.txt"), "original").unwrap();
    let drafts = editor::draft::Drafts::default();
    let root = Root::worktree(&original);
    let opened = serde_json::to_value(
        drafts
            .open(lab.workspace.data(), root, "draft.txt", None)
            .unwrap(),
    )
    .unwrap();
    let stamp =
        serde_json::from_value(serde_json::json!({"ticket": opened["ticket"], "sequence": 1}))
            .unwrap();
    let version = editor::read(root, "draft.txt").unwrap().version;
    drafts
        .write(lab.workspace.data(), stamp, &version, "a saved draft")
        .unwrap();
    drop(drafts);

    use crate::conversation::{self, Conversations, Offer, Talk, Thread};
    let talks = Conversations::default();
    let key = original.checkout().unwrap();
    let follower = talks.follow(lab.workspace.data(), key.clone(), &lab.root, Some(1));
    let folder = conversation::number(lab.root.to_str().unwrap());
    follower.heard(Talk {
        thread: Thread::parse("00000000-0005-7000-8000-1234567890ab").unwrap(),
        folder,
        born: Some(folder),
        parent: None,
        side: false,
    });
    drop(follower);
    assert_eq!(talks.offer(lab.workspace.data(), &key, None), Offer::Ready);

    fixture_git(&lab.root, &["init", "-q", "-b", "main", "--template="]);
    let connected = lab.room();
    assert!(connected.git);
    assert_eq!(connected.branch.as_deref(), Some("main"));
    assert_eq!(connected.project_id, id);
    assert_eq!(connected.id, before.id);
    assert_eq!(connected.checkout_key, before.checkout_key);
    let attached = lab.workspace.resolve(&connected.id).unwrap();
    assert_eq!(
        talks.offer(lab.workspace.data(), &attached.checkout().unwrap(), None),
        Offer::Ready
    );
    let drafts = editor::draft::Drafts::default();
    let resumed = serde_json::to_value(
        drafts
            .open(
                lab.workspace.data(),
                Root::worktree(&attached),
                "draft.txt",
                None,
            )
            .unwrap(),
    )
    .unwrap();
    assert!(resumed["offer"].is_object());
    drop(drafts);
    assert_eq!(lab.workspace.register(&lab.root).unwrap(), id);
    Fixture::commit(&lab.root);
    assert!(lab.workspace.start(&connected.id).is_ok());
    let linked = lab.workspace.create(&connected.id, "second").unwrap();
    assert!(linked.git);
    assert_ne!(linked.checkout_key, before.checkout_key);

    let previously_connected = lab.workspace.resolve(&before.id).unwrap();
    #[cfg(target_os = "macos")]
    lab.workspace.track_session(previously_connected.clone());
    fs::rename(lab.root.join(".git"), lab.root.with_file_name("git-away")).unwrap();
    let after = lab.room();
    assert!(!after.git);
    assert_eq!(after.id, before.id);
    assert_eq!(after.checkout_key, before.checkout_key);
    assert!(previously_connected.verify().is_ok());
    assert!(previously_connected.verify_git().is_err());
    #[cfg(target_os = "macos")]
    assert_eq!(
        lab.workspace
            .confirmed_rooms(&HashSet::from([before.id.as_str()]))
            .unwrap(),
        HashSet::from([before.id.clone()])
    );
    assert!(lab.workspace.resolve(&linked.id).is_err());
    let current = lab.workspace.resolve(&before.id).unwrap();
    assert_eq!(
        agent::selected(&lab.workspace, &current).unwrap(),
        Some(Agent::ClaudeCode)
    );
    assert_eq!(
        talks.offer(lab.workspace.data(), &current.checkout().unwrap(), None),
        Offer::Ready
    );
    assert_eq!(fs::read(lab.workspace.folders()).unwrap(), stored);
}

#[test]
fn old_registry_writes_cannot_change_folder_records() {
    let lab = Lab::new();
    let legacy = Fixture::new(true);
    let git_id = lab.workspace.register(&legacy.repo).unwrap();
    let old: Vec<published::Project> = published::read(&lab.workspace.registry()).unwrap();
    let original = fs::read(lab.workspace.registry()).unwrap();
    let folder_id = lab.workspace.register(&lab.root).unwrap();
    assert_eq!(fs::read(lab.workspace.registry()).unwrap(), original);
    let records = fs::read(lab.workspace.folders()).unwrap();
    published::store(&lab.workspace.registry(), &old).unwrap();
    assert_eq!(fs::read(lab.workspace.folders()).unwrap(), records);

    let reopened = Workspace::new(lab.workspace.data().to_owned(), Known::default());
    let view = reopened.snapshot(false).unwrap();
    assert_eq!(view.project_count, 2);
    assert!(view
        .rooms
        .iter()
        .any(|room| room.project_id == folder_id && !room.git));
    assert!(view
        .rooms
        .iter()
        .any(|room| room.project_id == git_id && room.git));
    reopened.unregister(&folder_id, false).unwrap();
    assert_eq!(
        reopened.snapshot(false).unwrap().rooms[0].project_id,
        git_id
    );
}

#[test]
fn folder_registration_uses_the_destination_and_refuses_nested_places() {
    let lab = Lab::new();
    let alias = lab.root.with_file_name("alias");
    symlink(&lab.root, &alias).unwrap();
    let id = lab.workspace.register(&alias).unwrap();
    assert_eq!(lab.workspace.register(&lab.root).unwrap(), id);
    assert_eq!(lab.room().path, lab.root);

    let child = lab.root.join("inner");
    fs::create_dir(&child).unwrap();
    assert_eq!(
        lab.workspace.register(&child).unwrap_err().code,
        Code::FolderOverlaps
    );
    fixture_git(&child, &["init", "-q", "--template="]);
    assert_eq!(
        lab.workspace.register(&child).unwrap_err().code,
        Code::FolderOverlaps
    );

    let repo = Fixture::new(true);
    lab.workspace.register(&repo.repo).unwrap();
    let inside = repo.repo.join("inside");
    fs::create_dir(&inside).unwrap();
    assert_eq!(
        lab.workspace.register(&inside).unwrap_err().code,
        Code::NotTopFolder
    );
    assert_eq!(
        lab.workspace
            .register(repo.repo.parent().unwrap())
            .unwrap_err()
            .code,
        Code::FolderOverlaps
    );
}

#[test]
fn missing_or_replaced_folder_does_not_take_the_old_place() {
    let lab = Lab::new();
    lab.workspace.register(&lab.root).unwrap();
    let before = lab.room();
    let tree = lab.workspace.resolve(&before.id).unwrap();
    let moved = lab.root.with_file_name("moved");
    fs::rename(&lab.root, &moved).unwrap();
    let missing = lab.workspace.snapshot(false).unwrap();
    assert!(missing.rooms.is_empty());
    assert_eq!(missing.warnings[0].fault.code, Code::FolderMissing);
    fs::create_dir(&lab.root).unwrap();
    let replaced = lab.workspace.snapshot(false).unwrap();
    assert!(replaced.rooms.is_empty());
    assert_eq!(replaced.warnings[0].fault.code, Code::FolderReplaced);
    assert_eq!(tree.verify().unwrap_err().code, Code::FolderReplaced);
    assert!(lab.workspace.resolve(&before.id).is_err());
    let new = lab.workspace.register(&lab.root).unwrap();
    assert_ne!(new, before.project_id);
    assert_ne!(lab.room().checkout_key, before.checkout_key);
}

#[test]
fn refuses_disk_root_and_home() {
    let lab = Lab::new();
    assert_eq!(
        lab.workspace
            .register(lab.root.ancestors().last().unwrap())
            .unwrap_err()
            .code,
        Code::FolderTooBroad
    );
    if let Some(home) = std::env::var_os("HOME") {
        assert_eq!(
            lab.workspace.register(Path::new(&home)).unwrap_err().code,
            Code::FolderTooBroad
        );
    }
}

#[test]
fn registered_primary_checkout_still_opens_when_git_is_unavailable() {
    let fixture = Fixture::new(true);
    let main = fixture.register();
    let workspace = fixture.workspace();
    crate::git_binary::TEST_PATH.with_borrow_mut(|path| *path = Some(fixture.repo.join("missing")));
    let (snapshot, count) = runs(|| workspace.snapshot(false).unwrap());
    assert_eq!(count, 0);
    assert!(snapshot.warnings.is_empty());
    assert_eq!(snapshot.rooms[0].id, main.id);
    assert_eq!(snapshot.rooms[0].checkout_key, main.checkout_key);
    assert!(!snapshot.rooms[0].git);
    workspace.resolve(&main.id).unwrap().verify().unwrap();
}

#[test]
fn folder_identity_checks_device_inode_and_creation_time() {
    let lab = Lab::new();
    lab.workspace.register(&lab.root).unwrap();
    let original = lab.room();
    let path = lab.workspace.folders();
    let records = Workspace::record::<Folder>(&path).unwrap().content;

    let changes: [fn(&mut Identity); 3] = [
        |identity: &mut Identity| identity.device ^= 1,
        |identity: &mut Identity| identity.inode ^= 1,
        |identity: &mut Identity| identity.created = Some(identity.created.unwrap_or_default() ^ 1),
    ];
    for change in changes {
        let mut changed = records.clone();
        change(&mut changed[0].identity);
        record_file::store(&path, &changed).unwrap();
        let view = lab.workspace.snapshot(false).unwrap();
        assert!(view.rooms.is_empty());
        assert_eq!(view.warnings[0].fault.code, Code::FolderReplaced);
        assert!(lab.workspace.resolve(&original.id).is_err());
    }
}
