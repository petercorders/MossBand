use super::*;
use crate::test_support::{self, symlink};
use crate::workspace::tests::{fixture_git, Fixture};

fn row<'a>(view: &'a View, name: &str) -> &'a ChangedFile {
    view.files
        .iter()
        .find(|row| row.path == name)
        .unwrap_or_else(|| panic!("{name}: {view:?}"))
}

#[test]
fn review_version_metadata_ignores_the_mount_device() {
    let fixture = Fixture::new(true);
    let tree = fixture.workspace().resolve(&fixture.register().id).unwrap();
    let stat = editor::preview_stat(editor::Root::worktree(&tree), "readme.txt").unwrap();
    let mut remounted = stat;
    remounted.identity.0 = remounted.identity.0.wrapping_add(1);
    assert_eq!(
        key(&review_file_metadata(&stat)).unwrap(),
        key(&review_file_metadata(&remounted)).unwrap()
    );
}

#[test]
fn review_versions_follow_edits_outside_the_selected_preview() {
    let fixture = Fixture::new(true);
    let tree = fixture.workspace().resolve(&fixture.register().id).unwrap();
    let text = "line\n".repeat(LINES + 1);
    for name in ["readme.txt", "new.txt"] {
        fs::write(tree.path.join(name), format!("{text}one\n")).unwrap();
    }
    let read = || look(&tree, Scope::Pending, Some("readme.txt")).unwrap();
    let before = read();
    let unchanged = read();
    for name in ["readme.txt", "new.txt"] {
        let version = row(&before, name).version.as_ref().unwrap();
        assert_eq!(row(&unchanged, name).version.as_ref(), Some(version));
        fs::write(tree.path.join(name), format!("{text}two\n")).unwrap();
    }
    let after = read();
    assert_eq!(
        before.preview.as_ref().unwrap().patch,
        after.preview.as_ref().unwrap().patch
    );
    for name in ["readme.txt", "new.txt"] {
        assert_ne!(row(&before, name).version, row(&after, name).version);
    }
}

#[test]
fn shows_pending_and_the_branch_creation_base() {
    let fixture = Fixture::new(true);
    let main = fixture.register();
    let workspace = fixture.workspace();
    let topic = workspace.create(&main.id, "change").unwrap();
    let tree = workspace.resolve(&topic.id).unwrap();
    let write = |name, text| fs::write(tree.path.join(name), text).unwrap();
    write("saved.txt", "a committed line\n");
    fixture_git(&tree.path, &["add", "saved.txt"]);
    fixture_git(&tree.path, &["commit", "-qm", "topic change"]);
    write("readme.txt", "working\nnew\n");
    let words = String::from_utf8(vec![237, 149, 156, 234, 184, 128]).unwrap();
    // A name on Windows cannot hold a tab or a line break.
    let (unusual, shown) = if cfg!(windows) {
        (format!("{words} name.txt"), format!("{words} name.txt"))
    } else {
        (
            format!("{words}\tname\n.txt"),
            format!("{words}\\tname\\n.txt"),
        )
    };
    write(&unusual, "untracked\n");
    let pending = look(&tree, Scope::Pending, Some("readme.txt")).unwrap();
    assert_eq!(row(&pending, "readme.txt").added, Some(2));
    assert_eq!(row(&pending, "readme.txt").removed, Some(1));
    let preview = pending.preview.as_ref().unwrap();
    assert_eq!(preview.editor_path.as_deref(), Some("readme.txt"));
    assert!(preview.patch.contains("-original\n+working\n+new\n"));
    assert!(pending.files.iter().all(|file| file.path != "saved.txt"));
    assert_eq!(row(&pending, &shown).status, Status::Untracked);
    let all = look(&tree, Scope::All, Some("saved.txt")).unwrap();
    let start = workspace.start(&main.id).unwrap().commit;
    assert_eq!(all.base.as_ref().unwrap().commit, start);
    assert_eq!(all.base.as_ref().unwrap().branch, "change");
    assert_eq!(row(&all, "saved.txt").status, Status::Added);
    assert!(all.preview.unwrap().patch.contains("+a committed line"));
    fixture_git(&tree.path, &["switch", "--detach"]);
    let detached = look(&tree, Scope::All, None).unwrap();
    assert!(detached.base.is_none());
    assert!(detached.files.iter().all(|file| file.path != "saved.txt"));
}

