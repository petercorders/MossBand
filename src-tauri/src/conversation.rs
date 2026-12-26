//! Which Codex conversation can go on in which worktree.
//!
//! Codex opens the conversation of any folder when it is given its id, and `--last` goes by the path
//! alone, so it also opens the one of a worktree that was removed and made again at the same path.
//! Mossband therefore remembers the id itself, for the folder and not for its path, and offers only
//! a conversation that was seen to begin and to go on in that folder. Only ids are kept, never
//! anything that was said.

use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap},
    ffi::CString,
    fmt, fs,
    hash::{DefaultHasher, Hash, Hasher},
    io::{self, Write},
    os::unix::ffi::OsStrExt,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, PoisonError},
};

const FILE: &str = "conversations.json";

/// The id of a conversation. Codex uses UUIDs, and nothing else is taken for one.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Thread(u64, u64);

impl Thread {
    pub fn parse(text: &str) -> Option<Self> {
        let parts: Vec<&str> = text.split('-').collect();
        let lengths: Vec<usize> = parts.iter().map(|part| part.len()).collect();
        let digits = parts.concat();
        if lengths != [8, 4, 4, 4, 12] || !digits.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return None;
        }
        let half = |digits| u64::from_str_radix(digits, 16).ok();
        Some(Self(half(&digits[..16])?, half(&digits[16..])?))
    }

    /// When it began, in milliseconds since 1970. The ids of Codex (version 7) start with that.
    fn began(self) -> Option<u64> {
        ((self.0 >> 12) & 0xf == 7).then_some(self.0 >> 16)
    }
}

impl fmt::Display for Thread {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let digits = format!("{:016x}{:016x}", self.0, self.1);
        let parts = [0..8, 8..12, 12..16, 16..20, 20..32].map(|part| &digits[part]);
        f.write_str(&parts.join("-"))
    }
}

/// Text is compared by this number, so that no path leaves the hook.
pub fn number(text: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    text.hash(&mut hasher);
    hasher.finish()
}

/// What a hook says about the conversation it ran in.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Talk {
    pub thread: Thread,
    /// The folder it is in now.
    pub folder: u64,
    /// The folder it began in. Absent when its record does not say.
    pub born: Option<u64>,
    /// The conversation it was split off from, whose words it holds.
    pub parent: Option<Thread>,
    /// A TUI side chat, which cannot replace its main conversation.
    pub side: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Offer {
    /// No conversation is known.
    None,
    Ready,
    /// There was one, and it is not certain which or whose.
    Unsure,
}

/// By folder: the conversation, or something else where the last one is not certain.
type Known = BTreeMap<String, serde_json::Value>;

/// The number of the last session of each folder. An earlier one has no say any more.
#[derive(Clone, Default)]
pub struct Conversations(Arc<Mutex<HashMap<String, u64>>>);

impl Conversations {
    /// Follows a session that starts in a folder. `key` names the folder wherever it is moved, and
    /// `starting` is the millisecond since 1970 in which Codex is about to be launched.
    pub fn follow(
        &self,
        data: &Path,
        key: String,
        folder: &Path,
        starting: Option<u64>,
    ) -> Follower {
        let mut sessions = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let session = sessions.entry(key.clone()).or_default();
        *session += 1;
        Follower {
            shared: self.clone(),
            data: data.to_owned(),
            session: *session,
            folder: folder.to_str().map(number),
            starting,
            key,
            told: Arc::default(),
        }
    }

    /// The conversation that may go on in a folder.
    pub fn of(&self, data: &Path, key: &str) -> Result<Option<Thread>, ()> {
        let _held = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        match read(data).map_err(drop)?.get(key) {
            None => Ok(None),
            Some(thread) => known_as(thread).map(Some).ok_or(()),
        }
    }
}

/// Writes down which conversation one session holds.
#[derive(Clone)]
pub struct Follower {
    shared: Conversations,
    data: PathBuf,
    key: String,
    session: u64,
    folder: Option<u64>,
    starting: Option<u64>,
    /// Whether a hook has named the conversation.
    told: Arc<Mutex<bool>>,
}

