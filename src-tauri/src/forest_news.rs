use crate::held_folder;
use crate::{record_file, workspace::Worktree};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::mpsc::{self, RecvTimeoutError, Sender},
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tempfile::NamedTempFile;

const LIMIT: usize = 100;
const RETENTION_MS: u64 = 7 * 24 * 60 * 60 * 1_000;
const FORMAT: u32 = 1;
const MAX_SEQUENCE: u64 = (1 << 53) - 2;
const LABEL_LIMIT: usize = 160;

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    Finished,
    Permission,
    Question,
    Interrupted,
    Ended,
    Error,
    Committed,
    Pushed,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Place {
    Chop,
    Haul,
    Water,
    Gather,
    Cook,
    Fish,
    Mushroom,
    Basket,
    Beekeeping,
    Pottery,
}

#[derive(Clone, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Resident {
    id: String,
    checkout: String,
    name: String,
    project: String,
}

impl Resident {
    fn from_tree(tree: &Worktree) -> Option<Self> {
        let room = tree.room();
        Some(Self {
            id: room.id,
            checkout: room.checkout_key?,
            name: room.name.chars().take(LABEL_LIMIT).collect(),
            project: room.project.chars().take(LABEL_LIMIT).collect(),
        })
    }

    fn valid(&self) -> bool {
        [&self.id, &self.checkout, &self.name, &self.project]
            .iter()
            .all(|text| {
                !text.is_empty() && text.chars().take(LABEL_LIMIT + 1).count() <= LABEL_LIMIT
            })
    }
}

#[derive(Clone, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Entry {
    number: u64,
    at: u64,
    resident: Resident,
    place: Option<Place>,
    kind: Kind,
    // An opaque object ID of a commit, used only to recognize a receipt already written.
    commit: Option<String>,
}

#[derive(Clone, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
struct Record {
    format: u32,
    sequence: u64,
    seen: u64,
    entries: Vec<Entry>,
}

impl Default for Record {
    fn default() -> Self {
        Self {
            format: FORMAT,
            sequence: 0,
            seen: 0,
            entries: Vec::new(),
        }
    }
}

impl Record {
    fn valid(&self) -> bool {
        let mut numbers = HashSet::new();
        self.format == FORMAT
            && self.seen <= self.sequence
            && self.sequence <= MAX_SEQUENCE
            && self.entries.iter().all(|entry| {
                entry.number > 0
                    && entry.number <= self.sequence
                    && numbers.insert(entry.number)
                    && entry.at <= 8_640_000_000_000_000
                    && entry.resident.valid()
                    && entry
                        .commit
                        .as_deref()
                        .map_or(!matches!(entry.kind, Kind::Committed), |commit| {
                            matches!(entry.kind, Kind::Committed) && valid_commit(commit)
                        })
            })
    }

    fn trim(&mut self, at: u64) -> bool {
        let count = self.entries.len();
        self.entries
            .retain(|entry| entry.at > at.saturating_sub(RETENTION_MS));
        self.entries
            .sort_by_key(|entry| std::cmp::Reverse((entry.at, entry.number)));
        self.entries.truncate(LIMIT);
        count != self.entries.len()
    }
}

fn valid_commit(id: &str) -> bool {
    matches!(id.len(), 40 | 64) && id.bytes().all(|byte| byte.is_ascii_hexdigit())
}

// Older readers reject the entire news board on an unknown place. Leave the optional
// place empty there and keep only its label, sequence number and time in a companion list.
// A missing or unreadable list must never prevent reading or clearing the news itself.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct PlaceNote {
    number: u64,
    at: u64,
    place: Place,
}

fn place_notes(path: &Path) -> PathBuf {
    path.with_file_name("forest-news-places.json")
}

