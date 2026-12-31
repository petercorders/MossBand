use super::*;
use crate::fault::Fault;
use std::{
    fs,
    io::{ErrorKind, Read, Write},
    path::PathBuf,
    sync::atomic::{AtomicBool, AtomicUsize, Ordering},
    thread,
    time::{Duration, Instant},
};

#[cfg(unix)]
use std::os::unix::fs::{symlink as link_file, symlink as link_folder};
#[cfg(windows)]
use std::os::windows::fs::{symlink_dir as link_folder, symlink_file as link_file};

/// A folder "held" that is open, in a folder of its own.
fn lab() -> (tempfile::TempDir, PathBuf, File) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().canonicalize().unwrap().join("held");
    fs::create_dir(&path).unwrap();
    let held = open(&path).unwrap();
    (dir, path, held)
}

fn write(folder: &File, name: &str, text: &str) {
    let mut file = create_file(folder, name).unwrap();
    file.write_all(text.as_bytes()).unwrap();
    file.sync_all().unwrap();
}

fn text(folder: &File, name: &str) -> String {
    let mut text = String::new();
    open_file(folder, name)
        .unwrap()
        .read_to_string(&mut text)
        .unwrap();
    text
}

fn listed(folder: &File) -> Vec<String> {
    let mut all: Vec<_> = names(folder)
        .unwrap()
        .map(|name| name.unwrap().into_string().unwrap())
        .collect();
    all.sort();
    all
}

fn refused<T>(result: io::Result<T>) {
    let kind = result.err().expect("it is refused").kind();
    assert!(!matches!(
        kind,
        ErrorKind::NotFound | ErrorKind::AlreadyExists
    ));
}

/// Does everything in the held folder and checks that `elsewhere` sees none of it.
fn everything_lands_in(held: &File, moved: &Path, elsewhere: &Path) {
    let before = fs::read_dir(elsewhere).unwrap().count();
    write(held, "new", "one");
    assert_eq!(fs::read_to_string(moved.join("new")).unwrap(), "one");
    create_folder(held, "sub").unwrap();
    let sub = open_folder(held, "sub").unwrap();
    rename(held, "new", &sub, "inner").unwrap();
    assert_eq!(fs::read_to_string(moved.join("sub/inner")).unwrap(), "one");
    rename(&sub, "inner", held, "back").unwrap();
    assert_eq!(text(held, "back"), "one");
    assert_eq!(kind(held, "back").unwrap(), Kind::File);
    assert_eq!(listed(held), ["back", "sub"]);
    sync(held).unwrap();
    remove_file(held, "back").unwrap();
    drop(sub);
    remove_folder(held, "sub").unwrap();
    assert_eq!(fs::read_dir(moved).unwrap().count(), 0);
    assert_eq!(fs::read_dir(elsewhere).unwrap().count(), before);
}

#[test]
fn a_held_folder_that_is_replaced_by_another_still_gets_the_write() {
    let (_dir, path, held) = lab();
    let moved = path.with_file_name("moved");
    fs::rename(&path, &moved).unwrap();
    fs::create_dir(&path).unwrap();
    fs::write(path.join("back"), "another").unwrap();
    everything_lands_in(&held, &moved, &path);
    assert_eq!(fs::read_to_string(path.join("back")).unwrap(), "another");
}

#[test]
fn a_held_folder_that_is_replaced_by_a_link_still_gets_the_write() {
    let (_dir, path, held) = lab();
    let moved = path.with_file_name("moved");
    let other = path.with_file_name("other");
    fs::create_dir(&other).unwrap();
    fs::rename(&path, &moved).unwrap();
    link_folder(&other, &path).unwrap();
    everything_lands_in(&held, &moved, &other);
    refused(open(&path));
}

