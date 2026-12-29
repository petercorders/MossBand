//! Unsaved editing buffers. This store has no part in exchanging or archiving a saved file.

use super::{
    directory, identity, line_separator, read, recovery, validate_text, Document, RecoveryVersion,
    Root, DIRECTORY, MAX_BYTES,
};
use crate::fault::{Code, Fault};
use crate::workspace::{Room, Workspace};
use rustix::fs::{self, AtFlags, Dir, Mode, OFlags};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::File,
    io::{Read, Write},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard},
    time::{SystemTime, UNIX_EPOCH},
};

const FOLDER: &str = "editor-drafts";
const PENDING: &str = "draft-pending";
const CLOSE_PENDING: &str = "editor-draft-discard.pending";
const DAMAGED: &str = "damaged-";
const SCHEMA: u32 = 1;
const COUNT_LIMIT: usize = 16;
const RECORD_LIMIT: usize = 2 * MAX_BYTES + 32 * 1024;
const FRESH_SECONDS: u64 = 30 * 24 * 60 * 60;

#[derive(Clone, Deserialize, Serialize)]
struct Target {
    checkout: String,
    path: String,
    original: PathBuf,
}

impl Target {
    fn for_file(root: Root<'_>, path: &str) -> Result<(Self, (u64, u64)), Fault> {
        let folder = directory(root, "")?;
        let metadata = folder.metadata()?;
        let id = identity(&metadata);
        let checkout = match root.worktree {
            Some(tree) => tree.checkout()?,
            #[cfg(test)]
            None => digest(format!("{id:?}:{:?}", metadata.created()).as_bytes()),
            #[cfg(not(test))]
            None => return Err(Code::DraftUnavailable.into()),
        };
        Ok((
            Self {
                checkout,
                path: path.into(),
                original: root.path.join(path),
            },
            id,
        ))
    }

    fn id(&self) -> String {
        digest(format!("{}/{}", self.checkout, self.path).as_bytes())
    }
}

#[derive(Deserialize, Serialize)]
pub struct Record {
    target: Target,
    base: String,
    text: String,
    written: u64,
}

impl Record {
    pub fn checkout(&self) -> &str {
        &self.target.checkout
    }

    pub fn preview(self, root: Option<Root<'_>>) -> Preview {
        let disk = root.and_then(|root| read(root, &self.target.path).ok());
        let conflict = disk.as_ref().is_none_or(|disk| disk.version != self.base);
        Preview {
            disk,
            conflict,
            text: self.text,
        }
    }
}

#[derive(Deserialize, Serialize)]
struct Envelope {
    schema: u32,
    previous: Option<String>,
    checksum: String,
    record: Record,
}

impl Envelope {
    fn encode(record: Record, previous: Option<String>) -> Result<(Self, Vec<u8>), Fault> {
        let envelope = Self {
            schema: SCHEMA,
            checksum: Self::checksum(&record, previous.as_deref())?,
            previous,
            record,
        };
        let bytes = serde_json::to_vec(&envelope).map_err(unavailable)?;
        if bytes.len() > RECORD_LIMIT {
            return Err(Code::DraftLimit.into());
        }
        Ok((envelope, bytes))
    }

    fn checksum(record: &Record, previous: Option<&str>) -> Result<String, Fault> {
        Ok(digest(
            &serde_json::to_vec(&(previous, record)).map_err(unavailable)?,
        ))
    }

    fn offer(&self, id: String) -> Offer {
        Offer {
            id,
            revision: self.checksum.clone(),
            original: self.record.target.original.clone(),
            expired: now().saturating_sub(self.record.written) >= FRESH_SECONDS,
            written: self.record.written,
        }
    }
}

