//! Conversation IDs observed in Claude PTYs owned by Mossband.

use crate::{
    conversation::{self, Offer, Thread},
    fault::{Code, Fault},
    record_file,
    workspace::{Workspace, Worktree},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashSet},
    io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

const FILE: &str = "claude-conversations.json";
const LOCK: &str = "claude-conversations.lock";
const HISTORY_LIMIT: usize = 32;

pub fn new_id() -> io::Result<Thread> {
    let mut bytes = [0_u8; 16];
    random_bytes(&mut bytes)?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let digits: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    let uuid = [0..8, 8..12, 12..16, 16..20, 20..32]
        .map(|part| &digits[part])
        .join("-");
    Ok(Thread::parse(&uuid).expect("formatted UUID"))
}

#[cfg(unix)]
fn random_bytes(bytes: &mut [u8; 16]) -> io::Result<()> {
    // SAFETY: getentropy fills only the specified 16 writable bytes.
    if unsafe { libc::getentropy(bytes.as_mut_ptr().cast(), bytes.len()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(windows)]
fn random_bytes(bytes: &mut [u8; 16]) -> io::Result<()> {
    use windows_sys::Win32::Foundation::HANDLE;

    #[link(name = "bcrypt")]
    extern "system" {
        fn BCryptGenRandom(algorithm: HANDLE, bytes: *mut u8, len: u32, flags: u32) -> i32;
    }

    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 2;
    // SAFETY: the system generator takes a null handle and fills the 16 writable bytes.
    let status = unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            bytes.as_mut_ptr(),
            bytes.len() as u32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status < 0 {
        return Err(io::Error::other(format!(
            "system random generator failed ({status:#x})"
        )));
    }
    Ok(())
}

#[derive(Default, Deserialize, Serialize)]
struct Records {
    checkouts: BTreeMap<String, Checkout>,
}

#[derive(Default, Deserialize, Serialize)]
struct Checkout {
    folder: Option<u64>,
    last: Option<Thread>,
    known: Vec<Thread>,
}

pub struct Record {
    data: PathBuf,
    checkout: String,
    folder: Option<u64>,
    tree: Worktree,
    store: Store,
}

#[derive(Clone, Default)]
pub struct Store(Arc<Mutex<BTreeMap<String, Change>>>);

#[derive(Clone, Copy)]
enum Change {
    Remember(Thread),
    Unsure,
}

impl Store {
    pub fn record(&self, data: &Path, tree: &Worktree) -> Result<Record, Fault> {
        tree.verify()?;
        Ok(Record {
            data: data.to_owned(),
            checkout: tree.checkout()?,
            folder: tree.path.to_str().map(conversation::number),
            tree: tree.clone(),
            store: self.clone(),
        })
    }

    // Like the Codex record, explicit worktree removal also drops the remembered conversation.
    pub fn forget(&self, data: &Path, checkout: &str) -> Result<(), Fault> {
        let mut pending = self.0.lock().map_err(|_| Code::ConversationNotSaved)?;
        pending.remove(checkout);
        if !read(data)?.checkouts.contains_key(checkout) {
            return Ok(());
        }
        let _lock = Workspace::new(data.to_owned(), Default::default()).try_lock(LOCK)?;
        let mut records = read(data)?;
        if records.checkouts.remove(checkout).is_some() {
            write(data, &records)?;
        }
        Ok(())
    }
}

fn read(data: &Path) -> Result<Records, Fault> {
    let record =
        record_file::read::<Records>(&data.join(FILE)).map_err(|_| Code::ConversationUnsure)?;
    if record.newer() {
        return Err(Code::ConversationUnsure.into());
    }
    Ok(record.content)
}

fn write(data: &Path, records: &Records) -> Result<(), Fault> {
    record_file::store(&data.join(FILE), records)
        .map_err(|error| Fault::said(Code::ConversationNotSaved, error))
}

impl Record {
    #[cfg(test)]
    pub fn new(data: &Path, tree: &Worktree) -> Result<Self, Fault> {
        Store::default().record(data, tree)
    }

    pub fn offer(&self) -> Offer {
        match self.last() {
            Ok(Some(_)) => Offer::Ready,
            Ok(None) => Offer::None,
            Err(fault) if fault.code == Code::ConversationNotSaved => Offer::Unwritten,
            Err(_) => Offer::Unsure,
        }
    }

    pub fn last(&self) -> Result<Option<Thread>, Fault> {
        self.tree.verify()?;
        let mut pending = self
            .store
            .0
            .lock()
            .map_err(|_| Code::ConversationNotSaved)?;
        if let Some(&change) = pending.get(&self.checkout) {
            self.update(change)
                .map_err(|_| Code::ConversationNotSaved)?;
            pending.remove(&self.checkout);
        }
        let records = read(&self.data)?;
        let Some(checkout) = records.checkouts.get(&self.checkout) else {
            if !self.tree.is_secondary_session()
                && self.folder.is_some()
                && records
                    .checkouts
                    .values()
                    .any(|entry| entry.folder == self.folder)
            {
                return Err(Code::ConversationUnsure.into());
            }
            return Ok(None);
        };
        match checkout.last {
            Some(last)
                if checkout.known.last() == Some(&last) && records.owns(&self.checkout, last) =>
            {
                Ok(Some(last))
            }
            None if checkout.known.is_empty() => Ok(None),
            _ => Err(Code::ConversationUnsure.into()),
        }
    }

    pub fn knows(&self, id: Thread) -> bool {
        self.tree.verify().is_ok()
            && read(&self.data).is_ok_and(|records| records.owns(&self.checkout, id))
    }

    pub fn unsure(&self) -> Result<(), Fault> {
        self.publish(Change::Unsure)
    }

    pub fn remember(&self, id: Thread) -> Result<(), Fault> {
        self.publish(Change::Remember(id))
    }

    fn publish(&self, change: Change) -> Result<(), Fault> {
        let mut pending = self
            .store
            .0
            .lock()
            .map_err(|_| Code::ConversationNotSaved)?;
        pending.insert(self.checkout.clone(), change);
        self.update(change)?;
        pending.remove(&self.checkout);
        Ok(())
    }

    fn update(&self, change: Change) -> Result<(), Fault> {
        let workspace = Workspace::new(self.data.clone(), Default::default());
        let _lock = workspace.try_lock(LOCK)?;
        self.tree.verify()?;
        let mut records = read(&self.data)?;
        let mut checkout = records.checkouts.remove(&self.checkout).unwrap_or_default();
        match change {
            Change::Unsure => {
                if checkout.last.take().is_none() {
                    return Ok(());
                }
            }
            Change::Remember(id) => {
                if records
                    .checkouts
                    .values()
                    .any(|entry| entry.known.contains(&id))
                {
                    return Err(Code::ConversationUnsure.into());
                }
                if checkout.last == Some(id)
                    && checkout.known.last() == Some(&id)
                    && checkout.folder == self.folder
                    && checkout.known.len() <= HISTORY_LIMIT
                {
                    return Ok(());
                }
                checkout.known.retain(|old| *old != id);
                checkout.known.push(id);
                checkout
                    .known
                    .drain(..checkout.known.len().saturating_sub(HISTORY_LIMIT));
                checkout.last = Some(id);
                checkout.folder = self.folder;
            }
        }
        records.checkouts.insert(self.checkout.clone(), checkout);
        write(&self.data, &records)
    }
}

impl Records {
    fn owns(&self, checkout: &str, id: Thread) -> bool {
        let mut owners = self
            .checkouts
            .iter()
            .filter(|(_, entry)| entry.known.contains(&id));
        owners.next().is_some_and(|(key, _)| key == checkout) && owners.next().is_none()
    }
}

#[derive(Clone, Default)]
pub struct Claims(Arc<Mutex<HashSet<Thread>>>);

impl Claims {
    pub fn for_terminal(&self) -> TerminalClaims {
        TerminalClaims {
            all: self.clone(),
            held: HashSet::new(),
        }
    }
}

pub struct TerminalClaims {
    all: Claims,
    held: HashSet<Thread>,
}

impl TerminalClaims {
    pub fn take(&mut self, id: Thread) -> Result<(), Fault> {
        if self.held.contains(&id) {
            return Ok(());
        }
        let mut all = self.all.0.lock().map_err(|_| Code::ConversationUnsure)?;
        if !all.insert(id) {
            return Err(Code::ClaudeConversationInUse.into());
        }
        self.held.insert(id);
        Ok(())
    }
}

impl Drop for TerminalClaims {
    fn drop(&mut self) {
        if let Ok(mut all) = self.all.0.lock() {
            all.retain(|id| !self.held.contains(id));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        record_file::published,
        workspace::tests::{fixture_git, Fixture},
    };

    #[test]
    fn rewriting_the_legacy_registry_keeps_the_resume_offer() {
        let fixture = Fixture::new(true);
        let room = fixture.register();
        let workspace = fixture.workspace();
        let tree = workspace.resolve(&room.id).unwrap();
        let record = Record::new(workspace.data(), &tree).unwrap();
        let id = new_id().unwrap();
        let projects = workspace.data().join("projects.json");
        let before = std::fs::read(&projects).unwrap();
        record.remember(id).unwrap();
        assert_eq!(std::fs::read(&projects).unwrap(), before);
        assert!(!workspace.data().join("conversations.json").exists());
        assert!(!workspace.data().join("worktree-agents.json").exists());

        let mut old = published::read::<Vec<published::Project>>(&projects).unwrap();
        old[0].name = "Renamed by an older Mossband".into();
        published::store(&projects, &old).unwrap();
        let reopened = fixture.workspace();
        let restored = reopened.resolve(&room.id).unwrap();
        assert_eq!(
            Record::new(reopened.data(), &restored)
                .unwrap()
                .last()
                .unwrap(),
            Some(id)
        );
    }

    #[test]
    fn same_path_replacement_and_other_checkout_have_no_offer() {
        let fixture = Fixture::new(true);
        let main = fixture.register();
        let workspace = fixture.workspace();
        let room = workspace.create(&main.id, "recorded").unwrap();
        let tree = workspace.resolve(&room.id).unwrap();
        let record = Record::new(workspace.data(), &tree).unwrap();
        let saved = new_id().unwrap();
        record.remember(saved).unwrap();
        let main = workspace.resolve(&main.id).unwrap();
        assert!(matches!(
            Record::new(workspace.data(), &main).unwrap().offer(),
            Offer::None
        ));
        let moved = tree.path.with_file_name("moved");
        let old = tree.path.to_str().unwrap();
        let new = moved.to_str().unwrap();
        fixture_git(&fixture.repo, &["worktree", "move", old, new]);
        fixture_git(
            &fixture.repo,
            &["worktree", "add", "-b", "replacement", old],
        );
        assert!(record.last().is_err());
        let rooms = workspace.snapshot(true).unwrap().rooms;
        let record_at = |path: &Path| {
            let room = rooms.iter().find(|room| room.path == path).unwrap();
            Record::new(workspace.data(), &workspace.resolve(&room.id).unwrap()).unwrap()
        };
        assert_eq!(record_at(&moved).last().unwrap(), Some(saved));
        assert!(matches!(record_at(&tree.path).offer(), Offer::Unsure));
    }

    #[test]
    fn unreadable_and_newer_records_never_get_replaced() {
        let fixture = Fixture::new(true);
        let room = fixture.register();
        let workspace = fixture.workspace();
        let tree = workspace.resolve(&room.id).unwrap();
        let path = workspace.data().join(FILE);
        for bytes in [
            r#"{"checkouts":"broken"}"#,
            r#"{"format":99,"checkouts":{}}"#,
        ] {
            let record = Record::new(workspace.data(), &tree).unwrap();
            std::fs::write(&path, bytes).unwrap();
            assert!(matches!(record.offer(), Offer::Unsure));
            assert!(record.remember(new_id().unwrap()).is_err());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), bytes);
        }
    }

    #[test]
    fn a_failed_save_withholds_resume_and_retries_the_latest_observation() {
        let fixture = Fixture::new(true);
        let room = fixture.register();
        let workspace = fixture.workspace();
        let tree = workspace.resolve(&room.id).unwrap();
        let store = Store::default();
        let record = store.record(workspace.data(), &tree).unwrap();
        let previous = new_id().unwrap();
        record.remember(previous).unwrap();
        let held = workspace.try_lock(LOCK).unwrap();
        let latest = new_id().unwrap();
        assert!(record.remember(new_id().unwrap()).is_err());
        assert!(record.remember(latest).is_err());
        let reopened = store.record(workspace.data(), &tree).unwrap();
        assert!(matches!(reopened.offer(), Offer::Unwritten));
        assert_eq!(
            reopened.last().unwrap_err().code,
            Code::ConversationNotSaved
        );
        assert_eq!(
            Record::new(workspace.data(), &tree)
                .unwrap()
                .last()
                .unwrap(),
            Some(previous)
        );
        drop(held);
        assert!(matches!(reopened.offer(), Offer::Ready));
        assert_eq!(reopened.last().unwrap(), Some(latest));
    }

    #[test]
    fn history_keeps_recent_ids_and_explicit_removal_forgets_the_checkout() {
        let fixture = Fixture::new(true);
        let room = fixture.register();
        let workspace = fixture.workspace();
        let tree = workspace.resolve(&room.id).unwrap();
        let store = Store::default();
        let record = store.record(workspace.data(), &tree).unwrap();
        let ids: Vec<_> = (0..HISTORY_LIMIT + 2).map(|_| new_id().unwrap()).collect();
        for &id in &ids {
            record.remember(id).unwrap();
        }
        assert!(!record.knows(ids[0]));
        assert!(!record.knows(ids[1]));
        assert_eq!(record.last().unwrap(), ids.last().copied());
        record.remember(ids[2]).unwrap();
        record.remember(new_id().unwrap()).unwrap();
        assert!(record.knows(ids[2]));
        assert!(!record.knows(ids[3]));
        store
            .forget(workspace.data(), &tree.checkout().unwrap())
            .unwrap();
        assert!(matches!(record.offer(), Offer::None));
        assert!(!record.knows(ids[2]));
    }

    #[test]
    fn two_concurrent_starts_cannot_claim_one_source() {
        let shared = Claims::default();
        let id = new_id().unwrap();
        let reached = std::sync::Barrier::new(2);
        let release = std::sync::Barrier::new(2);
        let result = std::thread::scope(|threads| {
            let take = || {
                let mut terminal = shared.for_terminal();
                reached.wait();
                let result = terminal.take(id);
                release.wait();
                result
            };
            let one = threads.spawn(take);
            let two = threads.spawn(take);
            [one.join().unwrap(), two.join().unwrap()]
        });
        assert_eq!(result.iter().filter(|value| value.is_ok()).count(), 1);
        assert!(shared.for_terminal().take(id).is_ok());
    }

    #[test]
    fn a_conflicting_history_tail_withholds_resume_until_a_new_observation() {
        let fixture = crate::workspace::tests::Fixture::new(true);
        let room = fixture.register();
        let workspace = fixture.workspace();
        let tree = workspace.resolve(&room.id).unwrap();
        let record = Record::new(workspace.data(), &tree).unwrap();
        let older = new_id().unwrap();
        record.remember(older).unwrap();
        record.remember(new_id().unwrap()).unwrap();
        let mut damaged = read(workspace.data()).unwrap();
        damaged
            .checkouts
            .get_mut(&tree.checkout().unwrap())
            .unwrap()
            .last = Some(older);
        write(workspace.data(), &damaged).unwrap();
        assert!(matches!(record.offer(), Offer::Unsure));
        record.remember(older).unwrap();
        assert_eq!(record.last().unwrap(), Some(older));
    }
}