impl Follower {
    pub fn heard(&self, talk: Talk) {
        *self.told.lock().unwrap_or_else(PoisonError::into_inner) = true;
        self.write(|known| {
            let here = self.folder == Some(talk.folder);
            let last = known.get(&self.key).and_then(known_as);
            if talk.side {
                return last
                    .filter(|&main| here && talk.parent == Some(main) && talk.thread != main);
            }
            // Chosen by hand inside Codex, it may be one of another worktree.
            let elsewhere = known
                .iter()
                .any(|(key, one)| key != &self.key && known_as(one) == Some(talk.thread));
            // The path may have belonged to another worktree, even after this folder was created.
            let since = talk.thread.began().zip(self.starting);
            let alive = since.is_some_and(|(began, starting)| began > starting);
            // One that was split off goes on with the words of the one before it.
            let whole = talk.parent.is_none() || talk.parent == last;
            // A folder that was moved began its conversations under its old path.
            let own = last == Some(talk.thread) || talk.born == self.folder && alive && whole;
            (here && own && !elsewhere).then_some(talk.thread)
        });
    }

    /// Codex works on a request. Without a hook nobody knows in which conversation.
    pub fn worked(&self) {
        if !*self.told.lock().unwrap_or_else(PoisonError::into_inner) {
            self.unsure();
        }
    }

    pub fn unsure(&self) {
        self.write(|_| None);
    }

    /// A record that cannot be written costs the offer and not the session.
    fn write(&self, thread: impl FnOnce(&Known) -> Option<Thread>) {
        let sessions = self.shared.0.lock().unwrap_or_else(PoisonError::into_inner);
        if sessions.get(&self.key) != Some(&self.session) {
            return;
        }
        let mut known = match read(&self.data) {
            Ok(known) => known,
            Err(error) => {
                if error.kind() != io::ErrorKind::InvalidData
                    || crate::record_file::preserve(&self.data, FILE, "conversations-damaged-")
                        .is_err()
                {
                    eprintln!("Mossband cannot read the conversation list: {error}");
                    return;
                }
                Known::new()
            }
        };
        let thread = thread(&known).map(|thread| thread.to_string()).into();
        if known.get(&self.key) != Some(&thread) {
            known.insert(self.key.clone(), thread);
            if let Err(error) = store(&self.data, &known) {
                eprintln!("Mossband cannot remember a conversation: {error}");
            }
        }
    }
}

fn known_as(thread: &serde_json::Value) -> Option<Thread> {
    Thread::parse(thread.as_str()?)
}

/// A file that is there and cannot be read may have known a conversation.
fn read(data: &Path) -> io::Result<Known> {
    crate::record_file::read(&data.join(FILE))
}

fn store(data: &Path, known: &Known) -> io::Result<()> {
    let mut file = tempfile::NamedTempFile::new_in(data)?;
    file.write_all(&serde_json::to_vec_pretty(known)?)?;
    file.as_file().sync_all()?;
    file.persist(data.join(FILE))?;
    fs::File::open(data)?.sync_all()?;
    Ok(())
}

/// Whether some program holds this conversation. Codex keeps a file of that name open for as long as
/// it may write to it. Nothing is opened or locked here, and where Codex has no such file it says
/// itself that the conversation is in use.
pub fn in_use(codex_home: &Path, thread: Thread) -> bool {
    held(&codex_home.join(format!("thread-writer-locks/{thread}.lock")))
}

#[cfg(target_os = "macos")]
fn held(path: &Path) -> bool {
    use std::ffi::{c_char, c_int, c_void};

    const ALL: u32 = 1;
    extern "C" {
        fn proc_listpidspath(
            kind: u32,
            info: u32,
            path: *const c_char,
            flags: u32,
            buffer: *mut c_void,
            size: c_int,
        ) -> c_int;
    }
    let Ok(path) = CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    let mut pids = [0 as c_int; 16];
    // SAFETY: the path is a valid C string and the buffer as large as stated.
    let length = unsafe {
        proc_listpidspath(
            ALL,
            0,
            path.as_ptr(),
            0,
            pids.as_mut_ptr().cast(),
            size_of_val(&pids) as c_int,
        )
    };
    length > 0
}