#[test]
fn treats_an_unborn_index_as_additions_and_limits_the_list() {
    let fixture = Fixture::new(false);
    let room = fixture.register();
    let tree = fixture.workspace().resolve(&room.id).unwrap();
    assert!(look(&tree, Scope::All, None).unwrap().files.is_empty());
    fs::write(tree.path.join("a.txt"), "one\n").unwrap();
    fixture_git(&tree.path, &["add", "a.txt"]);
    for number in 0..220 {
        fs::write(tree.path.join(format!("b{number:03}.txt")), "two\n").unwrap();
    }
    let view = look(&tree, Scope::All, Some("b219.txt")).unwrap();
    assert!(view.base.is_none());
    assert!(view.partial);
    assert_eq!(view.files.len(), FILES);
    assert_eq!(row(&view, "a.txt").status, Status::Added);
    assert_eq!(row(&view, "b219.txt").added, Some(1));
    assert!(view.preview.unwrap().patch.contains("+two\n"));
}

#[test]
fn shows_rename_deletion_conflict_and_omits_protected_content() {
    let fixture = Fixture::new(true);
    let tree = fixture.workspace().resolve(&fixture.register().id).unwrap();
    let write = |name, text: &[u8]| fs::write(tree.path.join(name), text).unwrap();
    write("temporary.txt", b"remove me\n");
    write(".env", b"protected old\n");
    write("deleted.pem", b"protected historical text\n");
    write("binary", b"\0abc");
    write("big", &vec![b'x'; BLOB + 1]);
    write("hard-link.txt", b"old\n");
    fixture_git(&tree.path, &["add", "."]);
    fixture_git(&tree.path, &["commit", "-qm", "protected files"]);
    fixture_git(&tree.path, &["mv", "readme.txt", "moved.txt"]);
    fs::remove_file(tree.path.join("temporary.txt")).unwrap();
    fs::remove_file(tree.path.join("deleted.pem")).unwrap();
    write(".env", b"protected new\n");
    write("binary", b"\0changed");
    write("big", &vec![b'y'; BLOB + 1]);
    write("hard-link.txt", b"new\n");
    fs::hard_link(
        tree.path.join("hard-link.txt"),
        tree.path.join("other-link.txt"),
    )
    .unwrap();
    symlink(".env", tree.path.join("symbolic")).unwrap();
    let view = look(&tree, Scope::Pending, Some(".env")).unwrap();
    assert_eq!(
        row(&view, "moved.txt").previous.as_deref(),
        Some("readme.txt")
    );
    assert_eq!(row(&view, "moved.txt").status, Status::Renamed);
    assert_eq!(row(&view, "temporary.txt").status, Status::Deleted);
    assert_eq!(row(&view, "temporary.txt").removed, Some(1));
    assert_eq!(row(&view, "binary").notice, Some(Notice::BinaryOrLarge));
    assert_eq!(row(&view, "big").notice, Some(Notice::BinaryOrLarge));
    assert_eq!(row(&view, "symbolic").notice, Some(Notice::Link));
    assert_eq!(row(&view, "hard-link.txt").notice, Some(Notice::Link));
    assert_eq!(row(&view, "hard-link.txt").added, None);
    for name in [".env", "deleted.pem", "symbolic", "hard-link.txt"] {
        assert!(row(&view, name).version.is_none());
    }
    let preview = view.preview.unwrap();
    assert_eq!(preview.notice, Some(Notice::Hidden));
    assert!(preview.patch.is_empty());
    assert!(preview.editor_path.is_none());
    let removed_secret = look(&tree, Scope::Pending, Some("deleted.pem")).unwrap();
    assert_eq!(row(&removed_secret, "deleted.pem").status, Status::Deleted);
    let preview = removed_secret.preview.unwrap();
    assert_eq!(preview.notice, Some(Notice::Hidden));
    assert!(preview.patch.is_empty());

    fixture_git(&tree.path, &["update-index", "--force-remove", "moved.txt"]);
    let blob = git(&tree.path, &["rev-parse", "HEAD:readme.txt"], TIME).unwrap();
    let blob = object_line(&blob).unwrap();
    let entries = format!(
        "100644 {blob} 1\tmoved.txt\n100644 {blob} 2\tmoved.txt\n100644 {blob} 3\tmoved.txt\n"
    );
    git_output(
        &tree.path,
        &["update-index", "--index-info"],
        TIME,
        Some(entries.into_bytes()),
        true,
    )
    .unwrap();
    let conflict = look(&tree, Scope::Pending, None).unwrap();
    assert_eq!(row(&conflict, "moved.txt").status, Status::Conflict);
}