fn restore_places(path: &Path, record: &mut Record) {
    let Ok(notes) = record_file::read::<Vec<PlaceNote>>(&place_notes(path)) else {
        return;
    };
    if notes.newer() || notes.content.len() > LIMIT {
        return;
    }
    for note in notes.content {
        if matches!(note.place, Place::Beekeeping | Place::Pottery) {
            if let Some(entry) = record.entries.iter_mut().find(|entry| {
                entry.number == note.number && entry.at == note.at && entry.place.is_none()
            }) {
                entry.place = Some(note.place);
            }
        }
    }
}

fn load(path: &Path) -> io::Result<Record> {
    let saved = record_file::read::<Record>(path)?;
    if saved.newer() || !saved.content.valid() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(saved.content)
}

fn save(path: &Path, record: &Record, saved: &mut Record) -> io::Result<()> {
    let parent = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    fs::create_dir_all(parent)?;
    let mut board = record.clone();
    let mut notes = Vec::new();
    for entry in &mut board.entries {
        if let Some(place @ (Place::Beekeeping | Place::Pottery)) = entry.place {
            notes.push(PlaceNote {
                number: entry.number,
                at: entry.at,
                place,
            });
            entry.place = None;
        }
    }
    let file = staged_json(parent, &board)?;
    let directory = lock_folder(parent)?;
    // A replacement may be valid but contain another writer’s clear or newer observations.
    if load(path)? != *saved {
        return Err(io::ErrorKind::InvalidData.into());
    }
    publish(&directory, file, path)?;
    *saved = board;
    held_folder::sync(&directory)?;

    let labels = place_notes(path);
    if let Ok(old) = record_file::read::<Vec<PlaceNote>>(&labels) {
        if !old.newer() && (!notes.is_empty() || !old.content.is_empty()) {
            // The board remains usable if writing the optional labels fails.
            let _ = staged_json(parent, &notes)
                .and_then(|file| publish(&directory, file, &labels))
                .and_then(|_| held_folder::sync(&directory));
        }
    }
    Ok(())
}

#[cfg(unix)]
fn lock_folder(folder: &Path) -> io::Result<File> {
    let folder = File::open(folder)?;
    folder.lock()?;
    Ok(folder)
}

#[cfg(windows)]
fn lock_folder(folder: &Path) -> io::Result<held_folder::Locked> {
    held_folder::Locked::wait(held_folder::open(folder)?)
}

#[cfg(unix)]
fn publish(_: &File, file: NamedTempFile, path: &Path) -> io::Result<()> {
    file.persist(path)?;
    Ok(())
}

/// The rename of a held folder writes the name through, which `persist` does not on Windows.
#[cfg(windows)]
fn publish(folder: &File, file: NamedTempFile, path: &Path) -> io::Result<()> {
    let stage = file.into_temp_path();
    let name = |path: &Path| path.file_name().map(ToOwned::to_owned);
    let (Some(from), Some(to)) = (name(&stage), name(path)) else {
        return Err(io::ErrorKind::InvalidInput.into());
    };
    held_folder::rename(folder, &from, folder, &to)
}

fn staged_json(parent: &Path, value: &impl Serialize) -> io::Result<NamedTempFile> {
    let mut file = NamedTempFile::new_in(parent)?;
    serde_json::to_writer(file.as_file_mut(), value)?;
    file.flush()?;
    file.as_file().sync_all()?;
    Ok(file)
}

struct Store {
    path: PathBuf,
    record: Record,
    saved: Record,
    storage: Storage,
    dirty: bool,
    places: HashMap<String, Place>,
    commits: HashSet<(String, String)>,
}

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Storage {
    Ready,
    Protected,
    Unavailable,
}

#[derive(Serialize)]
pub struct View {
    seen: u64,
    entries: Vec<Entry>,
    storage: Storage,
}

impl View {
    pub fn unavailable() -> Self {
        Self {
            seen: 0,
            entries: Vec::new(),
            storage: Storage::Unavailable,
        }
    }
}