#[derive(Serialize)]
pub struct Offer {
    id: String,
    revision: String,
    original: PathBuf,
    expired: bool,
    written: u64,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Offers {
    entries: Vec<Offer>,
    unreadable: bool,
    damaged: Vec<Damaged>,
    discard_incomplete: bool,
}

#[derive(Serialize)]
struct Damaged {
    original: PathBuf,
    archive: Option<PathBuf>,
}

#[derive(Serialize)]
pub struct Preview {
    disk: Option<Document>,
    conflict: bool,
    text: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    disk: Document,
    ticket: u64,
    offer: Option<Offer>,
    unavailable: bool,
    cleanup_warning: bool,
    draft_text: Option<String>,
    write_blocked: Option<Code>,
}

#[derive(Clone, Copy, Deserialize)]
pub struct Stamp {
    ticket: u64,
    sequence: u64,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Action {
    List,
    Write {
        stamp: Stamp,
        version: String,
        text: String,
    },
    DiscardBuffer {
        stamp: Stamp,
    },
    DiscardOnClose {
        stamps: Vec<Stamp>,
    },
    CancelClose,
    CloseEditor {
        ticket: u64,
    },
    Review {
        id: String,
        revision: String,
    },
    Discard {
        id: String,
        revision: String,
    },
    Resume {
        id: String,
        revision: String,
        version: String,
        discard: Option<Stamp>,
    },
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum Answer {
    Done(()),
    List(Offers),
    Review {
        #[serde(flatten)]
        preview: Preview,
        room: Option<Box<Room>>,
        path: String,
    },
    Resume {
        opened: Opened,
        room: Box<Room>,
        path: String,
    },
}

#[derive(Serialize)]
#[serde(untagged, rename_all_fields = "camelCase")]
pub enum Saved {
    Version(String),
    WithDraft {
        version: String,
        draft_warning: bool,
        durability_warning: bool,
        recovery_warning: bool,
    },
}

struct Active {
    sequence: u64,
    version: String,
    target: Target,
    root: (u64, u64),
    /// The exact draft this buffer has already written or taken up.
    claimed: Option<String>,
    show_claimed: bool,
    write_blocked: Option<Code>,
}

#[derive(Default)]
struct State {
    ticket: u64,
    active: BTreeMap<u64, Active>,
    closing: Vec<Closing>,
}

struct Closing {
    stamp: Stamp,
    id: String,
    added: bool,
}

#[derive(Default)]
pub struct Drafts(Mutex<State>);

impl Drafts {
    pub fn dispatch(&self, workspace: &Workspace, action: Action) -> Result<Answer, Fault> {
        let data = workspace.data();
        match action {
            Action::List => Ok(Answer::List(self.list(data, true)?)),
            Action::Write {
                stamp,
                version,
                text,
            } => self.write(data, stamp, &version, &text).map(Answer::Done),
            Action::DiscardBuffer { stamp } => self.discard_buffer(data, stamp).map(Answer::Done),
            Action::DiscardOnClose { stamps } => {
                self.schedule_close(data, &stamps)?;
                Ok(Answer::Done(()))
            }
            Action::CancelClose => {
                self.cancel_close(data)?;
                Ok(Answer::Done(()))
            }
            Action::CloseEditor { ticket } => {
                self.state()?.active.remove(&ticket);
                Ok(Answer::Done(()))
            }
            Action::Review { id, revision } => {
                let record = self.load(data, &id, &revision)?;
                let tree = workspace.resolve_checkout(record.checkout()).ok();
                let path = record.target.path.clone();
                let room = tree.as_ref().map(|tree| Box::new(tree.room()));
                let preview = record.preview(tree.as_ref().map(Root::worktree));
                Ok(Answer::Review {
                    preview,
                    room,
                    path,
                })
            }
            Action::Discard { id, revision } => {
                self.discard(data, &id, &revision).map(Answer::Done)
            }
            Action::Resume {
                id,
                revision,
                version,
                discard,
            } => {
                let record = self.load(data, &id, &revision)?;
                let tree = workspace
                    .resolve_checkout(record.checkout())
                    .map_err(|_| Code::DraftChanged)?;
                let opened = self.resume(
                    data,
                    Root::worktree(&tree),
                    &id,
                    &revision,
                    &version,
                    discard,
                )?;
                Ok(Answer::Resume {
                    opened,
                    room: Box::new(tree.room()),
                    path: record.target.path,
                })
            }
        }
    }

    fn state(&self) -> Result<MutexGuard<'_, State>, Fault> {
        self.0.lock().map_err(unavailable)
    }

    pub fn open(
        &self,
        data: &Path,
        root: Root<'_>,
        path: &str,
        discard: Option<Stamp>,
    ) -> Result<Opened, Fault> {
        let disk = read(root, path)?;
        let (target, root) = Target::for_file(root, path).map_err(unavailable)?;
        let mut state = self.state()?;
        let cleanup_warning = discard.is_some_and(|stamp| state.discard(data, stamp).is_err());
        let id = target.id();
        let (found, mut write_blocked) = (|| {
            let store = Store::open(data, false, Some(root))?;
            let write_blocked = state
                .reserve(store.as_ref(), &id)
                .err()
                .map(|error| error.code);
            let found = store
                .as_ref()
                .map(|store| store.read(&id))
                .transpose()
                .map(Option::flatten);
            Ok::<_, Fault>((found, write_blocked))
        })()
        .unwrap_or_else(|error| {
            let code = error.code;
            (Err(error.into()), Some(code))
        });
        if disk.line_separator.is_none() {
            write_blocked = Some(Code::MixedLineEndings);
        }
        let unavailable = found.is_err();
        if let Err(ReadFailure::Unavailable(error)) = &found {
            write_blocked = Some(error.code);
        }
        let offer = found.ok().flatten().map(|record| record.offer(id));
        let ticket = state.activate(target, root, &disk.version, None, write_blocked);
        Ok(Opened {
            disk,
            ticket,
            offer,
            unavailable,
            cleanup_warning,
            draft_text: None,
            write_blocked,
        })
    }

    pub fn open_recovery(
        &self,
        data: &Path,
        root: Root<'_>,
        source: RecoveryVersion,
        version: &str,
        discard: Option<Stamp>,
    ) -> Result<(String, Opened), Fault> {
        let record = source.record.ok_or(Code::RecoveryUnavailable)?;
        let (path, disk, matches_checkout) = record.target(root)?;
        if !matches_checkout {
            return Err(Code::WorktreeChanged.into());
        }
        if disk.version != version {
            return Err(Code::FileChanged.into());
        }
        if disk.line_separator.is_none() || source.document.line_separator.is_none() {
            return Err(Code::MixedLineEndings.into());
        }
        let (target, root) = Target::for_file(root, path).map_err(unavailable)?;
        let mut state = self.state()?;
        let id = target.id();
        let store = Store::open(data, false, Some(root))?;
        state.reserve(store.as_ref(), &id)?;
        if let Some(store) = store {
            if let Some(existing) = store.read(&id)? {
                let can_discard = discard
                    .and_then(|stamp| state.active.get(&stamp.ticket))
                    .is_some_and(|active| active.owns(&id, &existing.checksum));
                if !can_discard {
                    return Err(Code::RecoveryDraftExists.into());
                }
            }
        }
        if let Some(stamp) = discard {
            state.discard(data, stamp)?;
        }
        let ticket = state.activate(target, root, &disk.version, None, None);
        Ok((
            path.to_owned(),
            Opened {
                disk,
                ticket,
                offer: None,
                unavailable: false,
                cleanup_warning: false,
                draft_text: Some(source.document.text),
                write_blocked: None,
            },
        ))
    }

    pub fn write(&self, data: &Path, stamp: Stamp, version: &str, text: &str) -> Result<(), Fault> {
        let mut state = self.state()?;
        let Some(active) = state
            .active
            .get_mut(&stamp.ticket)
            .filter(|active| stamp.sequence > active.sequence && version == active.version)
        else {
            return Ok(());
        };
        if let Some(code) = active.write_blocked {
            return Err(code.into());
        }
        active.sequence = stamp.sequence;
        validate_text(text)?;
        if line_separator(text).is_none() {
            return Err(Code::MixedLineEndings.into());
        }
        let id = active.target.id();
        let store = Store::open(data, true, Some(active.root))?.ok_or(Code::DraftUnavailable)?;
        let prior = match store.read(&id) {
            Ok(prior) => prior,
            Err(ReadFailure::Damaged) => {
                let archive = store.quarantine(&id, &active.target)?;
                active.claimed = None;
                archive.sync_all().map_err(disk_fault)?;
                store.sync()?;
                None
            }
            Err(error) => return Err(error.into()),
        };
        if prior.as_ref().map(|record| &record.checksum) != active.claimed.as_ref() {
            return Err(Code::DraftChanged.into());
        }
        if prior
            .as_ref()
            .is_some_and(|record| record.record.text == text && record.record.base == version)
        {
            return store.sync();
        }
        if prior.is_none() && store.ids()?.len() >= COUNT_LIMIT {
            return Err(Code::DraftLimit.into());
        }
        let (record, bytes) = Envelope::encode(
            Record {
                target: active.target.clone(),
                base: version.into(),
                text: text.into(),
                written: now(),
            },
            active.claimed.clone(),
        )?;
        store.publish(&id, &bytes, File::write_all)?;
        active.claimed = Some(record.checksum);
        active.show_claimed = false;
        store.sync()
    }

    /// Called only once the regular save succeeded. Fence even if cleanup cannot reach the disk.
    pub fn saved(&self, data: &Path, stamp: Stamp, old: &str, new: &str) -> Result<(), Fault> {
        self.finish_save(data, stamp, old, new, true)
    }

    pub fn keep_after_save(
        &self,
        data: &Path,
        stamp: Stamp,
        old: &str,
        new: &str,
        text: &str,
    ) -> Result<(), Fault> {
        let written = self.write(data, stamp, old, text);
        let advanced = self.finish_save(data, stamp, old, new, false);
        written.and(advanced)
    }

    fn finish_save(
        &self,
        data: &Path,
        stamp: Stamp,
        old: &str,
        new: &str,
        durable: bool,
    ) -> Result<(), Fault> {
        let mut state = self.state()?;
        let Some(active) = state
            .active
            .get_mut(&stamp.ticket)
            .filter(|active| active.version == old)
        else {
            return Ok(());
        };
        active.version = new.into();
        if active.sequence > stamp.sequence {
            // The disk advanced, but this save did not include the newer checkpoint.
            active.show_claimed = true;
            return Err(Code::DraftChanged.into());
        }
        active.sequence = stamp.sequence;
        if !durable {
            active.show_claimed = true;
            return Ok(());
        }
        let result = active.clear(data);
        active.show_claimed = result.is_err();
        result
    }

    pub fn discard_buffer(&self, data: &Path, stamp: Stamp) -> Result<(), Fault> {
        self.state()?.discard(data, stamp)
    }

    fn schedule_close(&self, data: &Path, stamps: &[Stamp]) -> Result<(), Fault> {
        let mut state = self.state()?;
        if !state.closing.is_empty() {
            return Err(Code::DraftChanged.into());
        }
        let mut pending = ClosePending::read(data)?;
        let closing = stamps
            .iter()
            .map(|&stamp| {
                let active = state
                    .active
                    .get(&stamp.ticket)
                    .filter(|active| active.sequence <= stamp.sequence)
                    .ok_or(Code::DraftChanged)?;
                let id = active.target.id();
                let added = pending.ids.insert(id.clone());
                Ok::<_, Fault>(Closing { stamp, id, added })
            })
            .collect::<Result<Vec<_>, _>>()?;
        pending.write(data)?;
        state.closing = closing;
        Ok(())
    }

    pub fn window_closed(&self, data: &Path) {
        if let Ok(mut state) = self.state() {
            for Closing { stamp, id, .. } in std::mem::take(&mut state.closing) {
                let current = state
                    .active
                    .get(&stamp.ticket)
                    .is_some_and(|active| active.sequence <= stamp.sequence);
                if current && state.discard(data, stamp).is_ok() {
                    let _ = ClosePending::remove(data, &id);
                }
            }
            state.active.clear();
        }
    }

    pub fn cancel_close(&self, data: &Path) -> Result<(), Fault> {
        let mut state = self.state()?;
        // On cancellation the current process must never act on the old agreement,
        // even when the disk marker cannot be cleaned up.
        let closing = std::mem::take(&mut state.closing);
        if !closing.is_empty() {
            let mut pending = ClosePending::read(data)?;
            for closing in &closing {
                if closing.added {
                    pending.ids.remove(&closing.id);
                }
            }
            pending.write(data)?;
        }
        Ok(())
    }

    pub fn reset_window(&self, data: &Path) {
        let _ = self.cancel_close(data);
        if let Ok(mut state) = self.state() {
            state.closing.clear();
            state.active.clear();
        }
    }

    pub fn waiting(&self, data: &Path) -> bool {
        if data.join(CLOSE_PENDING).exists() {
            return true;
        }
        let waiting = || {
            let state = self.state()?;
            let Some(store) = Store::open(data, false, None)? else {
                return Ok(false);
            };
            Ok::<_, Fault>(
                store.ids()?.iter().any(|id| {
                    !state.active.values().any(|active| {
                        active.claimed.is_some()
                            && !active.show_claimed
                            && active.target.id() == *id
                    })
                }) || store.list_quarantine(&mut Vec::new())?,
            )
        };
        waiting().unwrap_or(true)
    }

    pub fn list(&self, data: &Path, hide_open: bool) -> Result<Offers, Fault> {
        let state = self.state()?;
        let mut offers = Offers {
            discard_incomplete: state.closing.is_empty() && data.join(CLOSE_PENDING).exists(),
            ..Offers::default()
        };
        let Some(store) = Store::open(data, false, None)? else {
            if offers.discard_incomplete {
                offers.discard_incomplete = clear_close(data).is_err();
            }
            return Ok(offers);
        };
        let ids = store.ids()?;
        if offers.discard_incomplete {
            offers.discard_incomplete = ClosePending::prune(data, &ids, &store).unwrap_or(true);
        }
        for id in ids {
            match store.read(&id) {
                Ok(Some(record)) => {
                    if !hide_open
                        || !state.active.values().any(|active| {
                            !active.show_claimed && active.owns(&id, &record.checksum)
                        })
                    {
                        offers.entries.push(record.offer(id));
                    }
                }
                Ok(None) => (),
                Err(_) => {
                    offers.unreadable = true;
                    let target = state
                        .active
                        .values()
                        .find(|active| active.target.id() == id)
                        .map(|active| active.target.clone())
                        .or_else(|| store.unchecked_target(&id));
                    if let Some(target) = target {
                        offers.damaged.push(Damaged {
                            original: target.original,
                            archive: None,
                        });
                    }
                }
            }
        }
        offers.unreadable |= store.list_quarantine(&mut offers.damaged)?;
        offers.entries.sort_by(|a, b| a.original.cmp(&b.original));
        offers
            .damaged
            .sort_by(|a, b| (&a.original, &a.archive).cmp(&(&b.original, &b.archive)));
        Ok(offers)
    }

    /// The files of a checkout that have a draft. One that cannot be read could be of any checkout.
    pub fn of_checkout(&self, data: &Path, checkout: &str) -> Result<Vec<String>, Fault> {
        let _state = self.state()?;
        let mut paths = Vec::new();
        if let Some(store) = Store::open(data, false, None)? {
            for id in store.ids()? {
                let target = store.read(&id)?.map(|draft| draft.record.target);
                paths.extend(
                    target
                        .filter(|target| target.checkout == checkout)
                        .map(|target| target.path),
                );
            }
        }
        Ok(paths)
    }

    pub fn load(&self, data: &Path, id: &str, revision: &str) -> Result<Record, Fault> {
        let _state = self.state()?;
        let store = Store::open(data, false, None)?.ok_or(Code::DraftChanged)?;
        Ok(store.checked(id, revision)?.record)
    }

    pub fn discard(&self, data: &Path, id: &str, revision: &str) -> Result<(), Fault> {
        let mut state = self.state()?;
        if state
            .active
            .values()
            .any(|active| !active.show_claimed && active.owns(id, revision))
        {
            return Err(Code::DraftChanged.into());
        }
        let store = Store::open(data, false, None)?.ok_or(Code::DraftChanged)?;
        store.checked(id, revision)?;
        store.remove(id)?;
        if let Some(active) = state
            .active
            .values_mut()
            .find(|active| active.target.id() == id)
        {
            active.claimed = None;
        }
        store.sync()?;
        if state.closing.is_empty() && data.join(CLOSE_PENDING).exists() {
            if let Ok(ids) = store.ids() {
                let _ = ClosePending::prune(data, &ids, &store);
            }
        }
        Ok(())
    }

    pub fn resume(
        &self,
        data: &Path,
        root: Root<'_>,
        id: &str,
        revision: &str,
        version: &str,
        discard: Option<Stamp>,
    ) -> Result<Opened, Fault> {
        let mut state = self.state()?;
        let store = Store::open(data, false, None)?.ok_or(Code::DraftChanged)?;
        let envelope = store.checked(id, revision)?;
        let record = envelope.record;
        let path = &record.target.path;
        let (target, folder) = Target::for_file(root, path).map_err(|_| Code::DraftChanged)?;
        if record.target.checkout != target.checkout
            || recovery::inside(&store.dir, folder).map_err(unavailable)?
        {
            return Err(Code::DraftChanged.into());
        }
        let disk = read(root, path).map_err(|_| Code::DraftChanged)?;
        if disk.version != version || disk.line_separator.is_none() {
            return Err(Code::DraftChanged.into());
        }
        state.reserve(Some(&store), id)?;
        drop(store);
        let cleanup_warning = discard.is_some_and(|stamp| {
            state
                .active
                .get(&stamp.ticket)
                .is_some_and(|active| active.target.id() != id)
                && state.discard(data, stamp).is_err()
        });
        let ticket = state.activate(target, folder, &disk.version, Some(envelope.checksum), None);
        Ok(Opened {
            disk,
            ticket,
            offer: None,
            unavailable: false,
            cleanup_warning,
            draft_text: Some(record.text),
            write_blocked: None,
        })
    }
}

impl State {
    // Count on-disk drafts and the editor's promises to protect new edits together.
    // A resumed draft occupies its existing slot, and a clean tab releases its slot on close.
    fn reserve(&self, store: Option<&Store>, id: &str) -> Result<(), Fault> {
        let mut reserved: BTreeSet<_> = store
            .map(Store::ids)
            .transpose()?
            .unwrap_or_default()
            .into_iter()
            .collect();
        reserved.extend(
            self.active
                .values()
                .filter(|active| active.write_blocked.is_none())
                .map(|active| active.target.id()),
        );
        if !reserved.contains(id) && reserved.len() >= COUNT_LIMIT {
            return Err(Code::DraftLimit.into());
        }
        Ok(())
    }