#[test]
fn reads_a_split_index_without_running_repository_programs_or_updating_it() {
    let fixture = Fixture::new(true);
    let tree = fixture.workspace().resolve(&fixture.register().id).unwrap();
    fs::write(
        tree.path.join(".gitattributes"),
        b"*.txt filter=marker diff=marker\n",
    )
    .unwrap();
    fixture_git(&tree.path, &["add", ".gitattributes"]);
    fixture_git(&tree.path, &["commit", "-qm", "attributes"]);
    fixture_git(&tree.path, &["update-index", "--split-index"]);
    let marker = tree.path.join("MARKER");
    let script = tree.admin.join("marker");
    fs::write(
        &script,
        format!(
            "#!/bin/sh\nprintf '%s\\n' invoked >> '{}'\ncat\n",
            test_support::sh_path(&marker)
        ),
    )
    .unwrap();
    test_support::make_executable(&script);
    let script = &test_support::sh_path(&script);
    let quoted = format!("'{script}'");
    for setting in [
        "diff.external",
        "diff.marker.command",
        "diff.marker.textconv",
        "filter.marker.clean",
        "filter.marker.smudge",
        "filter.marker.process",
        "core.fsmonitor",
    ] {
        let value = if setting == "core.fsmonitor" {
            script
        } else {
            &quoted
        };
        fixture_git(&tree.path, &["config", setting, value]);
    }
    fixture_git(&tree.path, &["config", "filter.marker.required", "true"]);
    fs::write(tree.path.join("readme.txt"), "new\n").unwrap();
    let index = tree.admin.join("index");
    let before = fs::read(&index).unwrap();
    let mtime = fs::metadata(&index).unwrap().modified().unwrap();
    let shared: Vec<_> = fs::read_dir(&tree.admin)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| {
            path.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("sharedindex.")
        })
        .collect();
    assert!(!shared.is_empty());
    let old = UNIX_EPOCH + Duration::from_secs(946_684_800);
    for path in &shared {
        test_support::set_modified(path, old);
    }
    let view = look(&tree, Scope::Pending, Some("readme.txt")).unwrap();
    assert!(view.preview.unwrap().patch.contains("+new\n"));
    assert!(!marker.exists());
    assert_eq!(fs::read(&index).unwrap(), before);
    assert_eq!(fs::metadata(&index).unwrap().modified().unwrap(), mtime);
    for path in shared {
        assert_eq!(fs::metadata(path).unwrap().modified().unwrap(), old);
    }
    assert!(!tree.admin.join("index.lock").exists());
}

#[test]
fn preserves_ignore_rules_and_gitlinks_without_entering_a_submodule() {
    let fixture = Fixture::new(true);
    let tree = fixture.workspace().resolve(&fixture.register().id).unwrap();
    let child = tree.path.join("library");
    fs::create_dir(&child).unwrap();
    fixture_git(&child, &["init", "-q", "-b", "main"]);
    Fixture::commit(&child);
    fixture_git(&tree.path, &["add", "library"]);
    fixture_git(&tree.path, &["commit", "-qm", "library"]);
    fs::create_dir_all(tree.admin.join("info")).unwrap();
    fs::write(tree.admin.join("info/exclude"), "ignored.txt\n").unwrap();
    fs::write(tree.path.join("ignored.txt"), "ignored\n").unwrap();
    fs::write(tree.path.join("ignored-glob.txt"), "also ignored\n").unwrap();
    fs::write(tree.admin.join("excluded"), "ignored-glob.txt\n").unwrap();
    fixture_git(
        &tree.path,
        &[
            "config",
            "core.excludesFile",
            tree.admin.join("excluded").to_str().unwrap(),
        ],
    );
    let script = child.join(".git/marker");
    let marker = child.join(".git/invoked");
    fs::write(
        &script,
        format!("#!/bin/sh\ntouch '{}'\n", test_support::sh_path(&marker)),
    )
    .unwrap();
    test_support::make_executable(&script);
    fixture_git(
        &child,
        &["config", "core.fsmonitor", &test_support::sh_path(&script)],
    );
    fs::write(child.join("dirty.txt"), "nested untracked\n").unwrap();
    let view = look(&tree, Scope::Pending, None).unwrap();
    assert!(view.submodules);
    assert!(view.files.is_empty(), "{view:?}");
    assert!(!marker.exists());
    fixture_git(
        &child,
        &[
            "-c",
            "core.fsmonitor=false",
            "commit",
            "--allow-empty",
            "-qm",
            "child change",
        ],
    );
    let view = look(&tree, Scope::Pending, Some("library")).unwrap();
    assert_eq!(row(&view, "library").notice, Some(Notice::Submodule));
    assert!(view.preview.unwrap().patch.is_empty());
    assert!(!marker.exists());
}