impl Store {
    fn open(path: PathBuf, at: u64) -> Self {
        let (mut record, storage) = match load(&path) {
            Ok(record) => (record, Storage::Ready),
            Err(_) => (Record::default(), Storage::Protected),
        };
        let saved = record.clone();
        let dirty = record.trim(at);
        restore_places(&path, &mut record);
        let commits = record
            .entries
            .iter()
            .filter_map(|entry| Some((entry.resident.checkout.clone(), entry.commit.clone()?)))
            .collect();
        Self {
            path,
            record,
            saved,
            storage,
            dirty,
            places: HashMap::new(),
            commits,
        }
    }

    fn note(&mut self, mut entry: Entry) -> bool {
        if self.storage == Storage::Protected || entry.at <= now().saturating_sub(RETENTION_MS) {
            return false;
        }
        if self.record.sequence == MAX_SEQUENCE {
            self.storage = Storage::Protected;
            return false;
        }
        if let Some(commit) = &entry.commit {
            let key = (entry.resident.checkout.clone(), commit.clone());
            if !valid_commit(commit) || !self.commits.insert(key) {
                return false;
            }
            // The commit command also consults an on-disk journal. This in-process guard remembers
            // retried responses even if their news rows have been cleared or rolled off the board.
            if self.commits.len() > 2 * LIMIT {
                self.commits.retain(|(checkout, hash)| {
                    *checkout == entry.resident.checkout && hash == commit
                        || self.record.entries.iter().any(|row| {
                            &row.resident.checkout == checkout && row.commit.as_ref() == Some(hash)
                        })
                });
            }
        }
        self.record.sequence += 1;
        entry.number = self.record.sequence;
        entry.place = self.places.get(&entry.resident.id).copied();
        self.record.entries.push(entry);
        self.dirty = true;
        true
    }

    fn flush(&mut self) {
        self.dirty |= self.record.trim(now());
        if !self.dirty || self.storage == Storage::Protected {
            return;
        }
        match save(&self.path, &self.record, &mut self.saved) {
            Ok(()) => {
                self.storage = Storage::Ready;
                self.dirty = false;
            }
            Err(error)
                if error.kind() == io::ErrorKind::InvalidData || record_file::is_newer(&error) =>
            {
                self.storage = Storage::Protected;
                self.record = Record::default();
            }
            Err(_) => self.storage = Storage::Unavailable,
        }
    }

    fn clear(&mut self) {
        let cleared = Record {
            seen: self.record.sequence,
            entries: Vec::new(),
            ..self.record.clone()
        };
        match save(&self.path, &cleared, &mut self.saved) {
            Ok(()) => {
                self.record = cleared;
                self.dirty = false;
                self.storage = Storage::Ready;
            }
            Err(error) => {
                self.storage = Storage::Unavailable;
                // The rename may have happened before a directory sync failed. A later read
                // must never retry the deletion, and memory should agree with what is on disk.
                if load(&self.path).is_ok_and(|disk| {
                    disk.entries.is_empty()
                        && disk.sequence == cleared.sequence
                        && disk.seen == cleared.seen
                }) {
                    self.record = cleared;
                    self.dirty = false;
                } else if error.kind() == io::ErrorKind::InvalidData
                    || record_file::is_newer(&error)
                {
                    self.storage = Storage::Protected;
                    self.record = Record::default();
                }
            }
        }
    }

