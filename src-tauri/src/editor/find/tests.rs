use super::*;
use crate::test_support::{self, symlink};
use std::{fs, path::Path, process::Command};

fn git(root: &Path, args: &[&str]) {
    let output = Command::new(if cfg!(windows) { "git" } else { "/usr/bin/git" })
        .current_dir(root)
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

fn repo() -> (tempfile::TempDir, std::path::PathBuf) {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap().join("repo");
    fs::create_dir(&root).unwrap();
    git(&root, &["init", "-q"]);
    (temp, root)
}

fn files(text: &str) -> Query {
    Query::Files { text: text.into() }
}

fn contents(text: &str, match_case: bool) -> Query {
    Query::Contents {
        text: text.into(),
        match_case,
    }
}

// What a search finds does not depend on how busy the computer is; the product's times do.
const PATIENT: Duration = Duration::from_secs(60);

fn run(root: &Path, query: Query) -> Results {
    let limits = Limits {
        deadline: Instant::now() + PATIENT,
        inventory_time: PATIENT,
        inventory_bytes: INVENTORY_BYTES,
        results: MAX_RESULTS,
        read_bytes: SCAN_BYTES,
    };
    search(Root::fixture(root), query, limits, &|| true).unwrap()
}

fn paths(results: &Results) -> Vec<&str> {
    results
        .files
        .iter()
        .map(|file| file.path.as_str())
        .collect()
}

#[test]
fn both_modes_share_checkout_file_rules_and_git_exclusions() {
    let (temp, root) = repo();
    fs::create_dir(root.join("credentials")).unwrap();
    fs::create_dir(root.join("target")).unwrap();
    fs::create_dir(root.join(".github")).unwrap();
    fs::create_dir(root.join("src")).unwrap();
    fs::write(root.join(".gitignore"), "ignored-*\n").unwrap();
    fs::write(root.join(".git/info/exclude"), "info-*\n").unwrap();
    let global = temp.path().join("ignore");
    fs::write(&global, "global-*\n").unwrap();
    git(
        &root,
        &["config", "core.excludesFile", global.to_str().unwrap()],
    );
    fs::write(root.join("src/.gitignore"), "hidden-*\n").unwrap();
    let outside = temp.path().join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("item.txt"), "look here").unwrap();
    fs::create_dir(root.join("replaced-dir")).unwrap();
    fs::write(root.join("replaced-dir/item.txt"), "old tracked file").unwrap();
    git(&root, &["add", "replaced-dir/item.txt"]);
    fs::remove_file(root.join("replaced-dir/item.txt")).unwrap();
    fs::remove_dir(root.join("replaced-dir")).unwrap();
    symlink(&outside, root.join("replaced-dir")).unwrap();
    symlink(&outside, root.join("linked-dir")).unwrap();
    symlink(outside.join("item.txt"), root.join("link-item.txt")).unwrap();
    fs::hard_link(outside.join("item.txt"), root.join("hard-item.txt")).unwrap();
    for path in [
        "ignored-item.txt",
        "info-item.txt",
        "global-item.txt",
        "tracked-item.txt",
        ".env-item.txt",
        "credentials/item.txt",
        "target/item.txt",
        ".github/item.txt",
        "src/hidden-item.txt",
        "src/item.txt",
        "ignored-tracked-item.txt",
    ] {
        fs::write(root.join(path), "look here").unwrap();
    }
    git(
        &root,
        &[
            "add",
            "-f",
            "tracked-item.txt",
            "ignored-tracked-item.txt",
            ".env-item.txt",
        ],
    );
    fs::write(root.join("binary-item.txt"), b"look here\0").unwrap();
    fs::write(root.join("not-utf8-item.txt"), b"look here\xff").unwrap();
    fs::write(root.join("large-item.txt"), vec![b'a'; MAX_BYTES + 1]).unwrap();
    let allowed = [
        ".github/item.txt",
        "ignored-tracked-item.txt",
        "src/item.txt",
        "tracked-item.txt",
    ];
    for query in [files("item"), contents("look", true)] {
        let results = run(&root, query);
        assert!(!results.limited);
        let mut actual = paths(&results);
        actual.sort_unstable();
        assert_eq!(actual, allowed);
    }
}

#[test]
fn name_search_prefers_basenames_and_finds_both_hangul_forms() {
    let (_temp, root) = repo();
    let hangul = String::from_utf16(&[0xd55c, 0xae00]).unwrap();
    let jamo = String::from_utf16(&[0x1112, 0x1161, 0x11ab, 0x1100, 0x1173, 0x11af]).unwrap();
    let exact = format!("{hangul}.txt");
    let deep = format!("{hangul}/guide.txt");
    fs::create_dir(root.join(&hangul)).unwrap();
    for path in [&deep, &exact, &format!("intro{jamo}.txt")] {
        fs::write(root.join(path), "guide").unwrap();
    }
    for query in [&hangul, &jamo] {
        let result = run(&root, files(query));
        assert_eq!(result.files.len(), 3);
        assert_eq!(name_key(&result.files[0].path), name_key(&exact));
        assert_eq!(name_key(&result.files[2].path), name_key(&deep));
    }
    assert_eq!(run(&root, files(&format!("{jamo}/GUI"))).files.len(), 1);
    let open_syllable = char::from_u32(0xd558).unwrap();
    assert!(run(&root, files(&open_syllable.to_string()))
        .files
        .is_empty());
    let tail: String = jamo.chars().skip(2).collect();
    let partly_composed = format!("{open_syllable}{tail}");
    assert_eq!(name_key(&partly_composed), hangul);
}