    fn discard(&mut self, data: &Path, stamp: Stamp) -> Result<(), Fault> {
        if let Some(active) = self.active.get_mut(&stamp.ticket) {
            if active.sequence > stamp.sequence {
                return Err(Code::DraftChanged.into());
            }
            active.sequence = stamp.sequence;
            active.clear(data)?;
        }
        Ok(())
    }

    fn activate(
        &mut self,
        target: Target,
        root: (u64, u64),
        version: &str,
        claimed: Option<String>,
        write_blocked: Option<Code>,
    ) -> u64 {
        self.ticket += 1;
        let id = target.id();
        self.active.retain(|_, active| active.target.id() != id);
        self.active.insert(
            self.ticket,
            Active {
                sequence: 0,
                version: version.into(),
                target,
                root,
                claimed,
                show_claimed: false,
                write_blocked,
            },
        );
        self.ticket
    }
}

fn close_directory(data: &Path) -> Result<File, Fault> {
    super::open_directory(&data.canonicalize().map_err(disk_fault)?).map_err(unavailable)
}

#[derive(Default)]
struct ClosePending {
    ids: BTreeSet<String>,
    // Older versions used an empty marker without identifying the draft.
    legacy: bool,
}

impl ClosePending {
    fn read(data: &Path) -> Result<Self, Fault> {
        let dir = close_directory(data)?;
        let file = match fs::openat(
            &dir,
            CLOSE_PENDING,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
            Mode::empty(),
        ) {
            Ok(file) => private_file(File::from(file))?,
            Err(rustix::io::Errno::NOENT) => return Ok(Self::default()),
            Err(error) => return Err(disk_fault(error)),
        };
        let max = (COUNT_LIMIT + 1) * 65;
        let mut text = String::new();
        file.take(max as u64 + 1)
            .read_to_string(&mut text)
            .map_err(disk_fault)?;
        if text.len() > max || text.lines().any(|line| line != "?" && !is_id(line)) {
            return Err(Code::DraftUnavailable.into());
        }
        Ok(Self {
            legacy: text.is_empty() || text.lines().any(|line| line == "?"),
            ids: text
                .lines()
                .filter(|line| is_id(line))
                .map(str::to_owned)
                .collect(),
        })
    }

