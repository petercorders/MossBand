//! Which Codex conversation can go on in which worktree.
//!
//! Codex opens the conversation of any folder when it is given its id, and `--last` goes by the path
//! alone, so it also opens the one of a worktree that was removed and made again at the same path.
//! Mossband therefore remembers the id itself, for the folder and not for its path, and offers only
//! a conversation that was seen to begin and to go on in that folder. Mossband keeps ids and the
//! turn timestamps used to check recency. It does not keep conversation contents.

#[cfg(windows)]
use crate::held_folder;
use crate::record_file;
use serde::{Deserialize, Serialize};
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fmt, fs,
    hash::{DefaultHasher, Hash, Hasher},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, PoisonError},
    time::{Duration, SystemTime},
};

mod transcript;
pub(crate) use transcript::{beginning, Recovery};

const FILE: &str = "conversations.json";
const IN_PROGRESS: &str = "conversations-in-progress";

/// The id of a conversation. Codex uses UUIDs, and nothing else is taken for one.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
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
    pub fn began(self) -> Option<u64> {
        ((self.0 >> 12) & 0xf == 7 && self.1 >> 62 == 2).then_some(self.0 >> 16)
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
    /// The ended session may still write its last observation.
    Checking,
    Ready,
    /// The saved id is available after an interrupted session, with its start time if known.
    Interrupted {
        began: Option<u64>,
    },
    /// A previous app session ended before its final observation could be verified.
    Unfinished {
        began: Option<u64>,
    },
    /// There was one, and it is not certain which or whose.
    Unsure,
    /// The latest observation could not be saved yet.
    Unwritten,
    /// A later version of Mossband wrote the file, so this one adds nothing to it.
    Newer,
}

pub enum LookupError {
    Unsure,
    Unwritten,
    Unfinished(Option<u64>),
    Newer,
}

pub struct Saved {
    pub thread: Thread,
    interrupted: bool,
}

/// By folder: the conversation, or something else where the last one is not certain.
type Known = BTreeMap<String, serde_json::Value>;

enum Observation {
    Talk {
        talk: Talk,
        folder: Option<u64>,
        starting: Option<u64>,
        turn_started: Option<u64>,
        heard: Arc<Mutex<Heard>>,
    },
    Unsure,
    Checked {
        value: serde_json::Value,
        turn_started: Option<u64>,
    },
}

impl Observation {
    fn value(&self, key: &str, known: &Known) -> serde_json::Value {
        let thread = match *self {
            Self::Checked { ref value, .. } => return value.clone(),
            Self::Unsure => None,
            Self::Talk {
                talk,
                folder,
                starting,
                ref heard,
                ..
            } => {
                let here = folder == Some(talk.folder);
                let last = known.get(key).and_then(known_as);
                if talk.side {
                    return last
                        .filter(|&main| here && talk.parent == Some(main) && talk.thread != main)
                        .map(|thread| thread.to_string())
                        .into();
                }
                // A conversation picked by hand can belong to another worktree.
                let elsewhere = known
                    .iter()
                    .any(|(other, one)| other != key && known_as(one) == Some(talk.thread));
                let alive = talk
                    .thread
                    .began()
                    .zip(starting)
                    .is_some_and(|(began, starting)| began > starting);
                let whole = talk.parent.is_none() || talk.parent == last;
                let mut heard = heard.lock().unwrap_or_else(PoisonError::into_inner);
                let own = heard.own.contains(&talk.thread)
                    || last == Some(talk.thread)
                    || talk.born == folder && alive && whole;
                let verified = (here && own && !elsewhere).then_some(talk.thread);
                heard.own.extend(verified);
                verified
            }
        };
        thread.map(|thread: Thread| thread.to_string()).into()
    }

    fn turn_started(&self) -> Option<u64> {
        match self {
            Self::Talk {
                talk, turn_started, ..
            } if !talk.side => *turn_started,
            Self::Checked { turn_started, .. } => *turn_started,
            _ => None,
        }
    }
}

#[derive(Default)]
struct Shared {
    /// An earlier session of the same checkout has no say any more.
    sessions: HashMap<String, u64>,
    pending: BTreeMap<String, Observation>,
    marks: HashMap<String, Mark>,
}

struct Mark {
    trusted: bool,
    active: bool,
}

impl Shared {
    fn overlay(&mut self, data: &Path, known: &mut Known) -> bool {
        let mut changed = false;
        for (key, observation) in &mut self.pending {
            let value = observation.value(key, known);
            let turn_started = observation.turn_started();
            note_expected(data, key, known_as(&value), turn_started);
            if known.get(key) != Some(&value) {
                known.insert(key.clone(), value.clone());
                changed = true;
            }
            *observation = Observation::Checked {
                value,
                turn_started,
            };
        }
        changed
    }

    fn publish(&mut self, data: &Path, known: &Known, changed: bool) -> io::Result<()> {
        if changed || !self.pending.is_empty() {
            record_file::store(&data.join(FILE), known)?;
        }
        for key in std::mem::take(&mut self.pending).into_keys() {
            self.confirm(data, &key);
        }
        Ok(())
    }

    fn confirm(&mut self, data: &Path, key: &str) {
        if let Some(mark) = self.marks.get_mut(key) {
            mark.trusted = true;
            self.clear_finished(data, key);
        }
    }

    fn clear_finished(&mut self, data: &Path, key: &str) {
        if self
            .marks
            .get(key)
            .is_some_and(|mark| mark.trusted && !mark.active)
            && !self.pending.contains_key(key)
            && clear_mark(data, key).is_ok()
        {
            self.marks.remove(key);
        }
    }
}

#[derive(Clone, Default)]
pub struct Conversations(Arc<Mutex<Shared>>);

impl Conversations {
    pub fn offer(&self, data: &Path, key: &str, recovery: Option<Recovery<'_>>) -> Offer {
        match self.lookup(data, key, recovery) {
            Ok(None) => Offer::None,
            Ok(Some(saved)) if saved.interrupted => Offer::Interrupted {
                began: saved.thread.began(),
            },
            Ok(Some(_)) => Offer::Ready,
            Err(LookupError::Unsure) => Offer::Unsure,
            Err(LookupError::Unwritten) => Offer::Unwritten,
            Err(LookupError::Unfinished(began)) => Offer::Unfinished { began },
            Err(LookupError::Newer) => Offer::Newer,
        }
    }