#[test]
fn content_lines_have_editor_offsets_literal_matching_and_disk_versions() {
    let (_temp, root) = repo();
    let body = "first\r\n🙂 İX[code]\rlower [code]\nlast";
    fs::write(root.join("one.txt"), body).unwrap();
    // Lowercasing U+0130 expands to i plus a combining dot.
    assert!(run(&root, contents("ix[code]", false)).files.is_empty());
    let result = run(&root, contents("i\u{307}x[code]", false));
    assert_eq!(
        result.files[0].version,
        super::super::read(Root::fixture(&root), "one.txt")
            .unwrap()
            .version
    );
    let hit = &result.files[0].lines[0];
    assert_eq!(
        (hit.number, hit.start, hit.end, hit.matched.as_str()),
        (2, 3, 11, "İX[code]")
    );
    assert!(run(&root, contents("i\u{307}x[code]", true))
        .files
        .is_empty());
    let result = run(&root, contents("[code]", true));
    let lines: Vec<_> = result.files[0].lines.iter().map(|hit| hit.number).collect();
    assert_eq!(lines, [2, 3]);
    assert!(run(&root, contents(".*", true)).files.is_empty());
    fs::write(root.join("greek.txt"), "οσ ος").unwrap();
    assert_eq!(
        run(&root, contents("ΟΣ", false)).files[0].lines[0].matched,
        "οσ"
    );
    assert_eq!(run(&root, contents("ς", true)).files[0].lines[0].start, 4);
}

#[test]
fn unreadable_candidates_are_distinct_from_an_empty_search() {
    let (_temp, root) = repo();
    let file = root.join("unreadable.txt");
    fs::write(&file, "find me").unwrap();
    let _unreadable = test_support::deny_reads(&file);
    let results = run(&root, contents("find me", true));
    if fs::read(&file).is_err() {
        assert!(results.files.is_empty());
        assert!(results.unreadable);
        assert!(!results.limited);
    }
    assert!(!run(&root, files("missing-name")).unreadable);
}

#[test]
fn cached_editor_checkout_still_requires_registration_and_root_identity() {
    let fixture = crate::workspace::tests::Fixture::new(true);
    let room = fixture.register();
    let workspace = fixture.workspace();
    let tree = workspace.resolve(&room.id).unwrap();
    let searches = Searches::default();
    searches.remember(Root::worktree(&tree));
    let cached = searches.checkout(&room.id).unwrap();
    assert!(tree.same_checkout(&cached));
    assert!(workspace.check_registered(&cached).is_ok());
    assert_eq!(
        paths(
            &scan(
                Root::worktree(&cached),
                files("readme"),
                Instant::now(),
                &|| true
            )
            .unwrap()
        ),
        ["readme.txt"]
    );
    workspace.unregister(cached.project_id(), false).unwrap();
    assert_eq!(
        workspace.check_registered(&cached).unwrap_err().code,
        Code::ProjectUnregistered
    );
    fs::rename(&cached.path, cached.path.with_extension("moved")).unwrap();
    assert!(scan(
        Root::worktree(&cached),
        files("readme"),
        Instant::now(),
        &|| true
    )
    .is_err());
}

#[test]
fn limits_are_reported_without_returning_incomplete_names_or_extra_rows() {
    let (_temp, root) = repo();
    for name in ["file-1.txt", "file-2.txt", "file-3.txt"] {
        fs::write(root.join(name), "find me\nfind me\n").unwrap();
    }
    let limited = |query, results, read_bytes, inventory_bytes, time| {
        search(
            Root::fixture(&root),
            query,
            Limits {
                deadline: Instant::now() + time,
                inventory_time: time,
                inventory_bytes,
                read_bytes,
                results,
            },
            &|| true,
        )
        .unwrap()
    };
    for query in [files("file"), contents("find me", true)] {
        let result = limited(query, 1, SCAN_BYTES, INVENTORY_BYTES, PATIENT);
        assert!(result.limited);
        assert_eq!(result.files.len(), 1);
        assert!(result.files[0].lines.len() <= 1);
    }
    let result = limited(contents("find me", true), 200, 17, INVENTORY_BYTES, PATIENT);
    assert!(result.limited);
    assert_eq!(result.files.len(), 1);
    let result = limited(files("file"), 200, SCAN_BYTES, 17, PATIENT);
    assert!(result.limited);
    assert_eq!(paths(&result), ["file-1.txt"]);
    let result = limited(
        files("file"),
        200,
        SCAN_BYTES,
        INVENTORY_BYTES,
        Duration::ZERO,
    );
    assert!(result.limited);
    assert!(result.files.is_empty());
}