    fn unresolved(&self) -> bool {
        self.legacy || !self.ids.is_empty()
    }

    fn write(&self, data: &Path) -> Result<(), Fault> {
        if !self.unresolved() {
            return clear_close(data);
        }
        let dir = close_directory(data)?;
        let mut pending = tempfile::NamedTempFile::new_in(data).map_err(disk_fault)?;
        if self.legacy {
            writeln!(pending, "?").map_err(disk_fault)?;
        }
        for id in &self.ids {
            writeln!(pending, "{id}").map_err(disk_fault)?;
        }
        pending.as_file().sync_all().map_err(disk_fault)?;
        pending
            .persist(data.join(CLOSE_PENDING))
            .map_err(|error| disk_fault(error.error))?;
        dir.sync_all().map_err(disk_fault)
    }

    fn remove(data: &Path, id: &str) -> Result<(), Fault> {
        let mut pending = Self::read(data)?;
        if pending.ids.remove(id) {
            pending.write(data)?;
        }
        Ok(())
    }

    fn prune(data: &Path, ids: &[String], store: &Store) -> Result<bool, Fault> {
        let mut pending = Self::read(data)?;
        let before = (pending.legacy, pending.ids.len());
        pending.legacy &= !ids.is_empty();
        pending.ids.retain(|id| ids.contains(id));
        if before != (pending.legacy, pending.ids.len()) {
            store.sync()?;
            pending.write(data)?;
        }
        Ok(pending.unresolved())
    }
}

fn clear_close(data: &Path) -> Result<(), Fault> {
    let dir = close_directory(data)?;
    match fs::unlinkat(&dir, CLOSE_PENDING, AtFlags::empty()) {
        Ok(()) => dir.sync_all().map_err(disk_fault),
        Err(rustix::io::Errno::NOENT) => Ok(()),
        Err(error) => Err(disk_fault(error)),
    }
}

impl Active {
    fn owns(&self, id: &str, revision: &str) -> bool {
        self.claimed.as_deref() == Some(revision) && self.target.id() == id
    }