    /// Follows a session that starts in a folder. `key` names the folder wherever it is moved, and
    /// `starting` is the millisecond since 1970 in which Codex is about to be launched.
    #[cfg(test)]
    pub fn follow(
        &self,
        data: &Path,
        key: String,
        folder: &Path,
        starting: Option<u64>,
    ) -> Follower {
        let mut shared = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        self.follow_locked(&mut shared, data, key, folder, starting, false)
    }

    fn follow_locked(
        &self,
        shared: &mut Shared,
        data: &Path,
        key: String,
        folder: &Path,
        starting: Option<u64>,
        owns_mark: bool,
    ) -> Follower {
        let session = shared.sessions.entry(key.clone()).or_default();
        *session += 1;
        Follower {
            shared: self.clone(),
            data: data.to_owned(),
            session: *session,
            folder: folder.to_str().map(number),
            starting,
            key,
            told: Arc::default(),
            owns_mark,
        }
    }

    pub fn follow_guarded(
        &self,
        data: &Path,
        key: String,
        folder: &Path,
        starting: Option<u64>,
    ) -> io::Result<Follower> {
        let mut shared = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let created = create_mark(data, &key)?;
        let trusted = created || shared.marks.get(&key).is_some_and(|mark| mark.trusted);
        shared.marks.insert(
            key.clone(),
            Mark {
                trusted,
                active: true,
            },
        );
        Ok(self.follow_locked(&mut shared, data, key, folder, starting, true))
    }

    pub fn lookup(
        &self,
        data: &Path,
        key: &str,
        recovery: Option<Recovery<'_>>,
    ) -> Result<Option<Saved>, LookupError> {
        let mut shared = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if shared.pending.contains_key(key) {
            let mut known = read_for_update(data).map_err(unwritten)?;
            let changed = shared.overlay(data, &mut known);
            shared.publish(data, &known, changed).map_err(unwritten)?;
        }
        // A file that is there and cannot be read may have known a conversation.
        let record = record_file::read::<Known>(&data.join(FILE));
        let newer = match &record {
            Ok(record) => record.newer(),
            Err(error) => record_file::is_newer(error),
        };
        let or_newer = |error| if newer { LookupError::Newer } else { error };
        if !shared.marks.get(key).is_some_and(|mark| mark.trusted) {
            let saved = record
                .as_ref()
                .ok()
                .and_then(|known| known_as(known.content.get(key)?));
            let unavailable = || or_newer(LookupError::Unfinished(saved.and_then(Thread::began)));
            if let Some(mark) = read_mark(data, key).map_err(|_| unavailable())? {
                drop(shared);
                return match saved {
                    Some(thread)
                        if !newer
                            && mark.thread == Some(thread)
                            && recovery.is_some_and(|recovery| {
                                recovery.can_offer(thread, mark.cutoff())
                            }) =>
                    {
                        Ok(Some(Saved {
                            thread,
                            interrupted: true,
                        }))
                    }
                    _ => Err(unavailable()),
                };
            }
        }
        let known = record.map_err(|_| or_newer(LookupError::Unsure))?.content;
        match known.get(key) {
            None => Ok(None),
            Some(thread) => known_as(thread)
                .map(|thread| {
                    Some(Saved {
                        thread,
                        interrupted: false,
                    })
                })
                .ok_or(or_newer(LookupError::Unsure)),
        }
    }

    /// For a folder that was removed. What its last session may still say has no say any more.
    pub fn forget(&self, data: &Path, key: &str) -> io::Result<()> {
        let mut shared = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        *shared.sessions.entry(key.to_owned()).or_default() += 1;
        shared.pending.remove(key);
        shared.marks.remove(key);
        clear_mark(data, key)?;
        let path = data.join(FILE);
        let mut known = record_file::read::<Known>(&path)?.content;
        match known.remove(key) {
            Some(_) => record_file::store(&path, &known),
            None => Ok(()),
        }
    }

    pub fn has_saved_record(data: &Path, key: &str) -> bool {
        // Preserve an unreadable or newer record. A readable null marks a conversation
        // that was never identified and contains no thread that could be resumed.
        record_file::read::<Known>(&data.join(FILE)).map_or(true, |record| {
            record.newer() || record.content.get(key).and_then(known_as).is_some()
        })
    }

    #[cfg(test)]
    pub fn of(&self, data: &Path, key: &str) -> Result<Option<Thread>, ()> {
        self.lookup(data, key, None)
            .map(|saved| saved.map(|saved| saved.thread))
            .map_err(drop)
    }
}

/// Writes down which conversation one session holds.
pub struct Follower {
    shared: Conversations,
    data: PathBuf,
    key: String,
    session: u64,
    folder: Option<u64>,
    starting: Option<u64>,
    told: Arc<Mutex<Heard>>,
    owns_mark: bool,
}

#[derive(Default)]
struct Heard {
    any: bool,
    /// Conversations already verified in this PTY, including one resumed at launch.
    own: HashSet<Thread>,
}

impl Clone for Follower {
    fn clone(&self) -> Self {
        Self {
            shared: self.shared.clone(),
            data: self.data.clone(),
            key: self.key.clone(),
            session: self.session,
            folder: self.folder,
            starting: self.starting,
            told: self.told.clone(),
            owns_mark: false,
        }
    }
}

impl Drop for Follower {
    fn drop(&mut self) {
        if !self.owns_mark {
            return;
        }
        let mut shared = self.shared.0.lock().unwrap_or_else(PoisonError::into_inner);
        if shared.sessions.get(&self.key) == Some(&self.session) {
            if let Some(mark) = shared.marks.get_mut(&self.key) {
                mark.active = false;
            }
            shared.clear_finished(&self.data, &self.key);
        }
    }
}

impl Follower {
    /// The id Mossband verified and passed to Codex at launch.
    pub fn resumed(&self, thread: Thread) {
        let mut told = self.told.lock().unwrap_or_else(PoisonError::into_inner);
        told.own.insert(thread);
    }