    fn view(&mut self, action: Action) -> View {
        let clearing = matches!(action, Action::Clear);
        if self.storage != Storage::Protected {
            match action {
                Action::Read => {}
                Action::Places { places } => self.places = places,
                Action::Seen { through }
                    if through <= self.record.sequence && through > self.record.seen =>
                {
                    self.record.seen = through;
                    self.dirty = true;
                }
                Action::Seen { .. } => {}
                Action::Clear => self.clear(),
            }
        }
        if !clearing {
            self.flush();
        }
        View {
            seen: self.record.seen,
            entries: self.record.entries.clone(),
            storage: self.storage,
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Action {
    Read,
    Places { places: HashMap<String, Place> },
    Seen { through: u64 },
    Clear,
}

enum Message {
    Note(Entry),
    View(Action, mpsc::Sender<View>),
}

#[derive(Clone)]
pub struct News(Sender<Message>);

impl News {
    pub fn open(folder: &Path, changed: impl Fn() + Send + 'static) -> io::Result<Self> {
        let path = folder.join("forest-news.json");
        let (send, receive) = mpsc::channel();
        thread::Builder::new()
            .name("forest-news".into())
            .spawn(move || {
                let mut store = Store::open(path, now());
                store.flush();
                loop {
                    // Nothing wakes the writer on an empty board. On a full one, the oldest item
                    // expires even if the window stays hidden and nobody opens the board.
                    let next = store
                        .record
                        .entries
                        .last()
                        .map(|entry| entry.at + RETENTION_MS);
                    let message = match next {
                        Some(at) => {
                            receive.recv_timeout(Duration::from_millis(at.saturating_sub(now())))
                        }
                        None => receive.recv().map_err(|_| RecvTimeoutError::Disconnected),
                    };
                    let first = match message {
                        Ok(message) => message,
                        Err(RecvTimeoutError::Timeout) => {
                            store.flush();
                            changed();
                            continue;
                        }
                        Err(RecvTimeoutError::Disconnected) => break,
                    };
                    // A quick succession of observations shares one write. An action still takes
                    // effect in order, so a clear cannot erase a later note.
                    let mut noted = false;
                    for message in std::iter::once(first).chain(receive.try_iter().take(63)) {
                        match message {
                            Message::Note(entry) => noted |= store.note(entry),
                            Message::View(action, answer) => {
                                let _ = answer.send(store.view(action));
                            }
                        }
                    }
                    if noted {
                        store.flush();
                        changed();
                    }
                }
            })?;
        Ok(Self(send))
    }

    pub fn view(&self, action: Action) -> View {
        let (answer, receive) = mpsc::channel();
        if self.0.send(Message::View(action, answer)).is_err() {
            return View::unavailable();
        }
        receive.recv().unwrap_or_else(|_| View::unavailable())
    }

    pub fn resident(&self, tree: &Worktree) -> Option<Reporter> {
        Some(Reporter {
            news: self.clone(),
            resident: Resident::from_tree(tree)?,
        })
    }
}

#[derive(Clone)]
pub struct Reporter {
    news: News,
    resident: Resident,
}

impl Reporter {
    pub fn note(&self, kind: Kind) {
        self.send(kind, None);
    }

    pub fn committed(&self, hash: &str) {
        self.send(Kind::Committed, Some(hash.to_owned()));
    }

    fn send(&self, kind: Kind, commit: Option<String>) {
        let _ = self.news.0.send(Message::Note(Entry {
            number: 0,
            at: now(),
            resident: self.resident.clone(),
            place: None,
            kind,
            commit,
        }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn resident() -> Resident {
        Resident {
            id: "worktree".into(),
            checkout: "checkout".into(),
            name: "Alder".into(),
            project: "Grove".into(),
        }
    }

    fn row(number: u64, at: u64, kind: Kind) -> Entry {
        Entry {
            number,
            at,
            kind,
            resident: resident(),
            place: None,
            commit: None,
        }
    }

    #[test]
    fn new_places_survive_restart_without_blocking_older_news_readers() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("forest-news.json");
        let at = now();
        let mut store = Store::open(path.clone(), at);
        for place in [Place::Beekeeping, Place::Pottery, Place::Water] {
            store.places.insert("worktree".into(), place);
            assert!(store.note(row(0, at, Kind::Question)));
        }
        store.flush();
        let mut older = load(&path).unwrap();
        assert!(matches!(older.entries[0].place, Some(Place::Water)));
        assert!(older.entries[1..].iter().all(|entry| entry.place.is_none()));
        // An older release marks the news read and rewrites its own file.
        older.seen = 3;
        staged_json(folder.path(), &older)
            .unwrap()
            .persist(&path)
            .unwrap();
        let mut reopened = Store::open(path.clone(), at);
        let view = reopened.view(Action::Read);
        assert_eq!(view.seen, 3);
        assert!(matches!(view.entries[1].place, Some(Place::Pottery)));
        assert!(matches!(view.entries[2].place, Some(Place::Beekeeping)));
        reopened.view(Action::Clear);
        assert_eq!(fs::read_to_string(place_notes(&path)).unwrap(), "[]");
    }

    #[test]
    fn stale_or_unreadable_place_notes_do_not_change_the_board() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("forest-news.json");
        let at = now();
        let mut store = Store::open(path.clone(), at);
        assert!(store.note(row(0, at, Kind::Question)));
        store.flush();
        let labels = place_notes(&path);
        let stale = PlaceNote {
            number: 1,
            at: at - 1,
            place: Place::Pottery,
        };
        staged_json(folder.path(), &[stale])
            .unwrap()
            .persist(&labels)
            .unwrap();
        let view = Store::open(path.clone(), at).view(Action::Read);
        assert!(view.entries[0].place.is_none());
        fs::write(&labels, "{unfamiliar").unwrap();
        let mut next = Store::open(path, at);
        assert!(next.note(row(0, at, Kind::Finished)));
        let view = next.view(Action::Read);
        assert!(view.storage == Storage::Ready);
        assert_eq!(view.entries.len(), 2);
        assert_eq!(fs::read_to_string(labels).unwrap(), "{unfamiliar");
    }

    #[test]
    fn sequence_exhaustion_cannot_make_the_history_unreadable() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("forest-news.json");
        let at = now();
        let last = Record {
            sequence: (1 << 53) - 2,
            entries: vec![row(1, at, Kind::Question)],
            ..Record::default()
        };
        save(&path, &last, &mut Record::default()).unwrap();
        let mut store = Store::open(path.clone(), at);
        store.note(row(0, at, Kind::Finished));
        store.flush();
        assert_eq!(load(&path).unwrap().entries.len(), 1);
        assert!(store.storage == Storage::Protected);
    }

    #[test]
    fn mushroom_and_basket_places_survive_on_the_board_after_restart() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("forest-news.json");
        let at = now();
        let mut store = Store::open(path.clone(), at);
        for place in ["mushroom", "basket"] {
            let action = serde_json::from_value(serde_json::json!({
                "kind": "places", "places": { "worktree": place },
            }))
            .unwrap();
            store.view(action);
            assert!(store.note(row(0, at, Kind::Question)));
        }
        store.flush();
        let reopened = Store::open(path, at).view(Action::Read);
        assert_eq!(reopened.entries.len(), 2);
        let places = reopened
            .entries
            .iter()
            .map(|entry| serde_json::to_value(entry.place).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(places, ["basket", "mushroom"].map(serde_json::Value::from));
    }

    #[test]
    fn a_receipt_is_stored_once_and_newest_observation_comes_first_after_restart() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("forest-news.json");
        let at = now();
        let mut store = Store::open(path.clone(), at);
        let mut receipt = row(0, at - 400, Kind::Committed);
        receipt.commit = Some("a".repeat(40));
        assert!(store.note(receipt.clone()));
        assert!(store.note(row(0, at - 200, Kind::Question)));
        assert!(store.note(row(0, at - 300, Kind::Finished)));
        assert!(!store.note(receipt.clone()));
        assert_eq!(store.view(Action::Seen { through: 2 }).seen, 2);
        drop(store);

        let mut next = Store::open(path.clone(), at);
        let view = next.view(Action::Read);
        assert_eq!(view.seen, 2);
        assert_eq!(
            view.entries
                .iter()
                .map(|row| row.number)
                .collect::<Vec<_>>(),
            [2, 3, 1]
        );
        assert!(!next.note(receipt));
        next.view(Action::Clear);
        assert!(load(&path).unwrap().entries.is_empty());
        assert_eq!(load(&path).unwrap().seen, 3);
        assert!(next.note(row(0, at, Kind::Permission)));
        assert_eq!(next.view(Action::Read).entries[0].number, 4);
    }

    #[test]
    fn both_age_and_count_are_capped_on_disk() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("forest-news.json");
        let at = now();
        let mut entries = (1..=125)
            .map(|number| row(number, at - number * 1000, Kind::Finished))
            .collect::<Vec<_>>();
        entries.push(row(126, at - RETENTION_MS, Kind::Ended));
        let mut saved = Record::default();
        save(
            &path,
            &Record {
                sequence: 126,
                entries,
                ..Record::default()
            },
            &mut saved,
        )
        .unwrap();
        let mut store = Store::open(path.clone(), at);
        let view = store.view(Action::Read);
        assert_eq!(view.entries.len(), LIMIT);
        assert_eq!(view.entries.last().unwrap().number, 100);
        saved = load(&path).unwrap();
        assert_eq!(saved.entries.len(), LIMIT);

        save(
            &path,
            &Record {
                sequence: 2,
                entries: vec![
                    row(1, at - RETENTION_MS, Kind::Ended),
                    row(2, at - 1000, Kind::Finished),
                ],
                ..Record::default()
            },
            &mut saved,
        )
        .unwrap();
        assert_eq!(
            Store::open(path.clone(), at).view(Action::Read).entries[0].number,
            2
        );
        assert_eq!(load(&path).unwrap().entries.len(), 1);
    }

    #[test]
    fn an_unsaved_clear_keeps_the_history_and_cannot_be_retried_by_a_read() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("forest-news.json");
        let at = now();
        let mut store = Store::open(path.clone(), at);
        assert!(store.note(row(0, at, Kind::Finished)));
        store.flush();
        store.path = path.join("invalid-parent");
        let failed = store.view(Action::Clear);
        assert!(failed.storage == Storage::Unavailable);
        assert_eq!(failed.entries.len(), 1);
        store.path = path.clone();
        assert_eq!(store.view(Action::Read).entries.len(), 1);
        assert_eq!(load(&path).unwrap().entries.len(), 1);
    }