    fn clear(&mut self, data: &Path) -> Result<(), Fault> {
        let Some(revision) = &self.claimed else {
            return Ok(());
        };
        let id = self.target.id();
        if let Some(store) = Store::open(data, false, Some(self.root))? {
            if store
                .read(&id)?
                .is_some_and(|record| record.checksum == *revision)
            {
                store.remove(&id)?;
                self.claimed = None;
                #[cfg(test)]
                if tests::FAIL_CLEAR_SYNC.take() {
                    return Err(Code::Disk.into());
                }
                store.sync()?;
            }
        }
        self.claimed = None;
        Ok(())
    }
}

struct Store {
    dir: recovery::Locked,
    path: PathBuf,
}

#[derive(Debug)]
enum ReadFailure {
    Damaged,
    Unavailable(Fault),
}

impl From<Fault> for ReadFailure {
    fn from(fault: Fault) -> Self {
        Self::Unavailable(fault)
    }
}

impl From<ReadFailure> for Fault {
    fn from(failure: ReadFailure) -> Self {
        match failure {
            ReadFailure::Damaged => Code::DraftUnavailable.into(),
            ReadFailure::Unavailable(fault) => fault,
        }
    }
}

impl Store {
    fn open(data: &Path, create: bool, root: Option<(u64, u64)>) -> Result<Option<Self>, Fault> {
        let base_path = data.canonicalize().map_err(disk_fault)?;
        let base = File::from(fs::open(&base_path, DIRECTORY, Mode::empty()).map_err(disk_fault)?);
        let outside = |dir: &File| -> Result<(), Fault> {
            if let Some(root) = root {
                if recovery::inside(dir, root).map_err(unavailable)? {
                    return Err(Code::DraftUnavailable.into());
                }
            }
            Ok(())
        };
        outside(&base)?;
        if create || root.is_some() {
            outside_git(&base)?;
        }
        if create {
            match fs::mkdirat(&base, FOLDER, Mode::RWXU) {
                Ok(()) => base.sync_all().map_err(disk_fault)?,
                Err(rustix::io::Errno::EXIST) => (),
                Err(error) => return Err(disk_fault(error)),
            }
        }
        let dir = match fs::openat(&base, FOLDER, DIRECTORY, Mode::empty()) {
            Ok(dir) => recovery::check_private(File::from(dir)).map_err(unavailable)?,
            Err(rustix::io::Errno::NOENT) => return Ok(None),
            Err(error) => return Err(disk_fault(error)),
        };
        outside(&dir)?;
        outside_git(&dir)?;
        let store = Self {
            dir: recovery::Locked::now(dir).map_err(disk_fault)?,
            path: base_path.join(FOLDER),
        };
        store.recover_pending();
        Ok(Some(store))
    }