#[test]
fn agrees_on_crlf_line_counts_and_refuses_a_copied_reflog() {
    let fixture = Fixture::new(true);
    let main = fixture.register();
    let workspace = fixture.workspace();
    fs::write(main.path.join("readme.txt"), "keep\nchange\nkeep\n").unwrap();
    fixture_git(&main.path, &["commit", "-qam", "context"]);
    let room = workspace.create(&main.id, "topic").unwrap();
    let tree = workspace.resolve(&room.id).unwrap();
    fs::write(tree.path.join("readme.txt"), "keep\r\nnew\r\nkeep\r\n").unwrap();
    let view = look(&tree, Scope::Pending, Some("readme.txt")).unwrap();
    assert_eq!(row(&view, "readme.txt").added, Some(1));
    assert_eq!(row(&view, "readme.txt").removed, Some(1));
    let patch = view.preview.unwrap().patch;
    assert_eq!(
        patch.lines().filter(|line| line.starts_with('+')).count(),
        1
    );
    assert_eq!(
        patch.lines().filter(|line| line.starts_with('-')).count(),
        1
    );
    // An attribute that would convert them must not reach the two files being compared.
    fs::write(tree.path.join(".gitattributes"), "* text=auto eol=lf\n").unwrap();
    let view = look(&tree, Scope::Pending, Some("readme.txt")).unwrap();
    assert_eq!(view.preview.unwrap().patch, patch);
    fs::remove_file(tree.path.join(".gitattributes")).unwrap();
    fixture_git(&tree.path, &["branch", "-c", "copied"]);
    fixture_git(&tree.path, &["switch", "-q", "copied"]);
    assert!(look(&tree, Scope::All, None).unwrap().base.is_none());
}

#[test]
fn reflog_reads_never_invoke_the_signature_verifier() {
    let fixture = Fixture::new(true);
    let main = fixture.register();
    let workspace = fixture.workspace();
    let room = workspace.create(&main.id, "signed").unwrap();
    let tree = workspace.resolve(&room.id).unwrap();
    fixture_git(
        &tree.path,
        &["commit", "--allow-empty", "-qm", "signed fixture"],
    );
    let commit = git(&tree.path, &["cat-file", "commit", "HEAD"], TIME).unwrap();
    let commit = String::from_utf8(commit).unwrap().replacen(
        "\n\n",
        "\ngpgsig -----BEGIN PGP SIGNATURE-----\n fixture\n -----END PGP SIGNATURE-----\n\n",
        1,
    );
    let signed = git_output(
        &tree.path,
        &["hash-object", "-t", "commit", "-w", "--stdin"],
        TIME,
        Some(commit.into_bytes()),
        true,
    )
    .unwrap();
    fixture_git(
        &tree.path,
        &["update-ref", "HEAD", object_line(&signed).unwrap()],
    );
    let script = tree.admin.join("verify");
    let marker = tree.admin.join("ran-verifier");
    fs::write(
        &script,
        format!(
            "#!/bin/sh\ntouch '{}'\nexit 1\n",
            test_support::sh_path(&marker)
        ),
    )
    .unwrap();
    test_support::make_executable(&script);
    fixture_git(
        &tree.path,
        &["config", "gpg.program", &test_support::sh_path(&script)],
    );
    fixture_git(&tree.path, &["config", "log.showSignature", "true"]);
    assert!(look(&tree, Scope::All, None).unwrap().base.is_some());
    assert!(!marker.exists());
}

#[test]
fn measures_a_large_dirty_checkout() {
    let fixture = Fixture::new(false);
    let room = fixture.register();
    let tree = fixture.workspace().resolve(&room.id).unwrap();
    for number in 0..6000 {
        fs::write(
            tree.path.join(format!("file-{number:04}.txt")),
            "one\ntwo\n",
        )
        .unwrap();
    }
    fixture_git(&tree.path, &["add", "."]);
    fixture_git(&tree.path, &["commit", "-qm", "large fixture"]);
    for number in 0..250 {
        fs::write(
            tree.path.join(format!("file-{number:04}.txt")),
            "one\nthree\n",
        )
        .unwrap();
    }
    let start = std::time::Instant::now();
    let view = look(&tree, Scope::Pending, Some("file-0249.txt")).unwrap();
    eprintln!(
        "6000 tracked, 250 changed, 200 shown: {:?}",
        start.elapsed()
    );
    assert!(view.partial);
    assert_eq!(view.files.len(), FILES);
    assert!(view.preview.unwrap().patch.contains("+three"));
}