#[test]
fn small_inventory_keeps_tracked_names_before_untracked_names() {
    let (_temp, root) = repo();
    fs::write(root.join("z-tracked.txt"), "tracked").unwrap();
    git(&root, &["add", "z-tracked.txt"]);
    fs::write(root.join("a-new.txt"), "untracked").unwrap();
    let (list, limited) = inventory::paths(
        &root,
        b"z-tracked.txt\0a-new".len(),
        Instant::now() + SEARCH_TIME,
        &|| true,
    )
    .unwrap();
    assert!(limited);
    assert_eq!(list, b"z-tracked.txt\0");
}

#[test]
fn cancelling_a_job_stops_its_scan_and_discards_its_completion() {
    let (_temp, root) = repo();
    let searches = Searches::default();
    let old = searches.stop();
    let (entered, running) = std::sync::mpsc::channel();
    let (stop, resume) = std::sync::mpsc::channel();
    let latest = std::thread::scope(|scope| {
        let searcher = &searches;
        let checkout = &root;
        let worker = scope.spawn(move || {
            searcher.run(old, |current| {
                entered.send(()).unwrap();
                resume.recv().unwrap();
                assert!(!current());
                let results = scan(
                    Root::fixture(checkout),
                    files("file"),
                    Instant::now(),
                    current,
                )?;
                assert!(results.limited);
                Ok(results)
            })
        });
        running.recv().unwrap();
        let latest = searches.stop();
        stop.send(()).unwrap();
        assert!(worker.join().unwrap().unwrap().is_none());
        latest
    });
    assert!(searches
        .run(old, |_| panic!("a cancelled job ran"))
        .unwrap()
        .is_none());
    assert!(searches
        .run(latest, |_| Ok(Results::default()))
        .unwrap()
        .is_some());
}

#[test]
fn plain_folder_search_uses_editor_rules_without_git() {
    let temp = tempfile::tempdir().unwrap();
    let base = temp.path().canonicalize().unwrap();
    let root = base.join("folder");
    fs::create_dir(&root).unwrap();
    for dir in [
        "src",
        "node_modules",
        "dist",
        "build",
        "nested/.git",
        ".hidden",
    ] {
        fs::create_dir_all(root.join(dir)).unwrap();
    }
    for path in [
        "src/item.txt",
        "node_modules/item.txt",
        "dist/item.txt",
        "build/item.txt",
        "nested/item.txt",
        ".hidden/item.txt",
        ".env-item.txt",
    ] {
        fs::write(root.join(path), "search for this").unwrap();
    }
    fs::write(base.join("outside.txt"), "search for this").unwrap();
    symlink(&base, root.join("outside")).unwrap();
    fs::hard_link(base.join("outside.txt"), root.join("hard-item.txt")).unwrap();

    crate::git_binary::TEST_PATH.with_borrow_mut(|path| *path = Some(base.join("missing-git")));
    let workspace = crate::workspace::Workspace::new(base.join("data"), Default::default());
    workspace.register(&root).unwrap();
    let room = workspace.snapshot(false).unwrap().rooms.remove(0);
    let place = workspace.resolve(&room.id).unwrap();
    let root = Root::worktree(&place);
    for query in [files("item"), contents("search for this", true)] {
        let found = scan(root, query, Instant::now(), &|| true).unwrap();
        assert_eq!(paths(&found), ["src/item.txt"]);
        assert!(!found.limited);
    }
    let found = search(
        root,
        files("item"),
        Limits {
            deadline: Instant::now() + SEARCH_TIME,
            inventory_time: INVENTORY_TIME,
            inventory_bytes: 5,
            results: MAX_RESULTS,
            read_bytes: SCAN_BYTES,
        },
        &|| true,
    )
    .unwrap();
    assert!(found.limited);
    assert!(found.files.is_empty());

    let searches = Searches::default();
    searches.remember(root);
    crate::git_binary::TEST_PATH.with_borrow_mut(|path| *path = None);
    git(&place.path, &["init", "-q", "--template="]);
    fs::write(place.path.join(".gitignore"), "src/item.txt\n").unwrap();
    workspace
        .snapshot_with(false, |tree| searches.refresh(tree))
        .unwrap();
    let connected = searches.checkout(&room.id).unwrap();
    let find = |tree| {
        scan(Root::worktree(tree), files("item"), Instant::now(), &|| {
            true
        })
        .unwrap()
    };
    assert!(!paths(&find(&connected)).contains(&"src/item.txt"));
    fs::rename(place.path.join(".git"), base.join("git-away")).unwrap();
    assert_eq!(paths(&find(&connected)), ["src/item.txt"]);
}