    fn ids(&self) -> Result<Vec<String>, Fault> {
        let mut ids = Vec::new();
        for entry in Dir::read_from(&self.dir).map_err(disk_fault)? {
            let entry = entry.map_err(disk_fault)?;
            if let Ok(name) = entry.file_name().to_str() {
                if is_id(name) {
                    ids.push(name.to_owned());
                    if ids.len() > COUNT_LIMIT {
                        return Err(Code::DraftLimit.into());
                    }
                }
            }
        }
        Ok(ids)
    }

    fn read(&self, id: &str) -> Result<Option<Envelope>, ReadFailure> {
        if !is_id(id) {
            return Err(Fault::from(Code::DraftChanged).into());
        }
        let envelope = self.read_entry(id)?;
        if envelope
            .as_ref()
            .is_some_and(|entry| entry.record.target.id() != id)
        {
            return Err(Fault::from(Code::DraftUnavailable).into());
        }
        Ok(envelope)
    }

    fn read_entry(&self, name: &str) -> Result<Option<Envelope>, ReadFailure> {
        let Some(bytes) = read_bytes(&self.dir, name)? else {
            return Ok(None);
        };
        // Check the version independently of the body, which can change in a later format.
        #[derive(Deserialize)]
        struct Header {
            schema: u64,
        }
        let header: Header = serde_json::from_slice(&bytes).map_err(|error| {
            if error.is_syntax() || error.is_eof() {
                ReadFailure::Damaged
            } else {
                ReadFailure::Unavailable(Code::DraftUnavailable.into())
            }
        })?;
        if header.schema > u64::from(SCHEMA) {
            return Err(Fault::from(Code::DraftNewer).into());
        }
        if header.schema != u64::from(SCHEMA) {
            return Err(Fault::from(Code::DraftUnavailable).into());
        }
        let envelope: Envelope =
            serde_json::from_slice(&bytes).map_err(|_| ReadFailure::Damaged)?;
        if Envelope::checksum(&envelope.record, envelope.previous.as_deref())? != envelope.checksum
            || validate_text(&envelope.record.text).is_err()
            || line_separator(&envelope.record.text).is_none()
        {
            return Err(ReadFailure::Damaged);
        }
        Ok(Some(envelope))
    }