#[cfg(not(target_os = "macos"))]
fn held(_: &Path) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    // Begun at 5 and at 6 milliseconds.
    const ONE: &str = "00000000-0005-7a92-a615-7a479eff6fb1";
    const TWO: &str = "00000000-0006-7000-8000-000000000002";
    const STARTING: Option<u64> = Some(4);

    fn talk(id: &str, folder: &str, born: Option<&str>) -> Talk {
        Talk {
            thread: Thread::parse(id).unwrap(),
            folder: number(folder),
            born: born.map(number),
            parent: None,
            side: false,
        }
    }

    #[test]
    fn preserves_a_damaged_conversation_file_before_writing_again() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let damaged = format!(r#"{{"b": "{ONE}", "#);
        fs::write(data.join(FILE), &damaged).unwrap();
        let all = Conversations::default();
        let a = all.follow(data, "a".into(), Path::new("/a"), STARTING);
        a.heard(talk(TWO, "/a", Some("/a")));
        assert_eq!(all.of(data, "a"), Ok(Thread::parse(TWO)));
        assert!(fs::read_dir(data).unwrap().flatten().any(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with("conversations-damaged-")
                && fs::read_to_string(entry.path().join(FILE)).is_ok_and(|text| text == damaged)
        }));
    }

    #[test]
    fn only_a_uuid_is_an_id() {
        for id in [ONE, TWO] {
            assert_eq!(Thread::parse(id).unwrap().to_string(), id);
        }
        for other in [
            "",
            "--last",
            "hunter2",
            "01a2af880bf37a92a6157a479eff6fb1",
            "01a2af88-0bf3-7a92-a615-7a479eff6fb",
            "01a2af88-0bf3-7a92-a615-7a479eff6fbg",
            "01a2af88-0bf3-7a92-a615-7a479eff6fb1-",
            "+1a2af88-0bf3-7a92-a615-7a479eff6fb1",
        ] {
            assert_eq!(Thread::parse(other), None, "{other}");
        }
    }

    #[test]
    fn a_folder_is_offered_only_what_began_and_went_on_there() {
        let data = tempfile::tempdir().unwrap();
        let data = data.path();
        let all = Conversations::default();
        let of = |key: &str| all.of(data, key).map(|one| one.map(|one| one.to_string()));
        let a = all.follow(data, "a".into(), Path::new("/a"), STARTING);
        assert_eq!(of("a"), Ok(None));
        a.heard(talk(ONE, "/a", Some("/a")));
        assert_eq!(of("a"), Ok(Some(ONE.into())));
        assert_eq!(of("b"), Ok(None));

        // Taken over by hand: from a folder that is known, from one that is not, and where the
        // record does not say. The folder it came from keeps it.
        let b = all.follow(data, "b".into(), Path::new("/b"), STARTING);
        for foreign in [
            talk(ONE, "/b", Some("/b")),
            talk(TWO, "/b", Some("/a")),
            talk(TWO, "/b", None),
            talk(TWO, "/a", Some("/b")),
        ] {
            b.heard(talk(TWO, "/b", Some("/b")));
            assert_eq!(of("b"), Ok(Some(TWO.into())));
            let other = all.follow(data, "c".into(), Path::new("/b"), STARTING);
            fs::remove_file(data.join(FILE)).unwrap();
            a.heard(talk(ONE, "/a", Some("/a")));
            other.heard(foreign);
            assert_eq!(of("c"), Err(()), "{foreign:?}");
            assert_eq!(of("a"), Ok(Some(ONE.into())));
        }

        // Moved: the same folder under another path.
        let moved = all.follow(data, "a".into(), Path::new("/moved"), STARTING);
        moved.heard(talk(ONE, "/moved", Some("/a")));
        assert_eq!(of("a"), Ok(Some(ONE.into())));
        moved.heard(talk(TWO, "/moved", Some("/moved")));
        assert_eq!(of("a"), Ok(Some(TWO.into())));
        // The session before it has no say any more.
        a.heard(talk(ONE, "/a", Some("/a")));
        a.worked();
        assert_eq!(of("a"), Ok(Some(TWO.into())));
    }

    #[test]
    fn a_conversation_older_than_its_session_or_split_off_from_another_is_not_its_own() {
        let data = tempfile::tempdir().unwrap();
        let data = data.path();
        let all = Conversations::default();
        let of = |key: &str| all.of(data, key).map(|one| one.map(|one| one.to_string()));
        let old = "00000000-0004-7a92-a615-7a479eff6fb1";
        let timeless = "01a2af88-0bf3-4a92-a615-7a479eff6fb1";
        // The path used to belong to another folder. This session began in millisecond 4.
        let a = all.follow(data, "a".into(), Path::new("/a"), STARTING);
        for id in [old, timeless] {
            a.heard(talk(id, "/a", Some("/a")));
            assert_eq!(of("a"), Err(()), "{id}");
        }
        a.heard(talk(ONE, "/a", Some("/a")));
        assert_eq!(of("a"), Ok(Some(ONE.into())));
        let mut unknown = all.follow(data, "b".into(), Path::new("/b"), STARTING);
        unknown.starting = None;
        unknown.heard(talk(TWO, "/b", Some("/b")));
        assert_eq!(of("b"), Err(()));

        // Split off from the one that is known here, and from one that is not.
        let part = |parent: &str| Talk {
            parent: Thread::parse(parent),
            ..talk(TWO, "/a", Some("/a"))
        };
        a.heard(part(old));
        assert_eq!(of("a"), Err(()));
        a.heard(talk(ONE, "/a", Some("/a")));
        a.heard(part(ONE));
        // It stays so with every request that follows.
        a.heard(part(ONE));
        assert_eq!(of("a"), Ok(Some(TWO.into())));
    }

    #[test]
    fn a_side_chat_keeps_only_its_known_main_conversation() {
        let data = tempfile::tempdir().unwrap();
        let data = data.path();
        let all = Conversations::default();
        let main = Thread::parse(ONE);
        let side = Talk {
            parent: main,
            side: true,
            ..talk(TWO, "/a", Some("/a"))
        };
        let a = all.follow(data, "a".into(), Path::new("/a"), STARTING);
        a.heard(side);
        assert_eq!(all.of(data, "a"), Err(()));
        a.heard(talk(ONE, "/a", Some("/a")));
        a.heard(side);
        assert_eq!(all.of(data, "a"), Ok(main));
        for uncertain in [
            Talk {
                parent: None,
                ..side
            },
            Talk {
                folder: number("/b"),
                ..side
            },
            Talk {
                thread: main.unwrap(),
                ..side
            },
        ] {
            a.heard(talk(ONE, "/a", Some("/a")));
            a.heard(uncertain);
            assert_eq!(all.of(data, "a"), Err(()));
        }
    }

    #[test]
    fn work_without_a_hook_leaves_nothing_certain() {
        let data = tempfile::tempdir().unwrap();
        let data = data.path();
        let all = Conversations::default();
        let first = all.follow(data, "a".into(), Path::new("/a"), STARTING);
        first.heard(talk(ONE, "/a", Some("/a")));
        first.worked();
        assert!(all.of(data, "a").unwrap().is_some());
        // Opened and closed again, the next one changes nothing. Its work does.
        let second = all.follow(data, "a".into(), Path::new("/a"), STARTING);
        assert!(all.of(data, "a").unwrap().is_some());
        second.worked();
        assert_eq!(all.of(data, "a"), Err(()));
        // The hook of the first request may come after the first sign of work.
        second.heard(talk(TWO, "/a", Some("/a")));
        assert!(all.of(data, "a").unwrap().is_some());
    }

    #[test]
    fn what_cannot_be_read_offers_nothing() {
        let data = tempfile::tempdir().unwrap();
        let all = Conversations::default();
        for (content, expected) in [
            ("{", Err(())),
            (r#"{"b": 5}"#, Ok(None)),
            (r#"{"a": 5}"#, Err(())),
            (r#"{"a": "--last"}"#, Err(())),
            (r#"{"a": null}"#, Err(())),
        ] {
            fs::write(data.path().join(FILE), content).unwrap();
            assert_eq!(all.of(data.path(), "a"), expected, "{content}");
        }
        // One that is wrong costs no other.
        let mixed = format!(r#"{{"a": 5, "b": "{ONE}"}}"#);
        fs::write(data.path().join(FILE), mixed).unwrap();
        let next = all.follow(data.path(), "c".into(), Path::new("/c"), STARTING);
        next.heard(talk(TWO, "/c", Some("/c")));
        for (key, id) in [("b", ONE), ("c", TWO)] {
            assert_eq!(all.of(data.path(), key), Ok(Thread::parse(id)));
        }
        // No data folder: the session goes on.
        let lost = all.follow(Path::new("/nowhere"), "a".into(), Path::new("/a"), STARTING);
        lost.heard(talk(ONE, "/a", Some("/a")));
        lost.worked();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_conversation_is_in_use_while_a_program_holds_its_file() {
        let home = tempfile::tempdir().unwrap();
        let thread = Thread::parse(ONE).unwrap();
        assert!(!in_use(home.path(), thread));
        let locks = home.path().join("thread-writer-locks");
        fs::create_dir(&locks).unwrap();
        let held = fs::File::create(locks.join(format!("{ONE}.lock"))).unwrap();
        assert!(in_use(home.path(), thread));
        assert!(!in_use(home.path(), Thread::parse(TWO).unwrap()));
        drop(held);
        assert!(!in_use(home.path(), thread));
    }
}