    #[test]
    fn stale_history_cannot_resurrect_a_cleared_board() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("forest-news.json");
        let at = now();
        let mut store = Store::open(path.clone(), at);
        assert!(store.note(row(0, at, Kind::Question)));
        store.flush();
        Store::open(path.clone(), at).view(Action::Clear);
        assert!(store.note(row(0, at, Kind::Finished)));
        store.flush();
        assert!(load(&path).unwrap().entries.is_empty());
        assert!(store.storage == Storage::Protected);
    }

    #[test]
    fn damaged_and_newer_storage_starts_empty_and_preserves_original_bytes() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("forest-news.json");
        let at = now();
        for bytes in [
            "{truncated",
            r#"{"format":2,"sequence":0,"seen":0,"entries":[]}"#,
            r#"{"format":1,"sequence":0,"seen":99,"entries":[]}"#,
        ] {
            fs::write(&path, bytes).unwrap();
            let mut store = Store::open(path.clone(), at);
            assert!(store.view(Action::Read).storage == Storage::Protected);
            assert!(!store.note(row(0, at, Kind::Question)));
            assert!(store.view(Action::Clear).entries.is_empty());
            assert_eq!(fs::read_to_string(&path).unwrap(), bytes);
        }

        fs::remove_file(&path).unwrap();
        let mut store = Store::open(path.clone(), at);
        assert!(store.note(row(0, at, Kind::Finished)));
        store.flush();
        fs::write(&path, "{external change").unwrap();
        assert!(store.note(row(0, at, Kind::Question)));
        let view = store.view(Action::Read);
        assert!(view.storage == Storage::Protected && view.entries.is_empty());
        assert_eq!(fs::read_to_string(&path).unwrap(), "{external change");
    }
}
