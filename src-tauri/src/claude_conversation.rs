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

pub fn new_id() -> io::Result<Thread> {
    let mut bytes = [0_u8; 16];
    if unsafe { libc::getentropy(bytes.as_mut_ptr().cast(), bytes.len()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let digits: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    let uuid = [0..8, 8..12, 12..16, 16..20, 20..32]
        .map(|part| &digits[part])
        .join("-");
    Ok(Thread::parse(&uuid).expect("formatted UUID"))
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
}

impl Record {
    pub fn new(data: &Path, tree: &Worktree) -> Result<Self, Fault> {
        tree.verify()?;
        Ok(Self {
            data: data.to_owned(),
            checkout: tree.checkout()?,
            folder: tree.path.to_str().map(conversation::number),
            tree: tree.clone(),
        })
    }

    fn read(&self) -> Result<Records, Fault> {
        let record = record_file::read::<Records>(&self.data.join(FILE))
            .map_err(|_| Code::ConversationUnsure)?;
        if record.newer() {
            return Err(Code::ConversationUnsure.into());
        }
        Ok(record.content)
    }

    pub fn offer(&self) -> Offer {
        match self.last() {
            Ok(Some(_)) => Offer::Ready,
            Ok(None) => Offer::None,
            Err(_) => Offer::Unsure,
        }
    }

    pub fn last(&self) -> Result<Option<Thread>, Fault> {
        self.tree.verify()?;
        let records = self.read()?;
        let Some(checkout) = records.checkouts.get(&self.checkout) else {
            if self.folder.is_some()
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
            Some(last) if records.owns(&self.checkout, last) => Ok(Some(last)),
            None if checkout.known.is_empty() => Ok(None),
            _ => Err(Code::ConversationUnsure.into()),
        }
    }

    pub fn knows(&self, id: Thread) -> bool {
        self.tree.verify().is_ok()
            && self
                .read()
                .is_ok_and(|records| records.owns(&self.checkout, id))
    }

    pub fn unsure(&self) -> Result<(), Fault> {
        self.update(|checkout, _| checkout.last.take().is_some())
    }

    pub fn remember(&self, id: Thread) -> Result<(), Fault> {
        self.update(|checkout, owned_elsewhere| {
            if owned_elsewhere(id) || (checkout.last == Some(id) && checkout.folder == self.folder)
            {
                return false;
            }
            if !checkout.known.contains(&id) {
                checkout.known.push(id);
            }
            checkout.last = Some(id);
            checkout.folder = self.folder;
            true
        })
    }

    fn update(
        &self,
        change: impl FnOnce(&mut Checkout, &dyn Fn(Thread) -> bool) -> bool,
    ) -> Result<(), Fault> {
        let workspace = Workspace::new(self.data.clone(), Default::default());
        let _lock = workspace.lock("claude-conversations.lock")?;
        self.tree.verify()?;
        let mut records = self.read()?;
        let mut checkout = records.checkouts.remove(&self.checkout).unwrap_or_default();
        let owned_elsewhere = |id| {
            records
                .checkouts
                .values()
                .any(|entry| entry.known.contains(&id))
        };
        if !change(&mut checkout, &owned_elsewhere) {
            return Ok(());
        }
        records.checkouts.insert(self.checkout.clone(), checkout);
        record_file::store(&self.data.join(FILE), &records)
            .map_err(|error| Fault::said(Code::ConversationNotSaved, error))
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
        let record = Record::new(workspace.data(), &tree).unwrap();
        let path = workspace.data().join(FILE);
        for bytes in [
            r#"{"checkouts":"broken"}"#,
            r#"{"format":99,"checkouts":{}}"#,
        ] {
            std::fs::write(&path, bytes).unwrap();
            assert!(matches!(record.offer(), Offer::Unsure));
            assert!(record.remember(new_id().unwrap()).is_err());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), bytes);
        }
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
}