    #[cfg(test)]
    pub fn heard(&self, talk: Talk) {
        self.heard_at(talk, None);
    }

    pub fn heard_at(&self, talk: Talk, turn_started: Option<u64>) {
        self.write(|told| {
            told.any = true;
            Some(Observation::Talk {
                talk,
                folder: self.folder,
                starting: self.starting,
                turn_started,
                heard: self.told.clone(),
            })
        });
    }

    /// Codex works on a request. Without a hook nobody knows in which conversation.
    pub fn worked(&self) {
        self.write(|told| (!told.any).then_some(Observation::Unsure));
    }

    pub fn unsure(&self) {
        self.write(|_| Some(Observation::Unsure));
    }

    fn write(&self, observe: impl FnOnce(&mut Heard) -> Option<Observation>) {
        let mut shared = self.shared.0.lock().unwrap_or_else(PoisonError::into_inner);
        if shared.sessions.get(&self.key) != Some(&self.session) {
            return;
        }
        let observation = observe(&mut self.told.lock().unwrap_or_else(PoisonError::into_inner));
        let Some(observation) = observation else {
            return;
        };
        let mut known = match read_for_update(&self.data) {
            Ok(known) => known,
            Err(error) => {
                shared.pending.insert(self.key.clone(), observation);
                note_expected(&self.data, &self.key, None, None);
                eprintln!("Mossband cannot read the conversation list: {error}");
                return;
            }
        };
        let mut changed = shared.overlay(&self.data, &mut known);
        let value = observation.value(&self.key, &known);
        let turn_started = observation.turn_started();
        note_expected(&self.data, &self.key, known_as(&value), turn_started);
        if known.get(&self.key) != Some(&value) {
            known.insert(self.key.clone(), value.clone());
            shared.pending.insert(
                self.key.clone(),
                Observation::Checked {
                    value,
                    turn_started,
                },
            );
            changed = true;
        }
        match shared.publish(&self.data, &known, changed) {
            Ok(()) => shared.confirm(&self.data, &self.key),
            Err(error) => eprintln!("Mossband cannot remember a conversation: {error}"),
        }
    }
}

#[cfg(any(unix, test))]
fn mark_path(data: &Path, key: &str) -> PathBuf {
    data.join(IN_PROGRESS).join(key)
}

/// The marker stays in place from before launch through the final write.
#[cfg(unix)]
fn create_mark(data: &Path, key: &str) -> io::Result<bool> {
    let dir = data.join(IN_PROGRESS);
    fs::create_dir_all(&dir)?;
    if !fs::symlink_metadata(&dir)?.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid conversation marker directory",
        ));
    }
    let path = mark_path(data, key);
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)
    {
        Ok(file) => {
            file.sync_all()?;
            fs::File::open(&dir)?.sync_all()?;
            fs::File::open(data)?.sync_all()?;
            Ok(true)
        }
        Err(error)
            if error.kind() == io::ErrorKind::AlreadyExists
                && fs::symlink_metadata(path)?.is_file() =>
        {
            Ok(false)
        }
        Err(error) => Err(error),
    }
}