    fn unchecked_target(&self, id: &str) -> Option<Target> {
        #[derive(Deserialize)]
        struct WithTarget {
            record: TargetOnly,
        }
        #[derive(Deserialize)]
        struct TargetOnly {
            target: Target,
        }
        let bytes = read_bytes(&self.dir, id).ok()??;
        let target = serde_json::from_slice::<WithTarget>(&bytes)
            .ok()?
            .record
            .target;
        (target.id() == id
            && target.original.is_absolute()
            && target.original.ends_with(&target.path))
        .then_some(target)
    }

    fn quarantine(&self, id: &str, target: &Target) -> Result<File, Fault> {
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let bytes = serde_json::to_vec(target).map_err(unavailable)?;
        for _ in 0..64 {
            let name = format!(
                "{DAMAGED}{id}-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            );
            match fs::mkdirat(&self.dir, name.as_str(), Mode::RWXU) {
                Ok(()) => (),
                Err(rustix::io::Errno::EXIST) => continue,
                Err(error) => return Err(disk_fault(error)),
            }
            let folder = fs::openat(&self.dir, name.as_str(), DIRECTORY, Mode::empty())
                .map_err(disk_fault)?;
            let folder = recovery::check_private(File::from(folder)).map_err(unavailable)?;
            let publish = (|| {
                let mut metadata = File::from(
                    fs::openat(
                        &folder,
                        "target.json",
                        OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC,
                        Mode::RUSR | Mode::WUSR,
                    )
                    .map_err(disk_fault)?,
                );
                metadata.write_all(&bytes).map_err(disk_fault)?;
                metadata.sync_all().map_err(disk_fault)?;
                folder.sync_all().map_err(disk_fault)?;
                self.sync()?;
                fs::renameat(&self.dir, id, &folder, "draft").map_err(disk_fault)
            })();
            if publish.is_err() {
                let _ = fs::unlinkat(&folder, "target.json", AtFlags::empty());
                let _ = fs::unlinkat(&self.dir, name.as_str(), AtFlags::REMOVEDIR);
            }
            return publish.map(|()| folder);
        }
        Err(Code::DraftUnavailable.into())
    }

    fn list_quarantine(&self, paths: &mut Vec<Damaged>) -> Result<bool, Fault> {
        let mut unreadable = false;
        for entry in Dir::read_from(&self.dir).map_err(disk_fault)? {
            let entry = entry.map_err(disk_fault)?;
            let Ok(name) = entry.file_name().to_str() else {
                continue;
            };
            let Some((id, _)) = name
                .strip_prefix(DAMAGED)
                .and_then(|name| name.split_once('-'))
            else {
                continue;
            };
            if !is_id(id) {
                continue;
            }
            let Ok(folder) = fs::openat(&self.dir, name, DIRECTORY, Mode::empty())
                .map(File::from)
                .map_err(Fault::from)
                .and_then(recovery::check_private)
            else {
                continue;
            };
            let Ok(stat) = fs::statat(&folder, "draft", AtFlags::SYMLINK_NOFOLLOW) else {
                continue;
            };
            unreadable = true;
            let Ok(Some(bytes)) = read_bytes(&folder, "target.json") else {
                continue;
            };
            let Ok(target) = serde_json::from_slice::<Target>(&bytes) else {
                continue;
            };
            if target.id() == id {
                let archive = (fs::FileType::from_raw_mode(stat.st_mode)
                    == fs::FileType::RegularFile)
                    .then(|| self.path.join(name).join("draft"));
                paths.push(Damaged {
                    original: target.original,
                    archive,
                });
            }
        }
        Ok(unreadable)
    }

    fn recover_pending(&self) {
        if let Ok(Some(id)) = self.pending_to_restore() {
            if fs::renameat(&self.dir, PENDING, &self.dir, id).is_ok() {
                let _ = self.sync();
            }
        }
    }

    fn pending_to_restore(&self) -> Result<Option<String>, Fault> {
        // A process can stop after the last byte reached the kernel but before the rename.
        // Only publish a complete record based on the exact checkpoint still on disk.
        let pending = match self.read_entry(PENDING) {
            Ok(Some(pending)) => pending,
            Ok(None) | Err(ReadFailure::Damaged) => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        let id = pending.record.target.id();
        let current = self.read(&id)?;
        if pending.previous.as_deref() != current.as_ref().map(|entry| entry.checksum.as_str()) {
            return Ok(None);
        }
        if current.is_none() && self.ids()?.len() >= COUNT_LIMIT {
            return Err(Code::DraftLimit.into());
        }
        Ok(Some(id))
    }

    fn checked(&self, id: &str, revision: &str) -> Result<Envelope, Fault> {
        self.read(id)?
            .filter(|record| record.checksum == revision)
            .ok_or_else(|| Code::DraftChanged.into())
    }

    fn publish(
        &self,
        id: &str,
        bytes: &[u8],
        write: impl FnOnce(&mut File, &[u8]) -> std::io::Result<()>,
    ) -> Result<(), Fault> {
        // One private scratch name, reused after an interrupted process. The last committed record
        // stays in place through serialization, a partial write, or a failed file sync.
        if self.pending_to_restore()?.is_some() {
            return Err(Code::DraftUnavailable.into());
        }
        self.remove(PENDING)?;
        let file = fs::openat(
            &self.dir,
            PENDING,
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC,
            Mode::RUSR | Mode::WUSR,
        )
        .map_err(disk_fault)?;
        let publish = (|| {
            let mut file = private_file(File::from(file))?;
            write(&mut file, bytes).map_err(disk_fault)?;
            file.sync_all().map_err(disk_fault)?;
            fs::renameat(&self.dir, PENDING, &self.dir, id).map_err(disk_fault)
        })();
        if publish.is_err() {
            let _ = self.remove(PENDING);
        }
        publish
    }

    fn remove(&self, id: &str) -> Result<(), Fault> {
        match fs::unlinkat(&self.dir, id, AtFlags::empty()) {
            Ok(()) | Err(rustix::io::Errno::NOENT) => Ok(()),
            Err(error) => Err(disk_fault(error)),
        }
    }

    fn sync(&self) -> Result<(), Fault> {
        self.dir.sync_all().map_err(disk_fault)
    }
}

fn read_bytes(dir: &File, name: &str) -> Result<Option<Vec<u8>>, Fault> {
    let file = match fs::openat(
        dir,
        name,
        OFlags::RDONLY | OFlags::NONBLOCK | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    ) {
        Ok(file) => private_file(File::from(file))?,
        Err(rustix::io::Errno::NOENT) => return Ok(None),
        Err(error) => return Err(disk_fault(error)),
    };
    let mut bytes = Vec::new();
    file.take(RECORD_LIMIT as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(disk_fault)?;
    if bytes.len() > RECORD_LIMIT {
        return Err(Code::DraftUnavailable.into());
    }
    Ok(Some(bytes))
}

fn outside_git(base: &File) -> Result<(), Fault> {
    let mut folder = base.try_clone().map_err(disk_fault)?;
    for _ in 0..1024 {
        match fs::statat(&folder, ".git", AtFlags::SYMLINK_NOFOLLOW) {
            Err(rustix::io::Errno::NOENT) => (),
            _ => return Err(Code::DraftUnavailable.into()),
        }
        let current = identity(&folder.metadata().map_err(disk_fault)?);
        folder =
            File::from(fs::openat(&folder, "..", DIRECTORY, Mode::empty()).map_err(disk_fault)?);
        if current == identity(&folder.metadata().map_err(disk_fault)?) {
            return Ok(());
        }
    }
    Err(Code::DraftUnavailable.into())
}

fn private_file(file: File) -> Result<File, Fault> {
    let metadata = file.metadata().map_err(disk_fault)?;
    if !metadata.is_file() || metadata.nlink() != 1 || metadata.len() > RECORD_LIMIT as u64 {
        return Err(Code::DraftUnavailable.into());
    }
    recovery::check_private(file).map_err(unavailable)
}

fn is_id(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn digest(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn unavailable<T>(_: T) -> Fault {
    Code::DraftUnavailable.into()
}

fn disk_fault(error: impl Into<std::io::Error>) -> Fault {
    match error.into().raw_os_error() {
        Some(libc::ENOSPC | libc::EDQUOT) => Code::DiskFull.into(),
        _ => Code::DraftUnavailable.into(),
    }
}

#[cfg(test)]
mod tests;