#[test]
fn a_link_is_refused_and_only_removed_itself() {
    let (_dir, path, held) = lab();
    let outside = path.with_file_name("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("file"), "kept").unwrap();
    link_file(outside.join("file"), path.join("to-file")).unwrap();
    link_folder(&outside, path.join("to-folder")).unwrap();
    link_file(path.join("nothing"), path.join("to-nothing")).unwrap();

    refused(open_file(&held, "to-file"));
    refused(open_file(&held, "to-nothing"));
    refused(open_folder(&held, "to-folder"));
    refused(open_folder(&held, "to-file"));
    refused(remove_folder(&held, "to-folder"));
    for name in ["to-file", "to-folder", "to-nothing"] {
        assert_eq!(kind(&held, name).unwrap(), Kind::Other);
        let taken = create_file(&held, name).unwrap_err();
        assert_eq!(taken.kind(), ErrorKind::AlreadyExists);
        let taken = create_folder(&held, name).unwrap_err();
        assert_eq!(taken.kind(), ErrorKind::AlreadyExists);
    }

    // A move over a link replaces the link, and a moved link stays one.
    write(&held, "new", "new");
    rename(&held, "new", &held, "to-file").unwrap();
    assert_eq!(text(&held, "to-file"), "new");
    rename(&held, "to-nothing", &held, "moved").unwrap();
    assert_eq!(kind(&held, "moved").unwrap(), Kind::Other);
    remove_file(&held, "moved").unwrap();
    remove_file(&held, "to-folder").unwrap();
    assert_eq!(listed(&held), ["to-file"]);
    assert!(!path.join("nothing").exists());
    assert_eq!(fs::read_to_string(outside.join("file")).unwrap(), "kept");
}

#[test]
fn creating_over_something_says_so_and_leaves_it() {
    let (_dir, _, held) = lab();
    write(&held, "file", "first");
    create_folder(&held, "folder").unwrap();
    for name in ["file", "folder"] {
        let taken = create_file(&held, name).unwrap_err();
        assert_eq!(taken.kind(), ErrorKind::AlreadyExists);
        let taken = create_folder(&held, name).unwrap_err();
        assert_eq!(taken.kind(), ErrorKind::AlreadyExists);
    }
    assert_eq!(text(&held, "file"), "first");
    assert_eq!(kind(&held, "folder").unwrap(), Kind::Folder);
}

#[test]
fn what_is_missing_is_told_apart_from_what_is_refused() {
    let (_dir, path, held) = lab();
    let missing = |error: io::Error| assert_eq!(error.kind(), ErrorKind::NotFound);
    missing(open(&path.join("none")).unwrap_err());
    missing(open_file(&held, "none").unwrap_err());
    missing(open_folder(&held, "none").unwrap_err());
    missing(kind(&held, "none").unwrap_err());
    missing(rename(&held, "none", &held, "new").unwrap_err());
    missing(remove_file(&held, "none").unwrap_err());
    missing(remove_folder(&held, "none").unwrap_err());

    write(&held, "file", "kept");
    create_folder(&held, "folder").unwrap();
    write(&open_folder(&held, "folder").unwrap(), "inner", "kept");
    refused(open(&path.join("file")));
    refused(open_folder(&held, "file"));
    refused(remove_folder(&held, "file"));
    refused(remove_file(&held, "folder"));
    let inside = remove_folder(&held, "folder").unwrap_err();
    assert_eq!(inside.kind(), ErrorKind::DirectoryNotEmpty);
    assert_eq!(listed(&held), ["file", "folder"]);
}

#[test]
fn a_name_never_leads_out_of_the_folder() {
    let (_dir, path, held) = lab();
    create_folder(&held, "sub").unwrap();
    fs::write(path.join("sub/file"), "").unwrap();
    fs::write(path.with_file_name("outside"), "").unwrap();
    let mut names = vec!["", ".", "..", "../outside", "sub/file", "/"];
    if cfg!(windows) {
        names.extend(["..\\outside", "sub\\file", "sub:stream", "C:"]);
    }
    for name in names {
        let error = open_file(&held, name).unwrap_err();
        assert_eq!(error.kind(), ErrorKind::InvalidInput, "{name:?}");
        let error = rename(&held, "sub", &held, name).unwrap_err();
        assert_eq!(error.kind(), ErrorKind::InvalidInput, "{name:?}");
    }
}

#[test]
fn a_reader_sees_the_old_or_the_new_file_while_it_is_replaced() {
    let (_dir, _, held) = lab();
    let whole = |letter: &str| letter.repeat(100_000);
    write(&held, "file", &whole("a"));
    let reads = AtomicUsize::new(0);
    let failed = AtomicBool::new(false);
    thread::scope(|scope| {
        let replacing = scope.spawn(|| {
            let mut turn = 0;
            while (turn < 300 || reads.load(Ordering::Relaxed) < 300)
                && !failed.load(Ordering::Relaxed)
            {
                write(&held, "pending", &whole(["b", "c"][turn % 2]));
                rename(&held, "pending", &held, "file").unwrap();
                turn += 1;
            }
        });
        while !replacing.is_finished() {
            let mut now = String::new();
            let read = open_file(&held, "file").and_then(|mut file| file.read_to_string(&mut now));
            if read.is_err() || !["a", "b", "c"].iter().any(|letter| now == whole(letter)) {
                failed.store(true, Ordering::Relaxed);
                panic!("{read:?}, {} bytes", now.len());
            }
            reads.fetch_add(1, Ordering::Relaxed);
        }
    });
}

#[test]
fn a_file_that_is_open_can_be_replaced_and_removed() {
    let (_dir, _, held) = lab();
    write(&held, "file", "old");
    let mut old = open_file(&held, "file").unwrap();
    // The new one is still open too, as when a draft is saved.
    let mut new = create_file(&held, "pending").unwrap();
    new.write_all(b"new").unwrap();
    rename(&held, "pending", &held, "file").unwrap();
    assert_eq!(text(&held, "file"), "new");
    remove_file(&held, "file").unwrap();
    write(&held, "file", "newest");
    assert_eq!(listed(&held), ["file"]);
    let mut before = String::new();
    old.read_to_string(&mut before).unwrap();
    assert_eq!(before, "old");
}

#[test]
fn the_folders_above_are_those_it_is_in_now() {
    let (_dir, path, held) = lab();
    let other = path.with_file_name("other");
    fs::create_dir(&other).unwrap();
    let moved = other.join("moved");
    fs::rename(&path, &moved).unwrap();
    fs::create_dir(&path).unwrap();

    let mut folder = held;
    for above in moved.ancestors() {
        let there = open(above).unwrap();
        assert_eq!(identity(&folder).unwrap(), identity(&there).unwrap());
        folder = parent(&folder).unwrap();
    }
    let top = identity(&folder).unwrap();
    assert_eq!(identity(&parent(&folder).unwrap()).unwrap(), top);
}

#[test]
fn every_list_has_all_names() {
    let (_dir, path, held) = lab();
    assert!(listed(&held).is_empty());
    // More than one call to the system returns.
    let mut expected: Vec<_> = (0..2000)
        .map(|number| format!("{number:04}-{}-é", "long".repeat(15)))
        .collect();
    for name in &expected {
        fs::write(path.join(name), "").unwrap();
    }
    assert_eq!(names(&held).unwrap().take(3).count(), 3);
    assert_eq!(listed(&held), expected);
    remove_file(&held, &expected[0]).unwrap();
    expected.remove(0);
    assert_eq!(listed(&held), expected);
}

#[test]
fn another_name_of_a_file_is_counted_and_has_its_identity() {
    let (_dir, path, held) = lab();
    write(&held, "one", "");
    write(&held, "two", "");
    let one = open_file(&held, "one").unwrap();
    assert_eq!(links(&one).unwrap(), 1);
    fs::hard_link(path.join("one"), path.join("same")).unwrap();
    assert_eq!(links(&one).unwrap(), 2);
    let of = |name| identity(&open_file(&held, name).unwrap()).unwrap();
    assert_eq!(of("same"), of("one"));
    assert_ne!(of("two"), of("one"));
}

#[cfg(unix)]
#[test]
fn what_is_made_is_for_this_user_alone_and_a_pipe_is_not_waited_for() {
    use std::os::unix::fs::PermissionsExt;
    let (_dir, path, held) = lab();
    write(&held, "file", "");
    create_folder(&held, "folder").unwrap();
    let mode = |name| fs::metadata(path.join(name)).unwrap().permissions().mode() & 0o777;
    assert_eq!((mode("file"), mode("folder")), (0o600, 0o700));

    let pipe = std::ffi::CString::new(path.join("pipe").into_os_string().into_encoded_bytes());
    assert_eq!(unsafe { libc::mkfifo(pipe.unwrap().as_ptr(), 0o600) }, 0);
    open_file(&held, "pipe").unwrap();
    assert_eq!(kind(&held, "pipe").unwrap(), Kind::Other);
}

/// A virus scanner holds a file like this for a moment.
#[cfg(windows)]
#[test]
fn a_file_that_another_program_holds_is_waited_for() {
    use std::os::windows::fs::OpenOptionsExt;
    let (_dir, path, held) = lab();
    let hold = |name| {
        fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(path.join(name))
            .unwrap()
    };
    let released = |name, action: &(dyn Fn() + Sync)| {
        let holder = hold(name);
        thread::scope(|scope| {
            scope.spawn(action);
            thread::sleep(Duration::from_millis(200));
            drop(holder);
        });
    };
    write(&held, "file", "old");
    released("file", &|| assert_eq!(text(&held, "file"), "old"));
    write(&held, "pending", "new");
    released("file", &|| rename(&held, "pending", &held, "file").unwrap());
    assert_eq!(text(&held, "file"), "new");
    released("file", &|| remove_file(&held, "file").unwrap());

    write(&held, "file", "held");
    let _holder = hold("file");
    refused(open_file(&held, "file"));
}

/// A stage holding "new" as "previous", beside a folder with "old" as "file".
fn swapping() -> (tempfile::TempDir, File, File) {
    let (dir, _, held) = lab();
    create_folder(&held, "stage").unwrap();
    create_folder(&held, "parent").unwrap();
    let stage = open_folder(&held, "stage").unwrap();
    let parent = open_folder(&held, "parent").unwrap();
    write(&stage, "previous", "new");
    write(&parent, "file", "old");
    (dir, stage, parent)
}

/// The identities of "old" and "new", wherever they end up.
fn both(stage: &File, parent: &File) -> ((u64, u64), (u64, u64)) {
    (
        stat(parent, "file").unwrap().identity,
        stat(stage, "previous").unwrap().identity,
    )
}

fn swapped(stage: &File, parent: &File, (old, new): ((u64, u64), (u64, u64))) {
    assert_eq!(text(parent, "file"), "new");
    assert_eq!(text(stage, "previous"), "old");
    assert_eq!(stat(parent, "file").unwrap().identity, new);
    assert_eq!(stat(stage, "previous").unwrap().identity, old);
    assert_eq!(listed(parent), ["file"]);
    assert_eq!(listed(stage), ["previous"]);
}

/// Swaps in the steps of Windows, running `after` between them.
fn swap_in_steps(
    stage: &File,
    parent: &File,
    after: impl FnMut(u8) -> io::Result<()> + 'static,
) -> Result<(), Fault> {
    super::swap::AFTER_STEP.set(Some(Box::new(after)));
    let result = super::swap::in_steps(stage, "previous".as_ref(), parent, "file".as_ref());
    super::swap::AFTER_STEP.set(None);
    result
}

fn settle(stage: &File, parent: &File) {
    settle_swap(stage, "previous", parent, "file").unwrap();
}

#[test]
fn a_swap_exchanges_the_contents_and_the_identities() {
    let (_dir, stage, parent) = swapping();
    let was = both(&stage, &parent);
    swap(&stage, "previous", &parent, "file").unwrap();
    swapped(&stage, &parent, was);

    let (_dir, stage, parent) = swapping();
    let was = both(&stage, &parent);
    swap_in_steps(&stage, &parent, |_| Ok(())).unwrap();
    swapped(&stage, &parent, was);
    settle(&stage, &parent);
    swapped(&stage, &parent, was);
}

#[test]
fn a_new_name_that_is_taken_is_not_replaced() {
    let (_dir, stage, parent) = swapping();
    let taken = rename_new(&stage, "previous", &parent, "file").unwrap_err();
    assert_eq!(taken.kind(), ErrorKind::AlreadyExists);
    assert_eq!(text(&parent, "file"), "old");
    assert_eq!(text(&stage, "previous"), "new");
}

#[test]
fn a_swap_that_stops_after_any_step_is_settled_from_what_is_there() {
    for stop in [1, 2] {
        let (_dir, stage, parent) = swapping();
        let was = both(&stage, &parent);
        let stopped = swap_in_steps(&stage, &parent, move |step| {
            if step == stop {
                return Err(ErrorKind::Interrupted.into());
            }
            Ok(())
        });
        assert!(stopped.is_err());
        assert!(holds_displaced(&stage));
        assert_eq!(text(&stage, "displaced"), "old");
        if stop == 1 {
            assert_eq!(listed(&parent), [""; 0]);
        } else {
            assert_eq!(listed(&stage), ["displaced"]);
        }
        // Settling twice changes nothing more.
        for _ in 0..2 {
            settle(&stage, &parent);
            if stop == 1 {
                assert_eq!(text(&parent, "file"), "old");
                assert_eq!(text(&stage, "previous"), "new");
                assert_eq!(both(&stage, &parent), was);
                assert_eq!(listed(&stage), ["previous"]);
            } else {
                swapped(&stage, &parent, was);
            }
        }
    }
}

#[test]
fn a_file_put_at_the_name_during_a_swap_survives_and_so_do_both_others() {
    let (_dir, stage, parent) = swapping();
    let was = both(&stage, &parent);
    let beside = parent.try_clone().unwrap();
    let result = swap_in_steps(&stage, &parent, move |step| {
        if step == 1 {
            write(&beside, "file", "theirs");
        }
        Ok(())
    });
    assert!(result.is_err());
    for _ in 0..2 {
        assert_eq!(text(&parent, "file"), "theirs");
        assert_eq!(text(&stage, "displaced"), "old");
        assert_eq!(text(&stage, "previous"), "new");
        assert_eq!(stat(&stage, "displaced").unwrap().identity, was.0);
        assert_eq!(stat(&stage, "previous").unwrap().identity, was.1);
        settle(&stage, &parent);
    }
}

#[test]
fn a_second_step_that_fails_puts_the_file_back() {
    let (_dir, stage, parent) = swapping();
    let old = stat(&parent, "file").unwrap().identity;
    let beside = stage.try_clone().unwrap();
    let result = swap_in_steps(&stage, &parent, move |step| {
        if step == 1 {
            remove_file(&beside, "previous").unwrap();
        }
        Ok(())
    });
    assert!(result.is_err());
    assert_eq!(text(&parent, "file"), "old");
    assert_eq!(stat(&parent, "file").unwrap().identity, old);
    assert_eq!(listed(&stage), [""; 0]);
}

/// A program that does not share the deletion of its file.
#[cfg(windows)]
#[test]
fn a_file_that_is_held_against_renaming_is_not_swapped() {
    use std::os::windows::fs::OpenOptionsExt;
    let (_dir, stage, parent) = swapping();
    let was = both(&stage, &parent);
    let holder = fs::OpenOptions::new()
        .read(true)
        // To read and to write, not to delete.
        .share_mode(1 | 2)
        .open(path(&parent).unwrap().join("file"))
        .unwrap();
    assert!(swap(&stage, "previous", &parent, "file").is_err());
    drop(holder);
    assert_eq!(text(&parent, "file"), "old");
    assert_eq!(text(&stage, "previous"), "new");
    assert_eq!(both(&stage, &parent), was);
    assert_eq!(listed(&stage), ["previous"]);
}

fn is_locked(path: &Path) -> bool {
    match Locked::now(open(path).unwrap()) {
        Ok(_) => false,
        Err(error) => {
            assert_eq!(error.kind(), ErrorKind::WouldBlock);
            true
        }
    }
}

#[test]
fn a_second_holder_of_the_lock_is_told_so_or_waits() {
    let (_dir, path, held) = lab();
    let first = Locked::now(held).unwrap();
    assert!(is_locked(&path));
    let got = AtomicBool::new(false);
    thread::scope(|scope| {
        let waiting = scope.spawn(|| {
            let second = Locked::wait(open(&path).unwrap()).unwrap();
            got.store(true, Ordering::SeqCst);
            drop(second);
        });
        // It must not get the lock. There is no state to wait for in that.
        thread::sleep(Duration::from_millis(200));
        assert!(!got.load(Ordering::SeqCst));
        drop(first);
        waiting.join().unwrap();
    });
    assert!(got.load(Ordering::SeqCst));
    assert!(!is_locked(&path));
}

const HOLD: &str = "MOSSBAND_TEST_HOLD";

/// Not a test of its own: the process that the next test kills.
#[test]
fn holds_a_lock_until_killed() {
    let Some(path) = std::env::var_os(HOLD) else {
        return;
    };
    let _locked = Locked::now(open(Path::new(&path)).unwrap()).unwrap();
    fs::write(Path::new(&path).join("ready"), "").unwrap();
    thread::sleep(Duration::from_secs(60));
}

#[test]
fn the_lock_is_free_after_its_process_was_killed() {
    let (_dir, path, _held) = lab();
    let (_, tests) = module_path!().split_once("::").unwrap();
    let mut holder = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", &format!("{tests}::holds_a_lock_until_killed")])
        .env(HOLD, &path)
        .stdout(std::process::Stdio::null())
        .spawn()
        .unwrap();
    until(|| path.join("ready").exists());
    assert!(is_locked(&path));
    holder.kill().unwrap();
    holder.wait().unwrap();
    // Windows may free it a moment after the process has ended.
    until(|| !is_locked(&path));
}

fn until(mut done: impl FnMut() -> bool) {
    let begun = Instant::now();
    while !done() {
        assert!(begun.elapsed() < Duration::from_secs(20));
        thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn a_locked_folder_can_be_renamed_and_removed() {
    let (_dir, path, held) = lab();
    create_folder(&held, "entry").unwrap();
    let mut entry = Locked::now(open_folder(&held, "entry").unwrap()).unwrap();
    entry.rename(&held, "entry", "retired").unwrap();
    assert!(is_locked(&path.join("retired")));
    remove_lock(&entry).unwrap();
    remove_folder(&held, "retired").unwrap();
    assert!(listed(&held).is_empty());
}

/// Lets every user of the computer read what is at the path.
fn open_to_others(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }
    #[cfg(windows)]
    assert!(std::process::Command::new("icacls")
        .arg(path)
        .args(["/grant", "*S-1-1-0:(RX)"])
        .status()
        .unwrap()
        .success());
}

#[test]
fn what_another_user_may_read_is_not_private() {
    let (_dir, path, held) = lab();
    create_folder(&held, "folder").unwrap();
    let folder = open_folder(&held, "folder").unwrap();
    write(&folder, "file", "text");
    assert!(is_private(&folder).unwrap());
    assert!(is_private(&open_file(&folder, "file").unwrap()).unwrap());

    open_to_others(&path.join("folder").join("file"));
    assert!(!is_private(&open_file(&folder, "file").unwrap()).unwrap());
    open_to_others(&path.join("folder"));
    assert!(!is_private(&open_folder(&held, "folder").unwrap()).unwrap());
}

#[test]
fn the_stat_of_a_file_changes_when_its_content_is_replaced() {
    let (_dir, _path, held) = lab();
    write(&held, "file", "old");
    let old = stat(&held, "file").unwrap();
    assert_eq!((old.kind, old.links, old.size), (Kind::File, 1, 3));
    let file = open_file(&held, "file").unwrap();
    assert_eq!(old.identity, identity(&file).unwrap());
    // Since 1970, and not since another start.
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;
    assert!((now - old.modified.0).abs() < 600 && (now - old.changed.0).abs() < 600);

    write(&held, "pending", "longer");
    rename(&held, "pending", &held, "file").unwrap();
    let new = stat(&held, "file").unwrap();
    assert_ne!(new.identity, old.identity);
    assert_eq!(new.size, 6);
}

#[test]
fn the_path_of_a_folder_follows_it() {
    let (_dir, held_path, held) = lab();
    let moved = held_path.with_file_name("moved");
    fs::rename(&held_path, &moved).unwrap();
    let found = path(&held).unwrap();
    assert_eq!(found.canonicalize().unwrap(), moved.canonicalize().unwrap());
}

#[test]
fn what_is_above_says_whether_a_folder_is_in_git_or_in_another() {
    let (_dir, _path, held) = lab();
    create_folder(&held, "a").unwrap();
    let a = open_folder(&held, "a").unwrap();
    assert_eq!(inside(&a, identity(&held).unwrap()).unwrap(), Some(true));
    assert_eq!(inside(&held, identity(&a).unwrap()).unwrap(), Some(false));
    assert_eq!(in_git(&a).unwrap(), Some(false));
    create_folder(&held, ".git").unwrap();
    assert_eq!(in_git(&a).unwrap(), Some(true));
}

#[test]
fn a_file_is_opened_to_be_read_and_changed() {
    let (_dir, path, held) = lab();
    write(&held, "file", "old");
    let mut file = open_file_to_change(&held, "file").unwrap();
    let mut read = String::new();
    file.read_to_string(&mut read).unwrap();
    file.write_all(b" and new").unwrap();
    assert_eq!(
        (read.as_str(), text(&held, "file")),
        ("old", "old and new".into())
    );

    let missing = open_file_to_change(&held, "none").unwrap_err();
    assert_eq!(missing.kind(), ErrorKind::NotFound);
    create_folder(&held, "folder").unwrap();
    refused(open_file_to_change(&held, "folder"));
    link_file(path.join("file"), path.join("link")).unwrap();
    refused(open_file_to_change(&held, "link"));
    assert_eq!(
        open_file_to_change(&held, "../held").unwrap_err().kind(),
        ErrorKind::InvalidInput
    );

    let mut permissions = fs::metadata(path.join("file")).unwrap().permissions();
    permissions.set_readonly(true);
    fs::set_permissions(path.join("file"), permissions.clone()).unwrap();
    assert!(stat(&held, "file").unwrap().read_only);
    let changed = open_file_to_change(&held, "file").map(drop);
    // Root may write it all the same on Unix.
    #[cfg(unix)]
    let changed = changed.and(Err::<(), _>(io::Error::from(ErrorKind::PermissionDenied)));
    assert_eq!(changed.unwrap_err().kind(), ErrorKind::PermissionDenied);
    #[allow(clippy::permissions_set_readonly_false)] // Only to remove the folder of the test.
    permissions.set_readonly(false);
    fs::set_permissions(path.join("file"), permissions).unwrap();
    assert!(!stat(&held, "file").unwrap().read_only);
}

#[test]
fn an_open_file_tells_what_its_name_tells() {
    let (_dir, _path, held) = lab();
    write(&held, "file", "text");
    let file = open_file(&held, "file").unwrap();
    let all = |stat: Stat| {
        (
            (stat.kind, stat.identity, stat.links, stat.size),
            (stat.modified, stat.changed),
            (stat.mode, stat.owner, stat.group, stat.read_only),
        )
    };
    assert_eq!(
        all(stat_open(&file).unwrap()),
        all(stat(&held, "file").unwrap())
    );
    assert_eq!(stat_open(&held).unwrap().kind, Kind::Folder);
    // The open file stays the one it was.
    write(&held, "pending", "longer");
    rename(&held, "pending", &held, "file").unwrap();
    assert_eq!(stat_open(&file).unwrap().size, 4);
    assert_eq!(stat(&held, "file").unwrap().size, 6);
}

/// The editor builds the version of a document from these, and compares it with stored ones.
#[cfg(unix)]
#[test]
fn an_open_file_tells_the_numbers_the_standard_library_tells() {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    let (_dir, path, held) = lab();
    write(&held, "file", "text");
    fs::set_permissions(path.join("file"), fs::Permissions::from_mode(0o640)).unwrap();
    let file = open_file(&held, "file").unwrap();
    let (told, known) = (stat_open(&file).unwrap(), file.metadata().unwrap());
    assert_eq!(told.identity, (known.dev(), known.ino()));
    assert_eq!(
        (told.mode, told.owner, told.group, told.size, told.links),
        (
            known.mode(),
            known.uid(),
            known.gid(),
            known.len(),
            known.nlink()
        )
    );
    assert_eq!(told.modified, (known.mtime(), known.mtime_nsec()));
    assert_eq!(told.changed, (known.ctime(), known.ctime_nsec()));
}

#[test]
fn a_refused_link_or_a_file_for_a_folder_is_told_from_other_failures() {
    let (_dir, path, held) = lab();
    write(&held, "file", "");
    create_folder(&held, "folder").unwrap();
    link_file(path.join("file"), path.join("to-file")).unwrap();
    link_folder(path.join("folder"), path.join("to-folder")).unwrap();
    for error in [
        open_file(&held, "to-file").unwrap_err(),
        open_file_to_change(&held, "to-file").unwrap_err(),
        open_folder(&held, "to-folder").unwrap_err(),
        open_folder(&held, "file").unwrap_err(),
        open(&path.join("file")).unwrap_err(),
        open(&path.join("to-folder")).unwrap_err(),
    ] {
        assert!(is_blocked(&error), "{error:?}");
    }
    for error in [
        open_file(&held, "none").unwrap_err(),
        create_file(&held, "file").unwrap_err(),
        open_file(&held, "a/b").unwrap_err(),
        remove_folder(&held, "none").unwrap_err(),
    ] {
        assert!(!is_blocked(&error), "{error:?}");
    }
}