#[cfg(unix)]
fn clear_mark(data: &Path, key: &str) -> io::Result<()> {
    match fs::remove_file(mark_path(data, key)) {
        Ok(()) => fs::File::open(data.join(IN_PROGRESS))?.sync_all(),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

#[cfg(windows)]
fn mark_directory(data: &fs::File) -> io::Result<fs::File> {
    let dir = held_folder::open_folder(data, IN_PROGRESS)?;
    if !held_folder::is_private(&dir)? {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(dir)
}

#[cfg(windows)]
fn create_mark(data: &Path, key: &str) -> io::Result<bool> {
    fs::create_dir_all(data)?;
    let data = held_folder::open(data)?;
    match held_folder::create_folder(&data, IN_PROGRESS) {
        Ok(()) => (),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
        Err(error) => return Err(error),
    }
    let dir = mark_directory(&data)?;
    match held_folder::create_file(&dir, key) {
        Ok(file) => {
            file.sync_all()?;
            Ok(true)
        }
        Err(error)
            if error.kind() == io::ErrorKind::AlreadyExists
                && held_folder::kind(&dir, key)? == held_folder::Kind::File =>
        {
            Ok(false)
        }
        Err(error) => Err(error),
    }
}

#[cfg(windows)]
fn clear_mark(data: &Path, key: &str) -> io::Result<()> {
    let removed = held_folder::open(data)
        .and_then(|data| mark_directory(&data))
        .and_then(|dir| held_folder::remove_file(&dir, key));
    match removed {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

#[cfg(unix)]
fn open_mark(data: &Path, key: &str) -> io::Result<fs::File> {
    fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(mark_path(data, key))
}

#[cfg(windows)]
fn open_mark(data: &Path, key: &str) -> io::Result<fs::File> {
    held_folder::open_file(&mark_directory(&held_folder::open(data)?)?, key)
}

struct Expected {
    thread: Option<Thread>,
    modified: SystemTime,
    turn_started: Option<u64>,
}

impl Expected {
    fn cutoff(&self) -> SystemTime {
        self.turn_started
            .and_then(|ms| SystemTime::UNIX_EPOCH.checked_add(Duration::from_millis(ms)))
            .unwrap_or(self.modified)
    }
}

fn read_mark(data: &Path, key: &str) -> io::Result<Option<Expected>> {
    let file = match open_mark(data, key) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let modified = file.metadata()?.modified()?;
    let mut contents = Vec::new();
    file.take(64).read_to_end(&mut contents)?;
    let text = std::str::from_utf8(&contents).unwrap_or_default();
    let (id, turn_started) = match text.split_once('\n') {
        Some((time, id)) => match time.parse::<u64>().ok().filter(|&ms| ms < (1 << 48)) {
            Some(time) => (id, Some(time)),
            None => ("", None),
        },
        None => (text, None),
    };
    Ok(Some(Expected {
        thread: Thread::parse(id),
        modified,
        turn_started,
    }))
}

#[cfg(unix)]
fn truncate_mark(data: &Path, key: &str) -> io::Result<fs::File> {
    fs::OpenOptions::new()
        .write(true)
        .truncate(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(mark_path(data, key))
}

#[cfg(windows)]
fn truncate_mark(data: &Path, key: &str) -> io::Result<fs::File> {
    let dir = mark_directory(&held_folder::open(data)?)?;
    let file = held_folder::open_file_to_change(&dir, key)?;
    if held_folder::links(&file)? != 1 {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    file.set_len(0)?;
    Ok(file)
}

/// Publish the intended id before writing the list. A mismatch is evidence of an incomplete save.
fn note_expected(data: &Path, key: &str, thread: Option<Thread>, turn_started: Option<u64>) {
    let current = read_mark(data, key);
    if matches!(&current, Ok(None))
        || matches!(current, Ok(Some(mark)) if mark.thread == thread
            && (turn_started.is_none() || mark.turn_started == turn_started))
    {
        return;
    }
    let write = || -> io::Result<()> {
        let mut file = truncate_mark(data, key)?;
        if let Some(thread) = thread {
            // A partial new marker cannot look like a complete, older UUID-only marker.
            let marker = match turn_started {
                Some(started) => format!("{started}\n{thread}"),
                None => thread.to_string(),
            };
            file.write_all(marker.as_bytes())?;
        }
        file.sync_all()
    };
    if let Err(error) = write() {
        eprintln!("Mossband cannot note which conversation it saves: {error}");
    }
}

fn known_as(thread: &serde_json::Value) -> Option<Thread> {
    Thread::parse(thread.as_str()?)
}

fn read_for_update(data: &Path) -> io::Result<Known> {
    record_file::read_for_update(&data.join(FILE))
}

/// Why the latest conversation is not on disk.
fn unwritten(error: io::Error) -> LookupError {
    if record_file::is_newer(&error) {
        LookupError::Newer
    } else {
        LookupError::Unwritten
    }
}

/// Whether the writer lock is held. Codex still takes its own lock at the point of resuming.
pub fn in_use(codex_home: &Path, thread: Thread) -> bool {
    held(&codex_home.join(format!("thread-writer-locks/{thread}.lock")))
}

#[cfg(target_os = "macos")]
fn held(path: &Path) -> bool {
    use std::os::fd::AsRawFd;

    let Ok(file) = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(path)
    else {
        return false;
    };
    if !file.metadata().is_ok_and(|metadata| metadata.is_file()) {
        return false;
    }
    // Darwin reports a conflicting flock through F_GETLK. Querying a read lock over the whole
    // file detects the exclusive writer without briefly acquiring a lock of our own.
    let mut lock = libc::flock {
        l_start: 0,
        l_len: 0,
        l_pid: 0,
        l_type: libc::F_RDLCK,
        l_whence: libc::SEEK_SET as _,
    };
    // SAFETY: file owns the descriptor and lock is writable for the duration of F_GETLK.
    let result = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETLK, &mut lock) };
    result == 0 && lock.l_type == libc::F_WRLCK
}

#[cfg(target_os = "linux")]
fn held(path: &Path) -> bool {
    use rustix::fs::{flock, FlockOperation};

    let file = match fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
    {
        Ok(file) => file,
        Err(error) => return error.kind() != io::ErrorKind::NotFound,
    };
    if !file.metadata().is_ok_and(|metadata| metadata.is_file()) {
        return true;
    }
    // Linux fcntl locks do not interact with flock. Take a nonblocking shared lock and
    // explicitly release it so a descriptor inherited across fork cannot keep it held.
    flock(&file, FlockOperation::NonBlockingLockShared)
        .and_then(|()| flock(&file, FlockOperation::Unlock))
        .is_err()
}

#[cfg(windows)]
fn held(path: &Path) -> bool {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::{
        Foundation::{GENERIC_WRITE, INVALID_HANDLE_VALUE},
        Storage::FileSystem::{ReOpenFile, FILE_SHARE_DELETE, FILE_SHARE_READ},
    };

    let Some((parent, name)) = path.parent().zip(path.file_name()) else {
        return true;
    };
    let file = held_folder::open(parent).and_then(|parent| held_folder::open_file(&parent, name));
    let file = match file {
        Ok(file) => file,
        Err(error) => return error.kind() != io::ErrorKind::NotFound,
    };
    // SAFETY: ReOpenFile uses the checked handle and returns a new handle on success.
    let exclusive = unsafe {
        ReOpenFile(
            file.as_raw_handle(),
            GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_DELETE,
            0,
        )
    };
    if exclusive == INVALID_HANDLE_VALUE {
        return true;
    }
    // SAFETY: the new handle is valid and owned here alone.
    drop(unsafe { OwnedHandle::from_raw_handle(exclusive) });
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::record_file::published;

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

    #[cfg(unix)]
    #[test]
    fn a_restart_does_not_offer_a_conversation_superseded_by_an_unsaved_hook() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        let data = directory.path();
        let all = Conversations::default();
        let follower = all
            .follow_guarded(data, "a".into(), Path::new("/a"), STARTING)
            .unwrap();
        follower.heard(talk(ONE, "/a", Some("/a")));
        drop(follower);
        assert_eq!(
            Conversations::default().of(data, "a"),
            Ok(Thread::parse(ONE))
        );

        let next = all
            .follow_guarded(data, "a".into(), Path::new("/a"), STARTING)
            .unwrap();
        fs::set_permissions(data, fs::Permissions::from_mode(0o500)).unwrap();
        next.heard(talk(TWO, "/a", Some("/a")));
        drop(next);
        fs::set_permissions(data, fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(Conversations::default().of(data, "a"), Err(()));
        assert_eq!(all.of(data, "a"), Ok(Thread::parse(TWO)));
        assert_eq!(
            Conversations::default().of(data, "a"),
            Ok(Thread::parse(TWO))
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_killed_app_does_not_trust_an_old_marker_when_neither_write_could_succeed() {
        use std::os::unix::fs::PermissionsExt;

        for next_folder in ["/a", "/new-checkout"] {
            let directory = tempfile::tempdir().unwrap();
            let data = directory.path();
            let home = data.join("codex");
            rollout(&home, ONE, "/a");
            let started = (SystemTime::now() - Duration::from_secs(10))
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_millis()
                .try_into()
                .unwrap();
            let all = Conversations::default();
            let follower = all
                .follow_guarded(data, "a".into(), Path::new("/a"), STARTING)
                .unwrap();
            follower.heard_at(talk(ONE, "/a", Some("/a")), Some(started));
            let mark = mark_path(data, "a");
            let confirmed_mark = fs::read_to_string(&mark).unwrap();
            assert_eq!(confirmed_mark, format!("{started}\n{ONE}"));
            assert!(matches!(
                Conversations::default().offer(data, "a", proof(&home)),
                Offer::Interrupted { .. }
            ));
            fs::set_permissions(&mark, fs::Permissions::from_mode(0o400)).unwrap();
            fs::set_permissions(data, fs::Permissions::from_mode(0o500)).unwrap();
            let parent = (next_folder != "/a").then_some(ONE);
            let newer = rollout_from(&home, TWO, next_folder, parent);
            let marker_written = fs::metadata(&mark).unwrap().modified().unwrap();
            fs::File::open(newer)
                .unwrap()
                .set_modified(marker_written - Duration::from_secs(1))
                .unwrap();
            let mut next = talk(TWO, next_folder, Some(next_folder));
            next.parent = parent.and_then(Thread::parse);
            follower.heard(next);
            assert_eq!(all.offer(data, "a", None), Offer::Unwritten);

            let restarted = killed(follower);
            fs::set_permissions(data, fs::Permissions::from_mode(0o700)).unwrap();
            assert_eq!(
                read_for_update(data).unwrap().get("a").and_then(known_as),
                Thread::parse(ONE)
            );
            assert_eq!(fs::read_to_string(&mark).unwrap(), confirmed_mark);
            assert_eq!(restarted.offer(data, "a", proof(&home)), unfinished(ONE));
            assert!(matches!(
                restarted.lookup(data, "a", proof(&home)),
                Err(LookupError::Unfinished(Some(5)))
            ));
        }
    }

    /// The app is killed while this session runs, so nothing is tidied up.
    fn killed(follower: Follower) -> Conversations {
        std::mem::forget(follower);
        Conversations::default()
    }

    fn unfinished(id: &str) -> Offer {
        Offer::Unfinished {
            began: Thread::parse(id).and_then(Thread::began),
        }
    }

    fn offered(all: &Conversations, data: &Path) -> (Offer, Option<Thread>) {
        (all.offer(data, "a", None), all.of(data, "a").ok().flatten())
    }

    fn rollout(home: &Path, id: &str, cwd: &str) -> PathBuf {
        rollout_from(home, id, cwd, None)
    }

    fn rollout_from(home: &Path, id: &str, cwd: &str, parent: Option<&str>) -> PathBuf {
        let dir = home.join("sessions/2026/12/27");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(format!("rollout-2026-12-27T12-00-00-{id}.jsonl"));
        let first = serde_json::json!({
            "type": "session_meta",
            "payload": {"id": id.split('_').next().unwrap(), "cwd": cwd, "forked_from_id": parent},
        });
        fs::write(&path, format!("{first}\nthis is beyond the metadata\n")).unwrap();
        path
    }

    fn proof(home: &Path) -> Option<Recovery<'_>> {
        Some(Recovery {
            home,
            folder: Path::new("/a"),
        })
    }

    fn recorded_crash(data: &Path, home: &Path) -> Conversations {
        rollout(home, ONE, "/a");
        let follower = Conversations::default()
            .follow_guarded(data, "a".into(), Path::new("/a"), STARTING)
            .unwrap();
        let before_rollouts = (SystemTime::now() - Duration::from_secs(10))
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_millis()
            .try_into()
            .unwrap();
        follower.heard_at(talk(ONE, "/a", Some("/a")), Some(before_rollouts));
        killed(follower)
    }

    #[test]
    fn an_unregistered_project_does_not_hide_a_crash_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let home = data.join("codex");
        let restarted = recorded_crash(data, &home);
        rollout(&home, TWO, "/another-project");
        assert_eq!(
            restarted.offer(data, "a", proof(&home)),
            Offer::Interrupted { began: Some(5) }
        );
        let Ok(Some(saved)) = restarted.lookup(data, "a", proof(&home)) else {
            panic!("the saved conversation could not be opened");
        };
        assert_eq!(Some(saved.thread), Thread::parse(ONE));
    }

    #[cfg(unix)]
    #[test]
    fn an_unreadable_recent_rollout_does_not_hide_a_crash_recovery() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let home = data.join("codex");
        let restarted = recorded_crash(data, &home);
        let unreadable = rollout(&home, TWO, "/another-project");
        // If a privileged test runner can still open this file, its header remains unreadable.
        fs::write(&unreadable, "incomplete metadata\n").unwrap();
        fs::set_permissions(&unreadable, fs::Permissions::from_mode(0o000)).unwrap();
        let offer = restarted.offer(data, "a", proof(&home));
        fs::set_permissions(unreadable, fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(offer, Offer::Interrupted { began: Some(5) });
    }

    #[test]
    fn a_compressed_recent_rollout_does_not_hide_a_crash_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let home = data.join("codex");
        let restarted = recorded_crash(data, &home);
        let path = rollout(&home, TWO, "/another-project");
        fs::rename(&path, path.with_extension("jsonl.zst")).unwrap();
        assert_eq!(
            restarted.offer(data, "a", proof(&home)),
            Offer::Interrupted { began: Some(5) }
        );
    }

    #[test]
    fn a_large_shared_history_keeps_checking_for_related_rollouts() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let home = data.join("codex");
        let restarted = recorded_crash(data, &home);
        let saved = rollout(&home, ONE, "/a");
        let archived = home.join("archived_sessions");
        fs::create_dir(&archived).unwrap();
        let archived_saved = archived.join(saved.file_name().unwrap());
        fs::rename(&saved, &archived_saved).unwrap();
        for index in 0..20_000 {
            let path = saved.with_file_name(format!(
                "rollout-2026-12-27T12-00-00-00000000-0006-7000-8000-{index:012x}.jsonl"
            ));
            fs::File::create(path).unwrap();
        }
        assert_eq!(
            restarted.offer(data, "a", proof(&home)),
            Offer::Interrupted { began: Some(5) }
        );
        let newer = rollout(&home, TWO, "/a/subfolder");
        let archived_newer = archived.join(newer.file_name().unwrap());
        fs::rename(newer, &archived_newer).unwrap();
        assert_eq!(restarted.offer(data, "a", proof(&home)), unfinished(ONE));

        fs::remove_file(archived_newer).unwrap();
        fs::remove_file(archived_saved).unwrap();
        assert_eq!(restarted.offer(data, "a", proof(&home)), unfinished(ONE));
    }

    #[test]
    fn crash_recovery_uses_the_worktree_path_or_the_saved_fork_parent() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let home = data.join("codex");
        let restarted = recorded_crash(data, &home);
        rollout(&home, TWO, "/alongside/subfolder");
        assert_eq!(
            restarted.offer(data, "a", proof(&home)),
            Offer::Interrupted { began: Some(5) }
        );
        rollout(&home, TWO, "/a/subfolder");
        assert_eq!(restarted.offer(data, "a", proof(&home)), unfinished(ONE));

        rollout_from(&home, TWO, "/codex-created-worktree", Some(ONE));
        assert_eq!(restarted.offer(data, "a", proof(&home)), unfinished(ONE));
    }

    #[test]
    fn a_matching_record_is_available_after_a_crash() {
        use std::time::Duration;

        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let home = data.join("codex");
        rollout(&home, ONE, "/a");
        let unrelated = rollout(&home, TWO, "/another-worktree");
        let all = Conversations::default();
        let follower = all
            .follow_guarded(data, "a".into(), Path::new("/a"), STARTING)
            .unwrap();
        let started = (SystemTime::now() - Duration::from_secs(1))
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_millis()
            .try_into()
            .unwrap();
        follower.heard_at(talk(ONE, "/a", Some("/a")), Some(started));
        all.follow(
            data,
            "other".into(),
            Path::new("/another-worktree"),
            STARTING,
        )
        .heard(talk(TWO, "/another-worktree", Some("/another-worktree")));
        fs::File::open(unrelated)
            .unwrap()
            .set_modified(SystemTime::now() + Duration::from_secs(1))
            .unwrap();
        let restarted = killed(follower);
        assert_eq!(
            fs::read_to_string(mark_path(data, "a")).unwrap(),
            format!("{started}\n{ONE}")
        );
        for legacy in [false, true] {
            if legacy {
                let list = format!(r#"{{"a": "{ONE}", "other": "{TWO}"}}"#);
                fs::write(data.join(FILE), list).unwrap();
                fs::write(mark_path(data, "a"), ONE).unwrap();
            }
            assert_eq!(
                restarted.offer(data, "a", proof(&home)),
                Offer::Interrupted { began: Some(5) }
            );
            let saved = restarted
                .lookup(data, "a", proof(&home))
                .ok()
                .flatten()
                .unwrap();
            assert_eq!(Some(saved.thread), Thread::parse(ONE));
            assert!(saved.interrupted);
        }
        assert_eq!(restarted.offer(data, "a", None), unfinished(ONE));
        fs::write(mark_path(data, "a"), format!("{started}\n")).unwrap();
        assert_eq!(restarted.offer(data, "a", proof(&home)), unfinished(ONE));
    }

    #[cfg(unix)]
    #[test]
    fn neither_direction_of_a_one_sided_write_can_offer_a_conversation() {
        use std::{os::unix::fs::PermissionsExt, time::Duration};

        for list_fails in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let data = dir.path();
            let home = data.join("codex");
            let previous = rollout(&home, ONE, "/a");
            let all = Conversations::default();
            let follower = all
                .follow_guarded(data, "a".into(), Path::new("/a"), STARTING)
                .unwrap();
            follower.heard(talk(ONE, "/a", Some("/a")));
            let mark = mark_path(data, "a");
            fs::File::open(previous)
                .unwrap()
                .set_modified(SystemTime::now() - Duration::from_secs(10))
                .unwrap();
            let (blocked, mode) = if list_fails {
                (data, 0o500)
            } else {
                (mark.as_path(), 0o400)
            };
            fs::set_permissions(blocked, fs::Permissions::from_mode(mode)).unwrap();
            follower.heard(talk(TWO, "/a", Some("/a")));
            let restarted = killed(follower);
            fs::set_permissions(blocked, fs::Permissions::from_mode(mode | 0o200)).unwrap();
            let (listed, marked) = if list_fails { (ONE, TWO) } else { (TWO, ONE) };
            assert_eq!(fs::read_to_string(mark).unwrap(), marked);
            assert_eq!(
                read_for_update(data).unwrap().get("a").and_then(known_as),
                Thread::parse(listed)
            );
            if !list_fails {
                rollout(&home, TWO, "/a");
            }
            assert_eq!(restarted.offer(data, "a", proof(&home)), unfinished(listed));
        }
    }

    #[test]
    fn a_resumed_older_transcript_can_disprove_the_saved_offer() {
        use std::time::Duration;

        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let home = data.join("codex");
        rollout(&home, TWO, "/a");
        let reopened = rollout(&home, &format!("{ONE}_{TWO}"), "/a");
        let follower = Conversations::default()
            .follow_guarded(data, "a".into(), Path::new("/a"), STARTING)
            .unwrap();
        follower.heard(talk(TWO, "/a", Some("/a")));
        let reopened = fs::File::open(reopened).unwrap();
        reopened
            .set_modified(SystemTime::now() - Duration::from_secs(10))
            .unwrap();
        let restarted = killed(follower);
        assert_eq!(
            restarted.offer(data, "a", proof(&home)),
            Offer::Interrupted { began: Some(6) }
        );
        reopened
            .set_modified(SystemTime::now() + Duration::from_secs(1))
            .unwrap();
        assert_eq!(restarted.offer(data, "a", proof(&home)), unfinished(TWO));
    }

    #[test]
    fn a_crash_keeps_the_marker_until_a_later_session_safely_finishes() {
        let directory = tempfile::tempdir().unwrap();
        let data = directory.path();
        let all = Conversations::default();
        let start = |all: &Conversations| {
            all.follow_guarded(data, "a".into(), Path::new("/a"), STARTING)
                .unwrap()
        };
        let clean = start(&all);
        clean.heard(talk(ONE, "/a", Some("/a")));
        drop(clean);
        assert_eq!(all.offer(data, "a", None), Offer::Ready);

        // Nothing was heard, but after a crash neither the old id nor a successful write proves
        // which conversation was last.
        let restarted = killed(start(&all));
        assert_eq!(restarted.offer(data, "a", None), unfinished(ONE));
        drop(start(&restarted));
        assert_eq!(restarted.offer(data, "a", None), unfinished(ONE));
        let next = start(&restarted);
        next.heard(talk(TWO, "/a", Some("/a")));
        let restarted = killed(next);
        assert_eq!(restarted.offer(data, "a", None), unfinished(TWO));

        let next = start(&restarted);
        next.heard(talk(TWO, "/a", Some("/a")));
        drop(next);
        assert_eq!(restarted.of(data, "a"), Ok(Thread::parse(TWO)));
        assert_eq!(
            Conversations::default().of(data, "a"),
            Ok(Thread::parse(TWO))
        );
        assert!(!mark_path(data, "a").exists());
    }

    #[test]
    fn what_is_forgotten_does_not_come_back_from_its_last_session() {
        let directory = tempfile::tempdir().unwrap();
        let data = directory.path();
        let all = Conversations::default();
        let [forgotten, kept] = [("a", ONE), ("b", TWO)].map(|(key, id)| {
            let folder = PathBuf::from("/").join(key);
            let follower = all
                .follow_guarded(data, key.into(), &folder, STARTING)
                .unwrap();
            let folder = folder.to_str().unwrap();
            follower.heard(talk(id, folder, Some(folder)));
            follower
        });
        all.forget(data, "a").unwrap();
        // A hook that was under way, and the end of the session.
        let third = "00000000-0007-7000-8000-000000000003";
        forgotten.heard(talk(third, "/a", Some("/a")));
        drop(forgotten);
        let restarted = Conversations::default();
        assert_eq!(all.of(data, "a"), Ok(None));
        assert_eq!(restarted.of(data, "a"), Ok(None));
        assert_eq!(all.of(data, "b"), Ok(Thread::parse(TWO)));
        assert_eq!(restarted.offer(data, "b", None), unfinished(TWO));
        assert!(!mark_path(data, "a").exists() && mark_path(data, "b").exists());
        drop(kept);
        assert_eq!(restarted.of(data, "b"), Ok(Thread::parse(TWO)));
        // Forgetting what nobody remembers is no failure.
        all.forget(data, "a").unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_killed_app_does_not_offer_what_an_unsaved_hook_or_another_folder_has_replaced() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        let data = directory.path();
        let mode = |mode| fs::set_permissions(data, fs::Permissions::from_mode(mode)).unwrap();
        let start = |all: &Conversations| {
            all.follow_guarded(data, "a".into(), Path::new("/a"), STARTING)
                .unwrap()
        };
        let saved = |all: &Conversations| {
            let follower = start(all);
            follower.heard(talk(ONE, "/a", Some("/a")));
            follower
        };
        let old_record = (unfinished(ONE), None);

        // A later one was heard and could not be written.
        let follower = saved(&Conversations::default());
        mode(0o500);
        follower.heard(talk(TWO, "/a", Some("/a")));
        let all = killed(follower);
        mode(0o700);
        assert_eq!(offered(&all, data), old_record);
        // A session that says nothing makes the older one no more certain, killed or not.
        let all = killed(start(&all));
        assert_eq!(offered(&all, data), old_record);
        drop(start(&all));
        assert_eq!(offered(&all, data), old_record);

        // The list could not even be read when the later one was heard.
        let follower = saved(&all);
        assert_eq!(offered(&Conversations::default(), data), old_record);
        let list = data.join(FILE);
        fs::set_permissions(&list, fs::Permissions::from_mode(0o000)).unwrap();
        follower.heard(talk(TWO, "/a", Some("/a")));
        let all = killed(follower);
        fs::set_permissions(&list, fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(offered(&all, data), old_record);

        // Another folder's conversation was opened by hand.
        let follower = saved(&all);
        follower.heard(talk(TWO, "/a", Some("/b")));
        let all = killed(follower);
        assert_eq!(offered(&all, data), (unfinished(""), None));

        // The version before this one left an empty mark, which does not say what was saved.
        drop(saved(&all));
        fs::write(mark_path(data, "a"), "").unwrap();
        assert_eq!(offered(&Conversations::default(), data), old_record);
    }

    #[test]
    fn a_killed_app_changes_nothing_about_the_list_of_a_newer_version() {
        let directory = tempfile::tempdir().unwrap();
        let data = directory.path();
        fs::write(data.join(FILE), format!(r#"{{"format": 2, "a": "{ONE}"}}"#)).unwrap();
        let follower = Conversations::default()
            .follow_guarded(data, "a".into(), Path::new("/a"), STARTING)
            .unwrap();
        follower.heard(talk(ONE, "/a", Some("/a")));
        assert_eq!(offered(&killed(follower), data), (Offer::Newer, None));
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_write_hides_the_old_offer_and_retries_the_latest_hook() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        let data = directory.path();
        let conversations = Conversations::default();
        let follower = conversations.follow(data, "a".into(), Path::new("/a"), STARTING);
        follower.heard(talk(ONE, "/a", Some("/a")));
        fs::set_permissions(data, fs::Permissions::from_mode(0o500)).unwrap();
        follower.heard(talk(TWO, "/a", Some("/a")));
        let offered_during_failure = conversations.of(data, "a");
        let disk_during_failure = read_for_update(data).unwrap();
        fs::set_permissions(data, fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(offered_during_failure, Err(()));
        assert_eq!(
            disk_during_failure.get("a").and_then(known_as),
            Thread::parse(ONE)
        );
        assert_eq!(conversations.of(data, "a"), Ok(Thread::parse(TWO)));
        assert_eq!(
            read_for_update(data).unwrap().get("a").and_then(known_as),
            Thread::parse(TWO)
        );
    }

    #[cfg(unix)]
    #[test]
    fn an_older_conversation_verified_in_this_session_can_be_selected_again() {
        use std::os::unix::fs::PermissionsExt;

        for resumed_at_launch in [false, true] {
            let directory = tempfile::tempdir().unwrap();
            let data = directory.path();
            let all = Conversations::default();
            let root = Path::new("/a");
            let initial = all.follow(data, "a".into(), root, STARTING);
            initial.heard(talk(ONE, "/a", Some("/a")));
            let latest = all.follow_guarded(data, "a".into(), root, Some(5)).unwrap();
            let list = data.join(FILE);
            if resumed_at_launch {
                latest.resumed(all.of(data, "a").unwrap().unwrap());
            } else {
                // A was heard before B, but its ownership could only be verified when B arrived.
                fs::set_permissions(&list, fs::Permissions::from_mode(0o000)).unwrap();
                latest.heard(talk(ONE, "/a", Some("/a")));
                assert_eq!(all.offer(data, "a", None), Offer::Unwritten);
                fs::set_permissions(&list, fs::Permissions::from_mode(0o600)).unwrap();
            }
            latest.heard(talk(TWO, "/a", Some("/a")));
            assert_eq!(all.of(data, "a"), Ok(Thread::parse(TWO)));
            latest.heard(talk(ONE, "/a", Some("/a")));
            drop(latest);
            assert_eq!(
                Conversations::default().of(data, "a"),
                Ok(Thread::parse(ONE))
            );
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
    fn going_to_the_public_version_and_back_loses_no_conversation() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let path = data.join(FILE);
        let of = |key: &str| Conversations::default().of(data, key);
        published::store(&path, &published::Known::from([("b".into(), ONE.into())])).unwrap();
        let unmarked = fs::read(&path).unwrap();
        assert_eq!(of("b"), Ok(Thread::parse(ONE)));

        let all = Conversations::default();
        let a = all.follow(data, "a".into(), Path::new("/a"), STARTING);
        a.heard(talk(TWO, "/a", Some("/a")));
        assert_eq!(
            published::backups(data, "conversations"),
            [("conversations-backup-1.json".to_owned(), unmarked)]
        );

        // The public version looks up worktrees by their key, and writes everything back.
        let mut old: published::Known = published::read(&path).unwrap();
        assert_eq!(old["format"], 1);
        assert_eq!((&old["a"], &old["b"]), (&TWO.into(), &ONE.into()));
        old.insert("c".into(), ONE.into());
        published::store(&path, &old).unwrap();
        for (key, id) in [("a", TWO), ("b", ONE), ("c", ONE)] {
            assert_eq!(of(key), Ok(Thread::parse(id)), "{key}");
        }
        assert_eq!(of("d"), Ok(None));
    }

    #[test]
    fn a_newer_conversation_list_is_used_but_never_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        let path = data.join(FILE);
        let offer =
            |all: &Conversations, key| serde_json::to_value(all.offer(data, key, None)).unwrap();
        let other = "00000000-0007-7000-8000-000000000003";
        let newer = format!(r#"{{"format": 2, "a": "{ONE}", "b": "{other}", "c": {{"id": 5}}}}"#);
        fs::write(&path, &newer).unwrap();
        let all = Conversations::default();
        let a = all
            .follow_guarded(data, "a".into(), Path::new("/a"), STARTING)
            .unwrap();
        // The same conversation goes on, so there is nothing to write.
        a.heard(talk(ONE, "/a", Some("/a")));
        assert_eq!(offer(&all, "a"), "ready");
        assert_eq!(offer(&all, "c"), "newer");
        // Another one is not remembered, and the one before it is no longer offered.
        a.heard(talk(TWO, "/a", Some("/a")));
        drop(a);
        for all in [&all, &Conversations::default()] {
            assert_eq!(offer(all, "a"), "newer");
            assert_eq!(offer(all, "b"), "ready");
        }
        assert_eq!(fs::read_to_string(&path).unwrap(), newer);

        // Also in a shape this version cannot read.
        let newer = r#"[{"format": 2}]"#;
        fs::write(&path, newer).unwrap();
        let b = all.follow(data, "b".into(), Path::new("/b"), STARTING);
        b.heard(talk(TWO, "/b", Some("/b")));
        assert_eq!(offer(&all, "b"), "newer");
        assert_eq!(fs::read_to_string(&path).unwrap(), newer);
        for kept in ["conversations-damaged-", "conversations-backup-"] {
            assert!(published::names(data, kept).is_empty());
        }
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
        let not_a_folder = data.path().join("not-a-folder");
        fs::write(&not_a_folder, "").unwrap();
        let lost = all.follow(&not_a_folder, "a".into(), Path::new("/a"), STARTING);
        lost.heard(talk(ONE, "/a", Some("/a")));
        lost.worked();
    }

    #[cfg(unix)]
    #[test]
    fn a_conversation_is_in_use_only_while_its_writer_holds_the_lock() {
        use rustix::fs::{flock, FlockOperation};

        let home = tempfile::tempdir().unwrap();
        let thread = Thread::parse(ONE).unwrap();
        assert!(!in_use(home.path(), thread));
        let locks = home.path().join("thread-writer-locks");
        fs::create_dir(&locks).unwrap();
        let writer = fs::File::create(locks.join(format!("{ONE}.lock"))).unwrap();
        assert!(!in_use(home.path(), thread), "an open file is not a lock");
        flock(&writer, FlockOperation::NonBlockingLockExclusive).unwrap();
        assert!(in_use(home.path(), thread), "the writer holds the lock");
        assert!(!in_use(home.path(), Thread::parse(TWO).unwrap()));
        flock(&writer, FlockOperation::Unlock).unwrap();
        assert!(!in_use(home.path(), thread), "the open file was unlocked");
    }
}
