pub mod changes;
mod hook_output;
pub mod push;
mod removal;

use crate::{
    child::MAX_OUTPUT,
    fault::{Code, Fault},
    record_file::{self, Record},
};
pub use removal::{counted, Removal};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use sha2::{Digest, Sha256};
#[cfg(target_os = "macos")]
use std::collections::HashSet;
use std::{
    collections::HashMap,
    fs::{self, File, Metadata, OpenOptions},
    io::Read,
    path::{Path, PathBuf},
    process::Command,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex, PoisonError,
    },
    thread,
    time::{Duration, UNIX_EPOCH},
};

#[cfg(windows)]
use crate::{file_lock, held_folder};
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;

const CHANGED: Code = Code::WorktreeChanged;
const MAX_POINTER: u64 = 8192;
const MAX_CONFIG: u64 = 1024 * 1024;

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Identity {
    device: u64,
    inode: u64,
    created: Option<u128>,
}

fn created_at(metadata: &Metadata) -> Option<u128> {
    metadata
        .created()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|age| age.as_nanos())
}

#[cfg(unix)]
impl Identity {
    fn of(metadata: &Metadata) -> Self {
        Self {
            device: metadata.dev(),
            inode: metadata.ino(),
            created: created_at(metadata),
        }
    }

    /// Of what the path leads to now.
    fn at(path: &Path) -> Option<Self> {
        fs::metadata(path).ok().map(|of| Self::of(&of))
    }
}

/// Both halves, or none: without either a folder made anew could pass for the old one. A file
/// system that has no number for a file gives 0 or all ones.
#[cfg(any(windows, test))]
fn full_identity((device, inode): (u64, u64), created: Option<u128>) -> Option<Identity> {
    (inode != 0 && inode != u64::MAX && created.is_some()).then_some(Identity {
        device,
        inode,
        created,
    })
}

#[cfg(windows)]
impl Identity {
    fn of_open(file: &File) -> Result<Self, Fault> {
        let stat = held_folder::stat_open(file).map_err(|_| CHANGED)?;
        let metadata = file.metadata().map_err(|_| CHANGED)?;
        full_identity(stat.identity, created_at(&metadata))
            .ok_or_else(|| Code::FileIdentityUnsupported.into())
    }

    /// Of the folder that the path leads to now.
    fn at(path: &Path) -> Option<Self> {
        let folder = held_folder::open(&fs::canonicalize(path).ok()?).ok()?;
        Self::of_open(&folder).ok()
    }
}

/// The plain form, `C:\folder`, of a full path on a drive, however Windows or Git writes it. `None`
/// for a network or device path, and for a name that would mean something else in the plain form.
#[cfg(any(windows, test))]
fn drive_path(text: &str) -> Option<String> {
    let text = text.replace('/', "\\");
    let text = text.strip_prefix(r"\\?\").unwrap_or(&text);
    let mut start = text.chars();
    let drive = start.next().filter(char::is_ascii_alphabetic)?;
    if start.next() != Some(':') || start.next() != Some('\\') {
        return None;
    }
    let rest = start.as_str();
    // Windows drops a last dot or space of a plain name, and opens a device for a device name.
    let changes = |part: &str| part.ends_with(['.', ' ']) || device_name(part);
    if rest.split('\\').any(changes) {
        return None;
    }
    Some(format!("{}:\\{rest}", drive.to_ascii_uppercase()))
}

/// As `fs::canonicalize`, in the form that is stored and given to Git.
#[cfg(unix)]
fn canonical(path: &Path) -> std::io::Result<PathBuf> {
    fs::canonicalize(path)
}

#[cfg(windows)]
fn canonical(path: &Path) -> std::io::Result<PathBuf> {
    let found = fs::canonicalize(path)?;
    found
        .to_str()
        .and_then(drive_path)
        .map(PathBuf::from)
        .ok_or_else(|| std::io::ErrorKind::Unsupported.into())
}

/// A path as Git prints it, in the form of `canonical`. One that has no such form stays as it is,
/// and `directory` refuses it.
fn from_git(text: &str) -> PathBuf {
    #[cfg(windows)]
    if let Some(plain) = drive_path(text) {
        return plain.into();
    }
    text.into()
}

/// When the file or what is known about it last changed, to the nanosecond.
#[cfg(unix)]
fn changed_at(_: &Path, metadata: &Metadata) -> Option<(i64, i64)> {
    Some((metadata.ctime(), metadata.ctime_nsec()))
}

#[cfg(windows)]
fn changed_at(path: &Path, _: &Metadata) -> Option<(i64, i64)> {
    let folder = held_folder::open(path.parent()?).ok()?;
    let found = held_folder::stat(&folder, path.file_name()?).ok()?;
    Some(found.changed)
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Folder {
    id: String,
    path: PathBuf,
    identity: Identity,
}

impl Folder {
    fn verify(&self) -> Result<(), Fault> {
        if directory(&self.path).is_ok_and(|(path, id)| path == self.path && id == self.identity) {
            return Ok(());
        }
        Err(match fs::symlink_metadata(&self.path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Code::FolderMissing,
            Ok(_) => Code::FolderReplaced,
            Err(_) => Code::FolderUnreadable,
        }
        .into())
    }
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct Project {
    id: String,
    name: String,
    git_dir: PathBuf,
    identity: Identity,
    separate_primary: Option<PathBuf>,
    #[serde(skip)]
    folder: Option<Folder>,
}

impl Project {
    fn folder(folder: Folder) -> Self {
        Self {
            id: folder.id.clone(),
            name: label(&folder.path),
            git_dir: PathBuf::new(),
            identity: folder.identity.clone(),
            separate_primary: None,
            folder: Some(folder),
        }
    }

    fn verify(&self) -> Result<(), Fault> {
        match &self.folder {
            Some(folder) => folder.verify(),
            None => self.verify_repository(),
        }
    }

    fn verify_repository(&self) -> Result<(), Fault> {
        if self.git_dir.as_os_str().is_empty() {
            return Err(Code::FolderGitOptional.into());
        }
        if directory(&self.git_dir)
            .is_ok_and(|(path, id)| path == self.git_dir && id == self.identity)
        {
            return Ok(());
        }
        if directory(&self.git_dir).is_ok_and(|(_, id)| id == self.identity) {
            return Err(Code::RepositoryMoved.into());
        }
        Err(match fs::symlink_metadata(&self.git_dir) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Code::RepositoryMissing,
            Ok(_) => Code::RepositoryReplaced,
            Err(_) => Code::RepositoryUnreadable,
        }
        .into())
    }

    fn warning(&self, worktree: Option<String>, fault: Fault) -> Warning {
        Warning {
            project: Some(self.name.clone()),
            worktree,
            fault,
        }
    }

    /// The folder the user knows the repository by.
    fn path(&self) -> &Path {
        if let Some(folder) = &self.folder {
            return &folder.path;
        }
        match (&self.separate_primary, self.git_dir.parent()) {
            (Some(root), _) => root,
            (None, Some(root)) if self.git_dir.ends_with(".git") => root,
            _ => &self.git_dir,
        }
    }

    /// The content of the files that decide which worktrees Git lists and on which branches. It is
    /// compared instead of running Git, so missed events play no part. When something cannot be
    /// read, only Git can tell.
    fn mark(&self) -> Result<Mark, Fault> {
        let mut files = Vec::new();
        let mut read = |path: PathBuf, limit| -> Result<Option<Vec<u8>>, Fault> {
            let mut written = None;
            let bytes = match fs::symlink_metadata(&path) {
                Err(error)
                    if matches!(
                        error.kind(),
                        std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                    ) =>
                {
                    None
                }
                metadata => {
                    // Git may have read a branch that was left again since.
                    written = metadata.ok().and_then(|of| changed_at(&path, &of));
                    Some(small_file(&path, limit)?)
                }
            };
            files.push((path, written, bytes.clone()));
            Ok(bytes)
        };
        let mut common = |folder: &Path| -> Result<(), Fault> {
            read(folder.join("HEAD"), MAX_POINTER)?;
            read(folder.join("config.worktree"), MAX_CONFIG)?;
            read(folder.join("reftable/tables.list"), MAX_CONFIG)?;
            Ok(())
        };
        common(&self.git_dir)?;
        let folder = self.git_dir.join("worktrees");
        let mut names = match fs::read_dir(&folder) {
            Ok(entries) => entries
                .map(|entry| entry.map(|entry| entry.path()))
                .collect::<Result<Vec<_>, _>>()
                .map_err(|_| CHANGED)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => vec![],
            Err(_) => return Err(CHANGED.into()),
        };
        names.sort();
        for admin in &names {
            common(admin)?;
        }
        read(self.git_dir.join("config"), MAX_CONFIG)?;
        // A missing worktree may come back, and a repository without these two is none.
        let folder = |path: &Path| Identity::at(path);
        let mut folders = vec![
            self.path().join(".git").parent().and_then(folder),
            folder(&self.git_dir.join("objects")),
            folder(&self.git_dir.join("refs")),
        ];
        for admin in names {
            if let Some(bytes) = read(admin.join("gitdir"), MAX_POINTER)? {
                let text = std::str::from_utf8(&bytes).map_err(|_| CHANGED)?;
                let marker = admin.join(text.strip_suffix('\n').unwrap_or(text));
                folders.push(marker.parent().and_then(folder));
            }
        }
        Ok(Mark { files, folders })
    }

    /// Asks Git. The answer is final when asking again could only repeat it.
    fn look(&self) -> Result<(Listing, bool), Fault> {
        let mut listing = Listing::default();
        let mut settled = true;
        for entry in self.worktrees()? {
            if entry.primary_unlocated {
                listing
                    .warnings
                    .push(self.warning(None, Code::SeparatePrimaryUnknown.into()));
                continue;
            }
            let name = label(&entry.path);
            let missing = matches!(fs::symlink_metadata(&entry.path),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound);
            match Worktree::inspect(self, entry) {
                Ok(tree) => listing.trees.push(tree),
                // Only Git forgets a worktree, and Mossband does not make it.
                Err(_) if missing => listing
                    .warnings
                    .push(self.warning(Some(name), Code::WorktreeMissing.into())),
                Err(error) => {
                    settled = false;
                    listing.warnings.push(self.warning(Some(name), error));
                }
            }
        }
        Ok((listing, settled))
    }

    fn worktrees(&self) -> Result<Vec<Listed>, Fault> {
        self.verify_repository()?;
        let output = git(
            &self.git_dir,
            &["worktree", "list", "--porcelain", "-z"],
            Duration::from_secs(5),
        )?;
        let text = std::str::from_utf8(&output).map_err(|_| Code::PathUnsupported)?;
        Ok(text
            .split("\0\0")
            .filter_map(|record| {
                let mut fields = record.split('\0');
                let mut path = from_git(fields.next()?.strip_prefix("worktree ")?);
                let mut branch = None;
                let mut head = None;
                let mut available = true;
                let mut bare = false;
                let mut locked = None;
                for field in fields {
                    if let Some(name) = field.strip_prefix("branch refs/heads/") {
                        branch = Some(name.into());
                    } else if let Some(oid) = field.strip_prefix("HEAD ") {
                        head = Some(oid.into());
                    } else if field == "bare" {
                        bare = true;
                    } else if field == "prunable" || field.starts_with("prunable ") {
                        available = false;
                    } else if let Some(reason) = field.strip_prefix("locked") {
                        locked = Some(reason.trim_start().into());
                    }
                }
                // Git reports the separate metadata directory as the primary checkout.
                let separate = path == self.git_dir && !bare;
                if separate {
                    if let Some(root) = &self.separate_primary {
                        path = root.clone();
                    }
                }
                (!bare).then_some(Listed {
                    path,
                    branch,
                    head,
                    available,
                    locked,
                    primary_unlocated: separate && self.separate_primary.is_none(),
                })
            })
            .collect())
    }
}

#[derive(PartialEq)]
struct Mark {
    files: Vec<(PathBuf, Option<(i64, i64)>, Option<Vec<u8>>)>,
    folders: Vec<Option<Identity>>,
}

#[derive(Clone, Default)]
struct Listing {
    trees: Vec<Worktree>,
    warnings: Vec<Warning>,
}

/// What Git last said about a project.
struct Seen {
    /// Which of the looks it was.
    look: usize,
    project: Project,
    /// Nothing when the next request must ask again.
    mark: Option<Mark>,
    answer: Result<Listing, Fault>,
}

#[derive(Default)]
struct Entry {
    /// How many looks have begun.
    looks: AtomicUsize,
    last: Mutex<Option<Seen>>,
}

#[derive(Clone, Default)]
pub struct Known {
    projects: Arc<Mutex<HashMap<String, Arc<Entry>>>>,
    kept_removals: Arc<Mutex<HashMap<PathBuf, Vec<Fault>>>>,
    #[cfg(target_os = "macos")]
    sessions: Arc<Mutex<HashMap<String, Worktree>>>,
}

struct Listed {
    path: PathBuf,
    branch: Option<String>,
    head: Option<String>,
    available: bool,
    /// Why, as far as whoever locked it said.
    locked: Option<String>,
    primary_unlocated: bool,
}

/// The branch and commit shown when the user confirms worktree creation.
#[derive(Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Start {
    branch: Option<String>,
    commit: String,
}

#[derive(Clone)]
struct GitPointer {
    path: PathBuf,
    prefix: &'static [u8],
    target: PathBuf,
}

impl GitPointer {
    fn verify(&self) -> Result<(), Fault> {
        let bytes = small_file(&self.path, MAX_POINTER)?;
        let relative = bytes.strip_prefix(self.prefix).ok_or(CHANGED)?;
        let path = std::str::from_utf8(relative).map_err(|_| CHANGED)?;
        let path = path.strip_suffix('\n').unwrap_or(path);
        let base = self.path.parent().ok_or(CHANGED)?;
        if canonical(&base.join(path)).ok().as_ref() != Some(&self.target) {
            return Err(CHANGED.into());
        }
        Ok(())
    }
}

#[derive(Clone)]
pub struct Worktree {
    pub id: String,
    session_checkout: Option<String>,
    pub path: PathBuf,
    /// Absent when no branch is checked out.
    pub branch: Option<String>,
    project: Project,
    identity: Identity,
    admin: PathBuf,
    admin_identity: Identity,
    pointers: Vec<GitPointer>,
}

#[derive(Default, Deserialize, Serialize)]
struct WorkspaceLabel {
    name: String,
}

impl Worktree {
    fn label_record(&self) -> PathBuf {
        self.admin.join("mossband-workspace.json")
    }

    fn display_name(&self) -> String {
        // This sidecar belongs to the linked checkout and travels with its Git metadata.
        // Older Mossband versions ignore it and continue to use the folder name.
        if self.has_git() && !self.is_main() {
            if let Ok(record) = record_file::read::<WorkspaceLabel>(&self.label_record()) {
                if validate_workspace_name(&record.content.name).is_ok() {
                    return record.content.name;
                }
            }
        }
        label(&self.path)
    }

    fn inspect(project: &Project, listed: Listed) -> Result<Self, Fault> {
        if !listed.available || listed.primary_unlocated {
            return Err(CHANGED.into());
        }
        let (path, identity) = directory(&listed.path)?;
        let (root, common, admin) = git_paths(&path)?;
        if root != path || common != project.git_dir {
            return Err(CHANGED.into());
        }

        Self::with_repository(project, path, identity, admin, listed.branch)
    }

    fn with_repository(
        project: &Project,
        path: PathBuf,
        identity: Identity,
        admin: PathBuf,
        branch: Option<String>,
    ) -> Result<Self, Fault> {
        let common = &project.git_dir;
        let (admin, admin_identity) = directory(&admin)?;
        let marker = path.join(".git");
        let mut pointers = Vec::new();
        if marker != admin {
            pointers.push(GitPointer {
                path: marker.clone(),
                prefix: b"gitdir: ",
                target: admin.clone(),
            });
        }
        if &admin != common {
            // Linked worktrees can store both absolute and relative Git pointers.
            pointers.push(GitPointer {
                path: admin.join("gitdir"),
                prefix: b"",
                target: marker,
            });
            pointers.push(GitPointer {
                path: admin.join("commondir"),
                prefix: b"",
                target: common.clone(),
            });
        }
        let id = match &project.folder {
            Some(folder) if folder.path == path => {
                if identity != folder.identity {
                    return Err(CHANGED.into());
                }
                folder_room_id(project)?
            }
            _ => key(&(&project.id, &path, &identity, &admin, &admin_identity))?,
        };
        let worktree = Self {
            id,
            session_checkout: None,
            path,
            branch,
            project: project.clone(),
            identity,
            admin,
            admin_identity,
            pointers,
        };
        worktree.verify_checkout()?;
        Ok(worktree)
    }

    fn folder(project: &Project, folder: &Folder) -> Result<Self, Fault> {
        Ok(Self {
            id: folder_room_id(project)?,
            session_checkout: None,
            path: folder.path.clone(),
            branch: None,
            project: project.clone(),
            identity: folder.identity.clone(),
            admin: PathBuf::new(),
            admin_identity: folder.identity.clone(),
            pointers: vec![],
        })
    }

    fn primary_folder(&self) -> Option<&Folder> {
        self.project
            .folder
            .as_ref()
            .filter(|folder| folder.path == self.path)
    }

    pub fn has_git(&self) -> bool {
        !self.admin.as_os_str().is_empty() && crate::git_binary::path().is_some()
    }

    pub fn project_id(&self) -> &str {
        &self.project.id
    }

    pub fn for_session(mut self, slot: &str) -> Result<Self, Fault> {
        self.session_checkout = Some(key(&(self.checkout()?, slot))?);
        self.id = format!("{}.{}", self.id, slot);
        Ok(self)
    }

    #[cfg(target_os = "macos")]
    pub fn for_place(&self) -> Self {
        let mut place = self.clone();
        place.id = self.place_id().to_owned();
        place.session_checkout = None;
        place
    }

    pub fn place_id(&self) -> &str {
        self.id.split_once('.').map_or(&self.id, |(place, _)| place)
    }

    pub fn is_secondary_session(&self) -> bool {
        self.session_checkout.is_some()
    }

    /// Names this very folder, also after it was moved. One made again at the same path has another.
    pub fn checkout(&self) -> Result<String, Fault> {
        if let Some(checkout) = &self.session_checkout {
            return Ok(checkout.clone());
        }
        self.place_checkout()
    }

    pub fn place_checkout(&self) -> Result<String, Fault> {
        if self.primary_folder().is_some() {
            return folder_room_id(&self.project);
        }
        key(&(&self.project.id, &self.identity, &self.admin_identity))
    }

    pub fn same_checkout(&self, other: &Self) -> bool {
        self.identity == other.identity
    }

    pub fn same_session(&self, other: &Self) -> bool {
        self.same_checkout(other) && self.session_checkout == other.session_checkout
    }

    #[cfg(unix)]
    pub fn matches_root(&self, metadata: &Metadata) -> bool {
        Identity::of(metadata) == self.identity
    }

    pub fn recovery_admin_path(&self) -> &Path {
        &self.project.git_dir
    }

    #[cfg(unix)]
    pub fn matches_recovery_admin(&self, metadata: &Metadata) -> bool {
        Identity::of(metadata) == self.project.identity
    }

    /// Windows tells which folder it is only of an open one.
    #[cfg(windows)]
    pub fn matches_root(&self, folder: &File) -> bool {
        Identity::of_open(folder).is_ok_and(|found| found == self.identity)
    }

    #[cfg(windows)]
    pub fn matches_recovery_admin(&self, folder: &File) -> bool {
        Identity::of_open(folder).is_ok_and(|found| found == self.project.identity)
    }

    /// Whether it is the checkout that holds the repository. Git never removes that one.
    fn is_main(&self) -> bool {
        self.admin == self.project.git_dir
    }

    fn is_listed_as(&self, entry: &Listed) -> bool {
        entry.available
            && (entry.path == self.path
                || canonical(&entry.path).is_ok_and(|path| path == self.path))
    }

    pub fn verify(&self) -> Result<(), Fault> {
        match self.primary_folder() {
            Some(folder) => folder.verify(),
            None => self.verify_checkout(),
        }
    }

    pub fn verify_git(&self) -> Result<(), Fault> {
        if !self.has_git() {
            return Err(Code::FolderGitOptional.into());
        }
        self.verify_checkout()
    }

    fn verify_checkout(&self) -> Result<(), Fault> {
        if let Some(folder) = &self.project.folder {
            folder.verify()?;
        }
        self.project.verify_repository()?;
        if !directory(&self.path).is_ok_and(|(path, id)| path == self.path && id == self.identity)
            || !directory(&self.admin)
                .is_ok_and(|(path, id)| path == self.admin && id == self.admin_identity)
        {
            return Err(CHANGED.into());
        }
        for pointer in &self.pointers {
            pointer.verify()?;
        }
        Ok(())
    }

    pub fn room(&self) -> Room {
        Room {
            id: self.id.clone(),
            checkout_key: self.checkout().ok(),
            project_id: self.project.id.clone(),
            name: self.display_name(),
            project: self.project.name.clone(),
            branch: self.branch.clone(),
            path: self.path.clone(),
            main: self.is_main(),
            git: self.has_git(),
            state: crate::terminal::Status::Idle,
            session_id: None,
            live_sessions: 0,
            agent: None,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Room {
    pub id: String,
    pub checkout_key: Option<String>,
    pub project_id: String,
    pub name: String,
    pub project: String,
    /// Absent when no branch is checked out.
    pub branch: Option<String>,
    pub path: PathBuf,
    /// It is a folder or it holds the repository. Either way it cannot be removed as a worktree.
    pub main: bool,
    /// Whether actions that use Git are available.
    pub git: bool,
    pub state: crate::terminal::Status,
    pub session_id: Option<u32>,
    pub live_sessions: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<crate::agent::Agent>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedSpot {
    #[serde(flatten)]
    pub room: Room,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_fault: Option<Fault>,
}

/// A project on Mossband's list, whether or not its repository can still be read.
#[derive(Serialize)]
pub struct Registered {
    pub id: String,
    pub name: String,
    pub path: PathBuf,
    /// Why its worktrees cannot be shown.
    pub problem: Option<Fault>,
    /// Why it cannot be taken off the list now.
    pub blocked: Option<Fault>,
}

/// What is wrong, and with which project or worktree of it.
#[derive(Clone, Serialize)]
pub struct Warning {
    project: Option<String>,
    worktree: Option<String>,
    fault: Fault,
}

impl From<Code> for Warning {
    fn from(code: Code) -> Self {
        Self {
            project: None,
            worktree: None,
            fault: code.into(),
        }
    }
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub rooms: Vec<Room>,
    pub projects: Vec<Registered>,
    pub project_count: usize,
    pub warnings: Vec<Warning>,
    pub kept_removals: Vec<Fault>,
    pub recoveries: Vec<crate::editor::Recovery>,
    pub recovery_fault: Option<Fault>,
    pub draft_notice: bool,
    pub retained_missing_sessions: Vec<u32>,
}

/// A damaged project list as the window shows it, with the backup it could go back to.
#[derive(Serialize)]
pub struct Damage {
    pub missing: bool,
    pub stamp: String,
    pub backup: Option<Backup>,
    pub skipped: usize,
}

#[derive(Serialize)]
pub struct Backup {
    /// In milliseconds since 1970.
    pub saved: u64,
    pub projects: Vec<BackedUp>,
}

#[derive(Serialize)]
pub struct BackedUp {
    pub name: String,
    pub path: PathBuf,
}

pub struct Workspace {
    data: PathBuf,
    known: Known,
}

#[cfg(unix)]
pub(crate) struct FileLock(File);

#[cfg(windows)]
pub(crate) struct FileLock(#[allow(dead_code)] file_lock::Lock);

#[cfg(unix)]
impl Drop for FileLock {
    fn drop(&mut self) {
        // A child between fork and exec can still have a copy of this descriptor.
        let _ = rustix::fs::flock(&self.0, rustix::fs::FlockOperation::Unlock);
    }
}

impl Workspace {
    pub fn new(data: PathBuf, known: Known) -> Self {
        Self { data, known }
    }

    pub fn data(&self) -> &Path {
        &self.data
    }

    /// The worktrees of a project. Git is asked only when something it reads has changed, when that
    /// cannot be told, or when `fresh` says so.
    fn listing(&self, project: &Project, fresh: bool) -> Result<Listing, Fault> {
        project.verify()?;
        let Some(folder) = &project.folder else {
            if crate::git_binary::path().is_some() {
                return self.git_listing(project, fresh);
            }
            // An existing checkout can be used without Git when its primary path is known.
            // Never infer the path of a bare repository or a missing separate checkout.
            let mut listing = Listing::default();
            if project.path() != project.git_dir {
                let (path, identity) = directory(project.path())?;
                if path == project.path() {
                    listing.trees.push(Worktree::with_repository(
                        project,
                        path,
                        identity,
                        project.git_dir.clone(),
                        None,
                    )?);
                }
            }
            return Ok(listing);
        };

        // Only an ordinary repository initialized in this folder is attached. A Git pointer
        // can belong to another registered project and must not silently merge their places.
        let marker = folder.path.join(".git");
        if let Ok((git_dir, identity)) = directory(&marker) {
            if git_dir == marker
                && git_dir.join("HEAD").is_file()
                && git_dir.join("objects").is_dir()
                && git_dir.join("refs").is_dir()
                && crate::git_binary::path().is_some()
            {
                let connected = Project {
                    git_dir,
                    identity,
                    ..project.clone()
                };
                if let Ok(listing) = self.git_listing(&connected, fresh) {
                    if listing.trees.iter().any(|tree| tree.path == folder.path) {
                        return Ok(listing);
                    }
                }
            }
        }
        Ok(Listing {
            trees: vec![Worktree::folder(project, folder)?],
            warnings: vec![],
        })
    }

    fn git_listing(&self, project: &Project, fresh: bool) -> Result<Listing, Fault> {
        project.verify_repository()?;
        let entry = {
            let mut known = self
                .known
                .projects
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            Arc::clone(known.entry(project.id.clone()).or_default())
        };
        let begun = entry.looks.load(Ordering::SeqCst);
        let mut last = entry.last.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(seen) = last.as_ref().filter(|seen| seen.project == *project) {
            // Git was asked after this request came, so its answer serves both, also a failure:
            // however many wait for a Git that hangs, they wait for two looks at most.
            if seen.look > begun {
                return seen.answer.clone();
            }
        }
        let mark = project.mark().ok();
        if mark.is_none() && project.folder.is_some() {
            return Err(Code::FolderGitOptional.into());
        }
        if let (false, Some(seen)) = (fresh, &*last) {
            if mark.is_some() && seen.mark == mark && seen.project == *project {
                match &seen.answer {
                    Ok(listing)
                        if listing
                            .trees
                            .iter()
                            .all(|tree| tree.verify_checkout().is_ok()) =>
                    {
                        return Ok(listing.clone());
                    }
                    Err(_) if project.folder.is_some() => return seen.answer.clone(),
                    _ => (),
                }
            }
        }
        let look = entry.looks.fetch_add(1, Ordering::SeqCst) + 1;
        let (answer, settled) = match project.look() {
            Ok((listing, _))
                if project.folder.as_ref().is_some_and(|folder| {
                    !listing.trees.iter().any(|tree| tree.path == folder.path)
                }) =>
            {
                (Err(Code::FolderGitOptional.into()), true)
            }
            Ok((listing, settled)) => (Ok(listing), settled),
            Err(error) => (Err(error), project.folder.is_some()),
        };
        // Something that changed meanwhile may be back as it was by the next request.
        let mark = mark.filter(|mark| settled && project.mark().is_ok_and(|now| now == *mark));
        *last = Some(Seen {
            look,
            project: project.clone(),
            mark,
            answer: answer.clone(),
        });
        answer
    }

    fn registry(&self) -> PathBuf {
        self.data.join("projects.json")
    }

    fn folders(&self) -> PathBuf {
        self.data.join("folders.json")
    }

    fn projects(&self) -> Result<Vec<Project>, Fault> {
        let mut projects = Self::record::<Project>(&self.registry())?.content;
        projects.extend(
            Self::record::<Folder>(&self.folders())?
                .content
                .into_iter()
                .map(Project::folder),
        );
        Ok(projects)
    }

    fn record<T: DeserializeOwned>(path: &Path) -> Result<Record<Vec<T>>, Fault> {
        record_file::read(path).map_err(|error| {
            if record_file::is_newer(&error) {
                return Code::ProjectsNewer.into();
            }
            // Only what was read can be damaged. Anything else may be over in a moment.
            let code = match error.kind() {
                std::io::ErrorKind::InvalidData => Code::ProjectsDamaged,
                _ => Code::ProjectsUnreadable,
            };
            Fault::said(code, error)
        })
    }

    pub fn damage(&self) -> Result<Option<Damage>, Fault> {
        if let Some(damage) = Self::damage_at(&self.registry(), |project: &Project| BackedUp {
            name: project.name.clone(),
            path: project.path().to_owned(),
        })? {
            return Ok(Some(damage));
        }
        Self::damage_at(&self.folders(), |folder: &Folder| BackedUp {
            name: label(&folder.path),
            path: folder.path.clone(),
        })
    }

    fn damage_at<T: DeserializeOwned>(
        path: &Path,
        describe: impl Fn(&T) -> BackedUp,
    ) -> Result<Option<Damage>, Fault> {
        let damage = record_file::damage::<T>(path)
            .map_err(|error| Fault::said(Code::ProjectsUnreadable, error))?;
        Ok(damage.map(|damage| Damage {
            missing: damage.bytes.is_none(),
            stamp: damage.stamp,
            skipped: damage.skipped,
            backup: damage.backup.map(|backup| Backup {
                saved: backup
                    .saved
                    .duration_since(UNIX_EPOCH)
                    .map_or(0, |age| age.as_millis() as u64),
                projects: backup.entries.iter().map(describe).collect(),
            }),
        }))
    }

    /// Puts the backup that `stamp` names back, optionally returning the preserved damaged file.
    pub fn restore(&self, stamp: &str) -> Result<Option<PathBuf>, Fault> {
        let _lock = self.lock("projects.lock")?;
        let restored = record_file::restore::<Project>(&self.registry(), stamp)
            .map_err(|error| Fault::said(Code::Storage, error))?;
        let restored = match restored {
            Some(restored) => Some(restored),
            None => record_file::restore::<Folder>(&self.folders(), stamp)
                .map_err(|error| Fault::said(Code::Storage, error))?,
        };
        match restored {
            Some(record_file::Restored::Missing) => Ok(None),
            Some(record_file::Restored::Damaged(kept)) => Ok(Some(kept)),
            None => Err(Code::ProjectsChanged.into()),
        }
    }

    /// For a list that has no backup yet: an earlier version saved it, or the app was killed between
    /// the list and its backup. It only reads the list.
    pub fn back_up(&self) {
        if let Ok(_lock) = self.lock("projects.lock") {
            let _ = record_file::keep::<Project>(&self.registry());
            let _ = record_file::keep::<Folder>(&self.folders());
        }
    }

    /// Answers with the id the project has on the list.
    pub fn register(&self, selected: &Path) -> Result<String, Fault> {
        let (selected, identity) = directory(selected)?;
        // A folder with no parent is a whole drive on Windows.
        let broad = match selected.parent() {
            Some(parent) => {
                Identity::at(parent).is_some_and(|parent| parent.device != identity.device)
            }
            None => cfg!(windows),
        };
        if !crate::editor::allowed_root(&selected) || broad {
            return Err(Code::FolderTooBroad.into());
        }
        let _lock = self.lock("projects.lock")?;
        let mut projects: Vec<Project> = record_file::read_for_update(&self.registry())
            .map_err(|error| not_changed(Code::ProjectsUnreadable, error))?;
        let mut folders: Vec<Folder> = record_file::read_for_update(&self.folders())
            .map_err(|error| not_changed(Code::ProjectsUnreadable, error))?;
        if let Some(entry) = folders
            .iter()
            .find(|folder| folder.identity == identity && folder.verify().is_ok())
        {
            return Ok(entry.id.clone());
        }
        if folders
            .iter()
            .any(|folder| folder.verify().is_ok() && overlaps(&selected, &folder.path))
        {
            return Err(Code::FolderOverlaps.into());
        }
        let marker = selected.join(".git");
        let has_marker = fs::symlink_metadata(&marker).is_ok();
        let repository = if has_marker && crate::git_binary::path().is_some() {
            git_paths(&selected).ok()
        } else {
            None
        };
        let plain = repository.is_none();
        if plain
            && selected
                .ancestors()
                .skip(1)
                .any(|path| fs::symlink_metadata(path.join(".git")).is_ok())
        {
            return Err(Code::NotTopFolder.into());
        }
        if plain {
            if canonical(&self.data).is_ok_and(|data| overlaps(&selected, &data)) {
                return Err(Code::FolderTooBroad.into());
            }
            for entry in &projects {
                if (entry.verify().is_ok() && overlaps(&selected, entry.path()))
                    || self.listing(entry, false).is_ok_and(|listing| {
                        listing
                            .trees
                            .iter()
                            .any(|tree| overlaps(&selected, &tree.path))
                    })
                {
                    return Err(Code::FolderOverlaps.into());
                }
            }
            let id = key(&("folder", &selected, &identity))?;
            folders.push(Folder {
                id: id.clone(),
                path: selected,
                identity,
            });
            Self::store(&self.folders(), folders)?;
            return Ok(id);
        }
        let (path, git_dir, admin) = repository.ok_or(Code::FolderGitOptional)?;
        if selected != path {
            return Err(Code::NotTopFolder.into());
        }
        let (git_dir, identity) = directory(&git_dir)?;
        let id = key(&identity)?;
        let separate_primary = (selected.join(".git") != git_dir
            && directory(&admin)?.0 == git_dir)
            .then(|| selected.clone());
        let mut project = Project {
            id,
            name: label(&selected),
            git_dir,
            identity,
            separate_primary,
            folder: None,
        };
        let listed = project.worktrees()?;
        if let Some(main) = listed.first().filter(|entry| !entry.primary_unlocated) {
            project.name = label(&main.path);
        }
        let entry = listed
            .into_iter()
            .find(|entry| {
                canonical(&entry.path)
                    .as_ref()
                    .is_ok_and(|path| path == &selected)
            })
            .ok_or(Code::NotInList)?;
        Worktree::inspect(&project, entry)?;

        let id = project.id.clone();
        if let Some(entry) = projects.iter_mut().find(|entry| entry.id == project.id) {
            if project.separate_primary.is_none()
                && entry.git_dir == project.git_dir
                && entry.separate_primary.is_some()
            {
                return Ok(id);
            }
            if entry.git_dir == project.git_dir
                && entry.name == project.name
                && entry.separate_primary == project.separate_primary
            {
                return Ok(id);
            }
            *entry = project;
        } else {
            projects.push(project);
        }
        Self::store(&self.registry(), projects)?;
        Ok(id)
    }

    /// Takes a project off Mossband's list and touches nothing else on disk. `broken_only` keeps one
    /// whose repository is where it was registered.
    pub fn unregister(&self, id: &str, broken_only: bool) -> Result<(), Fault> {
        let _lock = self.lock("projects.lock")?;
        let mut projects = Self::record::<Project>(&self.registry())?.content;
        if let Some(index) = projects.iter().position(|project| project.id == id) {
            if broken_only && projects[index].verify().is_ok() {
                return Err(Code::RepositoryStillThere.into());
            }
            projects.remove(index);
            return Self::store(&self.registry(), projects);
        }
        let mut folders = Self::record::<Folder>(&self.folders())?.content;
        let index = folders
            .iter()
            .position(|folder| folder.id == id)
            .ok_or(Code::ProjectGone)?;
        if broken_only && folders[index].verify().is_ok() {
            return Err(Code::RepositoryStillThere.into());
        }
        folders.remove(index);
        Self::store(&self.folders(), folders)
    }

    /// A worktree found before its project was taken off the list must not get a session after it.
    pub fn check_registered(&self, tree: &Worktree) -> Result<(), Fault> {
        if self.projects()?.iter().any(|one| one.id == tree.project.id) {
            return Ok(());
        }
        Err(Code::ProjectUnregistered.into())
    }

    fn store<T: DeserializeOwned + Serialize>(path: &Path, projects: Vec<T>) -> Result<(), Fault> {
        if projects.is_empty() {
            return record_file::clear_list::<T>(path)
                .map_err(|error| not_changed(Code::Storage, error));
        }
        record_file::store(path, &projects).map_err(|error| not_changed(Code::Storage, error))?;
        let _ = record_file::keep::<T>(path);
        Ok(())
    }

    pub(crate) fn lock(&self, name: &str) -> Result<FileLock, Fault> {
        self.lock_with(name, true)
    }

    pub(crate) fn try_lock(&self, name: &str) -> Result<FileLock, Fault> {
        self.lock_with(name, false)
    }

    fn lock_with(&self, name: &str, wait: bool) -> Result<FileLock, Fault> {
        fs::create_dir_all(&self.data).map_err(storage_error)?;
        let path = self.data.join(name);
        #[cfg(unix)]
        {
            use rustix::fs::FlockOperation;
            let lock = OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(path)
                .map_err(storage_error)?;
            let operation = if wait {
                FlockOperation::LockExclusive
            } else {
                FlockOperation::NonBlockingLockExclusive
            };
            rustix::fs::flock(&lock, operation).map_err(storage_error)?;
            Ok(FileLock(lock))
        }
        #[cfg(windows)]
        file_lock::exclusive(&path, wait)
            .map(FileLock)
            .map_err(storage_error)
    }

    #[cfg(test)]
    pub fn snapshot(&self, fresh: bool) -> Result<Snapshot, Fault> {
        self.snapshot_with(fresh, |_| {})
    }

    pub fn snapshot_with(
        &self,
        fresh: bool,
        mut observe: impl FnMut(&Worktree),
    ) -> Result<Snapshot, Fault> {
        let kept_removals = removal::recover(self);
        let repos = Self::record::<Project>(&self.registry())?;
        let folders = Self::record::<Folder>(&self.folders())?;
        if Self::missing_list(&self.registry(), &repos)?
            || Self::missing_list(&self.folders(), &folders)?
        {
            return Err(Code::ProjectsMissing.into());
        }
        let newer = repos.newer() || folders.newer();
        let mut projects = repos.content;
        projects.extend(folders.content.into_iter().map(Project::folder));
        self.known
            .projects
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .retain(|id, _| projects.iter().any(|project| &project.id == id));
        let mut snapshot = Snapshot {
            project_count: projects.len(),
            warnings: newer
                .then(|| Code::ProjectsNewer.into())
                .into_iter()
                .collect(),
            kept_removals,
            ..Snapshot::default()
        };
        for project in projects {
            let listed = self.listing(&project, fresh);
            snapshot.projects.push(Registered {
                id: project.id.clone(),
                name: project.name.clone(),
                path: project.path().to_owned(),
                problem: listed.as_ref().err().cloned(),
                blocked: None,
            });
            match listed {
                Ok(listing) => {
                    for tree in &listing.trees {
                        observe(tree);
                        snapshot.rooms.push(tree.room());
                    }
                    snapshot.warnings.extend(listing.warnings);
                }
                Err(error) => snapshot.warnings.push(project.warning(None, error)),
            }
        }
        snapshot
            .rooms
            .sort_by(|a, b| (&a.project, &a.path).cmp(&(&b.project, &b.path)));
        Ok(snapshot)
    }

    fn missing_list<T: DeserializeOwned>(
        path: &Path,
        record: &Record<Vec<T>>,
    ) -> Result<bool, Fault> {
        if !record.missing {
            return Ok(false);
        }
        record_file::damage::<T>(path)
            .map(|damage| damage.is_some_and(|damage| damage.bytes.is_none()))
            .map_err(|error| Fault::said(Code::ProjectsUnreadable, error))
    }

    pub fn resolve(&self, id: &str) -> Result<Worktree, Fault> {
        if id.len() != 64 || !id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(CHANGED.into());
        }
        self.resolve_matching(|tree| tree.id == id)
    }

    /// Keep the identity that was verified when the PTY was started. A later Git refresh can
    /// briefly have no listing, including for worktrees that are still there.
    #[cfg(target_os = "macos")]
    pub fn track_session(&self, tree: Worktree) {
        self.known
            .sessions
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(tree.id.clone(), tree);
    }

    /// Its folder is gone for good, so no PTY will ask about it again.
    #[cfg(target_os = "macos")]
    pub fn forget_session(&self, tree: &Worktree) {
        self.known
            .sessions
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .retain(|_, one| !one.same_checkout(tree));
    }

    /// Verify a PTY's worktree without waiting for another Git process or reusing a stale path.
    #[cfg(target_os = "macos")]
    pub fn confirmed_rooms(&self, wanted: &HashSet<&str>) -> Result<HashSet<String>, Fault> {
        let projects = self.projects()?;
        let trees: Vec<_> = {
            let sessions = self
                .known
                .sessions
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            wanted
                .iter()
                .filter_map(|id| sessions.get(*id).cloned())
                .collect()
        };
        Ok(trees
            .into_iter()
            .filter(|tree| {
                projects.iter().any(|project| {
                    project.id == tree.project.id
                        && match &project.folder {
                            Some(folder) => tree.project.folder.as_ref() == Some(folder),
                            None => *project == tree.project,
                        }
                }) && tree.verify().is_ok()
            })
            .map(|tree| tree.id)
            .collect())
    }

    pub fn resolve_checkout(&self, checkout: &str) -> Result<Worktree, Fault> {
        self.resolve_matching(|tree| tree.checkout().is_ok_and(|key| key == checkout))
    }

    fn resolve_matching(&self, matches: impl Fn(&Worktree) -> bool) -> Result<Worktree, Fault> {
        for project in self.projects()? {
            let Ok(listing) = self.listing(&project, false) else {
                continue;
            };
            if let Some(tree) = listing.trees.into_iter().find(&matches) {
                return Ok(tree);
            }
        }
        Err(CHANGED.into())
    }

    pub fn start(&self, worktree_id: &str) -> Result<Start, Fault> {
        Self::start_for(&self.resolve(worktree_id)?)
    }

    fn start_for(tree: &Worktree) -> Result<Start, Fault> {
        tree.verify_git()?;
        let listed = tree
            .project
            .worktrees()?
            .into_iter()
            .find(|entry| tree.is_listed_as(entry))
            .ok_or(CHANGED)?;
        tree.verify_git()?;
        let commit = listed
            .head
            .filter(|oid| {
                matches!(oid.len(), 40 | 64)
                    && oid.bytes().all(|byte| byte.is_ascii_hexdigit())
                    && oid.bytes().any(|byte| byte != b'0')
            })
            .ok_or(Code::WorktreeNoCommit)?;
        Ok(Start {
            branch: listed.branch,
            commit,
        })
    }

    #[cfg(test)]
    pub fn create(&self, worktree_id: &str, name: &str) -> Result<Room, Fault> {
        self.create_confirmed(worktree_id, name, &self.start(worktree_id)?)
    }

    #[cfg(test)]
    pub fn create_confirmed(
        &self,
        worktree_id: &str,
        name: &str,
        expected: &Start,
    ) -> Result<Room, Fault> {
        Ok(self
            .create_spot(worktree_id, name, Some(name), expected, None)?
            .room)
    }

    pub fn suggested_branch(&self, worktree_id: &str, name: &str) -> Result<String, Fault> {
        validate_workspace_name(name)?;
        let base = self.resolve(worktree_id)?;
        base.verify_git()?;
        let parent = canonical(&self.data)
            .map_err(storage_error)?
            .join("worktrees")
            .join(&base.project.id);
        automatic_branch(&base, &parent, name)
    }

    pub fn create_spot(
        &self,
        worktree_id: &str,
        name: &str,
        branch: Option<&str>,
        expected: &Start,
        agent: Option<crate::agent::Agent>,
    ) -> Result<CreatedSpot, Fault> {
        validate_workspace_name(name)?;
        let _lock = self.lock("worktrees.lock")?;
        let base = self.resolve(worktree_id)?;
        base.verify_git()?;
        let mut parent = canonical(&self.data).map_err(storage_error)?;
        for component in ["worktrees", &base.project.id] {
            parent.push(component);
            match fs::create_dir(&parent) {
                Ok(()) => (),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => (),
                Err(error) => return Err(storage_error(error)),
            }
            if !fs::symlink_metadata(&parent)
                .map_err(storage_error)?
                .is_dir()
            {
                return Err(Code::WorktreeNotCreated.into());
            }
        }
        if canonical(&parent).map_err(storage_error)? != parent {
            return Err(Code::WorktreeNotCreated.into());
        }
        let branch = match branch {
            Some(branch) => {
                check_branch(&base, branch)?;
                if branch_taken(&local_branches(&base)?, branch) {
                    return Err(Fault::with(Code::BranchExists, branch));
                }
                branch.to_owned()
            }
            None => automatic_branch(&base, &parent, name)?,
        };
        let path = parent.join(branch_folder(&branch));
        if folder_taken(&path)? {
            return Err(Code::WorktreeExists.into());
        }
        let path_string = path.to_str().ok_or(Code::PathUnsupported)?;
        let current = Self::start_for(&base).map_err(|error| match error.code {
            Code::WorktreeNoCommit => Fault::from(Code::WorktreeBaseChanged),
            _ => error,
        })?;
        if current != *expected {
            return Err(Code::WorktreeBaseChanged.into());
        }
        if let Some(agent) = agent {
            crate::agent::reserve_creation(self, &base.project.id, &path, agent)?;
        }
        // Checkout can fail in a required filter. Create the branch only after checkout succeeds.
        git(
            &base.path,
            &[
                "-c",
                "core.hooksPath=/dev/null",
                "worktree",
                "add",
                "--detach",
                "--",
                path_string,
                &current.commit,
            ],
            Duration::from_secs(30),
        )
        .map_err(|error| {
            if error.code == Code::GitTimeout || fs::symlink_metadata(&path).is_ok() {
                Self::partial_create(&path, error)
            } else {
                if agent.is_some() {
                    // No checkout was left at this path. A stale reservation is harmless.
                    let _ = crate::agent::cancel_creation(self, &base.project.id, &path);
                }
                Fault::because(Code::WorktreeNotCreated, error)
            }
        })?;
        let finish = || {
            Self::created_tree(&base.project, &path, None, &current.commit)?;
            git(
                &path,
                &[
                    "-c",
                    "core.hooksPath=/dev/null",
                    "switch",
                    "-c",
                    &branch,
                    &current.commit,
                ],
                Duration::from_secs(30),
            )?;
            let tree = Self::created_tree(&base.project, &path, Some(&branch), &current.commit)?;
            record_file::store(
                &tree.label_record(),
                &WorkspaceLabel {
                    name: name.to_owned(),
                },
            )
            .map_err(storage_error)?;
            Ok(tree)
        };
        let attached = finish().map_err(|error| Self::partial_create(&path, error))?;
        let agent_fault =
            agent.and_then(|agent| crate::agent::select(self, &attached, agent).err());
        Ok(CreatedSpot {
            room: attached.room(),
            agent_fault,
        })
    }

    fn partial_create(path: &Path, error: Fault) -> Fault {
        let mut fault = Fault::because(Code::WorktreePartlyCreated, error);
        fault.value = Some(path.display().to_string());
        fault
    }

    fn created_tree(
        project: &Project,
        path: &Path,
        branch: Option<&str>,
        commit: &str,
    ) -> Result<Worktree, Fault> {
        let entry = project
            .worktrees()?
            .into_iter()
            .find(|entry| entry.path == path)
            .ok_or(Code::WorktreeNotFound)?;
        if entry.branch.as_deref() != branch || entry.head.as_deref() != Some(commit) {
            return Err(CHANGED.into());
        }
        Worktree::inspect(project, entry)
    }
}

pub(crate) fn validate_workspace_name(name: &str) -> Result<(), Fault> {
    if name.trim().is_empty()
        || name.encode_utf16().count() > 256
        || name.chars().any(char::is_control)
    {
        return Err(Code::BadWorkspaceName.into());
    }
    Ok(())
}

fn branch_stem(name: &str) -> String {
    let mut stem = String::new();
    let mut separate = false;
    for ch in name.chars() {
        if !ch.is_alphanumeric() {
            separate = !stem.is_empty();
            continue;
        }
        if stem.len() + ch.len_utf8() + usize::from(separate) > 80 {
            break;
        }
        if separate {
            stem.push('-');
            separate = false;
        }
        stem.push(ch);
    }
    if stem.is_empty() {
        return "workspace".into();
    }
    if reserved_component(&stem) {
        stem.insert_str(0, "workspace-");
    }
    stem
}

fn reserved_component(component: &str) -> bool {
    let stem = component.split('.').next().unwrap_or_default();
    stem.eq_ignore_ascii_case("HEAD") || device_name(component)
}

fn device_name(component: &str) -> bool {
    let stem = component
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end_matches(' ')
        .to_ascii_uppercase();
    matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || matches!(
            stem.strip_prefix("COM")
                .or_else(|| stem.strip_prefix("LPT")),
            Some("1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9")
        )
}

fn branch_folder(branch: &str) -> String {
    // Paths are single components even when the branch is under a ref namespace.
    let component = branch.replace(['/', '"', '<', '>', '|'], "-");
    if reserved_component(&component) {
        format!("workspace-{component}")
    } else {
        component
    }
}

fn check_branch(base: &Worktree, branch: &str) -> Result<(), Fault> {
    if branch.is_empty()
        || branch.len() > 160
        || branch.starts_with('-')
        || branch.starts_with("@{")
        || branch == "@"
    {
        return Err(Code::BadBranchName.into());
    }
    git(
        &base.path,
        &["check-ref-format", "--branch", branch],
        Duration::from_secs(5),
    )
    .map_err(|error| Fault::because(Code::BadBranchName, error))?;
    Ok(())
}

fn local_branches(base: &Worktree) -> Result<Vec<String>, Fault> {
    let output = git(
        &base.path,
        &["for-each-ref", "--format=%(refname)", "refs/heads"],
        Duration::from_secs(5),
    )?;
    Ok(String::from_utf8_lossy(&output)
        .lines()
        .filter_map(|line| line.strip_prefix("refs/heads/"))
        .map(str::to_lowercase)
        .collect())
}

fn branch_taken(branches: &[String], candidate: &str) -> bool {
    let candidate = candidate.to_lowercase();
    branches.iter().any(|branch| {
        branch == &candidate
            || branch
                .strip_prefix(&candidate)
                .is_some_and(|rest| rest.starts_with('/'))
            || candidate
                .strip_prefix(branch)
                .is_some_and(|rest| rest.starts_with('/'))
    })
}

fn folder_taken(path: &Path) -> Result<bool, Fault> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(storage_error(error)),
    }
}

fn automatic_branch(base: &Worktree, parent: &Path, name: &str) -> Result<String, Fault> {
    let stem = branch_stem(name);
    let branches = local_branches(base)?;
    for number in 1..=u32::MAX {
        let candidate = if number == 1 {
            stem.clone()
        } else {
            format!("{stem}-{number}")
        };
        if !branch_taken(&branches, &candidate) && !folder_taken(&parent.join(&candidate))? {
            check_branch(base, &candidate)?;
            return Ok(candidate);
        }
    }
    Err(Code::WorktreeExists.into())
}

/// The window already says that the list is of a newer version, so this has to read as an answer.
fn not_changed(code: Code, error: std::io::Error) -> Fault {
    if record_file::is_newer(&error) {
        return Fault::because(Code::Storage, Code::ProjectsNewer.into());
    }
    Fault::said(code, error)
}

fn storage_error(error: impl std::fmt::Display) -> Fault {
    Fault::said(Code::Storage, error)
}

fn label(path: &Path) -> String {
    path.file_name()
        .unwrap_or(path.as_os_str())
        .to_string_lossy()
        .into_owned()
}

pub(super) fn key(value: &impl Serialize) -> Result<String, Fault> {
    let bytes = serde_json::to_vec(value).map_err(|_| Code::PathUnsupported)?;
    Ok(Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

fn overlaps(one: &Path, other: &Path) -> bool {
    fn contains(root: &Path, path: &Path) -> bool {
        path.starts_with(root)
            || Identity::at(root).is_some_and(|identity| {
                path.ancestors()
                    .any(|ancestor| Identity::at(ancestor).as_ref() == Some(&identity))
            })
    }
    contains(one, other) || contains(other, one)
}

fn folder_room_id(project: &Project) -> Result<String, Fault> {
    key(&("folder room", &project.id))
}

fn directory(path: &Path) -> Result<(PathBuf, Identity), Fault> {
    if !path.is_absolute() {
        return Err(Code::NotAbsolute.into());
    }
    // Windows would open another folder for a name that has no plain form.
    #[cfg(windows)]
    if path.to_str().and_then(drive_path).is_none() {
        return Err(Code::PathUnsupported.into());
    }
    let canonical = canonical(path).map_err(|error| {
        if cfg!(windows) && error.kind() == std::io::ErrorKind::Unsupported {
            Code::PathUnsupported
        } else {
            CHANGED
        }
    })?;
    let metadata = fs::metadata(&canonical).map_err(|_| CHANGED)?;
    if !metadata.is_dir()
        || canonical
            .to_str()
            .is_none_or(|path| path.contains(['\r', '\n']))
    {
        return Err(Code::PathUnsupported.into());
    }
    #[cfg(unix)]
    let identity = Identity::of(&metadata);
    #[cfg(windows)]
    let identity = Identity::of_open(&held_folder::open(&canonical).map_err(|_| CHANGED)?)?;
    #[cfg(target_os = "linux")]
    if identity.created.is_none() {
        return Err(Code::FileIdentityUnsupported.into());
    }
    Ok((canonical, identity))
}

#[cfg(unix)]
fn small_file(path: &Path, limit: u64) -> Result<Vec<u8>, Fault> {
    let metadata = fs::symlink_metadata(path).map_err(|_| CHANGED)?;
    if !metadata.is_file() || metadata.len() > limit {
        return Err(CHANGED.into());
    }
    // A replacement fifo or symlink cannot block a terminal read.
    use std::os::unix::fs::OpenOptionsExt;
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| CHANGED)?;
    read_small(file, limit)
}

#[cfg(windows)]
fn small_file(path: &Path, limit: u64) -> Result<Vec<u8>, Fault> {
    let parent = path.parent().ok_or(CHANGED)?;
    let folder = held_folder::open(parent).map_err(|_| CHANGED)?;
    let name = path.file_name().ok_or(CHANGED)?;
    let file = held_folder::open_file(&folder, name).map_err(|_| CHANGED)?;
    let found = held_folder::stat_open(&file).map_err(|_| CHANGED)?;
    if found.kind != held_folder::Kind::File || found.size > limit {
        return Err(CHANGED.into());
    }
    read_small(file, limit)
}

fn read_small(file: File, limit: u64) -> Result<Vec<u8>, Fault> {
    let mut bytes = Vec::new();
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| CHANGED)?;
    if bytes.len() as u64 > limit {
        return Err(CHANGED.into());
    }
    Ok(bytes)
}

fn parse_path(bytes: &[u8]) -> Result<PathBuf, Fault> {
    let text = std::str::from_utf8(bytes).map_err(|_| CHANGED)?;
    let path = from_git(text.strip_suffix('\n').unwrap_or(text));
    if !path.is_absolute() {
        return Err(CHANGED.into());
    }
    Ok(path)
}

fn git_paths(path: &Path) -> Result<(PathBuf, PathBuf, PathBuf), Fault> {
    let output = git(
        path,
        &[
            "rev-parse",
            "--path-format=absolute",
            "--show-toplevel",
            "--git-common-dir",
            "--absolute-git-dir",
        ],
        Duration::from_secs(5),
    )?;
    let paths: Vec<_> = output
        .strip_suffix(b"\n")
        .unwrap_or(&output)
        .split(|byte| *byte == b'\n')
        .map(parse_path)
        .collect::<Result<_, _>>()?;
    let [root, common, admin] = <[_; 3]>::try_from(paths).map_err(|_| CHANGED)?;
    Ok((directory(&root)?.0, directory(&common)?.0, admin))
}

fn git(cwd: &Path, args: &[&str], timeout: Duration) -> Result<Vec<u8>, Fault> {
    git_output(cwd, args, timeout, None, false)
}

fn files_refs(mut git: impl FnMut(&[&str]) -> Result<Vec<u8>, Fault>) -> Result<bool, Fault> {
    match git(&["rev-parse", "--show-ref-format"])?.as_slice() {
        b"files\n" => Ok(true),
        // Older rev-parse echoes unknown options. Check the repository's own
        // config before permitting an operation that needs loose refs or reflogs.
        b"--show-ref-format\n" => Ok(git(&["config", "--local", "--null", "--list"])?
            .split(|&byte| byte == 0)
            .all(|entry| {
                let key = entry
                    .split(|&byte| byte == b'\n')
                    .next()
                    .unwrap_or_default();
                !key.eq_ignore_ascii_case(b"extensions.refstorage")
                    || entry.eq_ignore_ascii_case(b"extensions.refstorage\nfiles")
            })),
        _ => Ok(false),
    }
}

fn git_output(
    cwd: &Path,
    args: &[&str],
    timeout: Duration,
    input: Option<Vec<u8>>,
    strict: bool,
) -> Result<Vec<u8>, Fault> {
    run_git(cwd, args, timeout, input, strict, false, |_| {})
}

fn run_git(
    cwd: &Path,
    args: &[&str],
    timeout: Duration,
    input: Option<Vec<u8>>,
    strict: bool,
    accepts_difference: bool,
    configure: impl FnOnce(&mut Command),
) -> Result<Vec<u8>, Fault> {
    let mut command = crate::git_binary::command();
    command
        .current_dir(cwd)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C");
    for (key, _) in std::env::vars_os().filter(|(key, _)| {
        key.to_string_lossy().starts_with("GIT_") && key != "GIT_TERMINAL_PROMPT"
    }) {
        command.env_remove(key);
    }
    if let Some(parent) = cwd.parent() {
        command.env("GIT_CEILING_DIRECTORIES", parent);
    }
    configure(&mut command);
    #[cfg(test)]
    tests::git_ran(args);
    crate::child::read(command, timeout, input, strict, accepts_difference)
}

#[cfg(test)]
mod folder_tests;

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::editor;
    use crate::record_file::published;
    use std::sync::Barrier;

    #[cfg(unix)]
    #[test]
    fn nonblocking_lock_releases_even_while_a_duplicate_descriptor_is_open() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = Workspace::new(dir.path().to_owned(), Known::default());
        let lock = workspace.try_lock("record.lock").unwrap();
        let duplicate = lock.0.try_clone().unwrap();
        assert!(workspace.try_lock("record.lock").is_err());
        drop(lock);
        assert!(workspace.try_lock("record.lock").is_ok());
        drop(duplicate);
    }

    pub struct Fixture {
        pub dir: tempfile::TempDir,
        pub repo: PathBuf,
        pub data: PathBuf,
        known: Known,
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn confirms_a_waiting_tree_without_looking_at_git_and_drops_it_after_removal() {
        let fixture = Fixture::new(true);
        let branch = fixture.repo.parent().unwrap().join("linked");
        fixture_git(
            &fixture.repo,
            &["worktree", "add", "--detach", branch.to_str().unwrap()],
        );
        let workspace = fixture.workspace();
        let project = workspace.register(&fixture.repo).unwrap();
        let found = workspace.snapshot(false).unwrap();
        let room = found.rooms.iter().find(|room| room.path == branch).unwrap();
        workspace.track_session(workspace.resolve(&room.id).unwrap());
        let wanted = HashSet::from([room.id.as_str()]);
        assert_eq!(
            workspace.confirmed_rooms(&wanted).unwrap(),
            HashSet::from([room.id.clone()])
        );
        let entry = fixture
            .known
            .projects
            .lock()
            .unwrap()
            .get(&project)
            .unwrap()
            .clone();
        let looking = entry.last.lock().unwrap();
        assert_eq!(
            workspace.confirmed_rooms(&wanted).unwrap(),
            HashSet::from([room.id.clone()])
        );
        drop(looking);
        fixture_git(
            &fixture.repo,
            &["worktree", "remove", branch.to_str().unwrap()],
        );
        assert!(workspace.confirmed_rooms(&wanted).unwrap().is_empty());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn damaged_registration_never_confirms_waits_from_the_previous_snapshot() {
        let fixture = Fixture::new(true);
        let room = fixture.register();
        let workspace = fixture.workspace();
        workspace.track_session(workspace.resolve(&room.id).unwrap());
        let wanted = HashSet::from([room.id.as_str()]);
        assert_eq!(workspace.confirmed_rooms(&wanted).unwrap().len(), 1);

        let path = fixture.data.join("projects.json");
        let healthy = fs::read(&path).unwrap();
        fs::write(&path, b"{").unwrap();
        assert_eq!(
            workspace.snapshot(false).err().unwrap().code,
            Code::ProjectsDamaged
        );
        assert_eq!(
            workspace.confirmed_rooms(&wanted).unwrap_err().code,
            Code::ProjectsDamaged
        );

        fs::write(path, healthy).unwrap();
        assert_eq!(
            workspace.confirmed_rooms(&wanted).unwrap(),
            HashSet::from([room.id])
        );
    }

    impl Fixture {
        pub fn new(commit: bool) -> Self {
            let dir = tempfile::tempdir().unwrap();
            let repo = dir.path().join("sample checkout");
            fs::create_dir(&repo).unwrap();
            let repo = canonical(&repo).unwrap();
            let data = repo.parent().unwrap().join("app data");
            fixture_git(&repo, &["init", "-q", "-b", "main", "--template="]);
            // Git for Windows turns this on for every repository of the system.
            fixture_git(&repo, &["config", "core.autocrlf", "false"]);
            if commit {
                Self::commit(&repo);
            }
            Self {
                dir,
                repo,
                data,
                known: Known::default(),
            }
        }

        pub fn commit(repo: &Path) {
            fs::write(repo.join("readme.txt"), "original\n").unwrap();
            fixture_git(repo, &["add", "--", "readme.txt"]);
            fixture_git(repo, &["commit", "-qm", "fixture", "--no-gpg-sign"]);
        }

        pub fn workspace(&self) -> Workspace {
            Workspace::new(self.data.clone(), self.known.clone())
        }

        pub fn register(&self) -> Room {
            let workspace = self.workspace();
            workspace.register(&self.repo).unwrap();
            workspace.snapshot(false).unwrap().rooms.remove(0)
        }
    }

    thread_local! {
        static RUNS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
        static MEANWHILE: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
            const { std::cell::RefCell::new(None) };
        pub static BEFORE_CHECKOUT: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
            const { std::cell::RefCell::new(None) };
        pub static BEFORE_REMOVAL: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
            const { std::cell::RefCell::new(None) };
    }

    pub fn git_ran(args: &[&str]) {
        RUNS.set(RUNS.get() + 1);
        if let Some(change) = MEANWHILE.take() {
            change();
        }
        if args.windows(2).any(|pair| pair == ["worktree", "add"]) {
            if let Some(change) = BEFORE_CHECKOUT.take() {
                change();
            }
        }
    }

    /// How often Git ran for an operation.
    pub(super) fn runs<T>(operation: impl FnOnce() -> T) -> (T, usize) {
        let before = RUNS.get();
        let result = operation();
        (result, RUNS.get() - before)
    }

    pub fn fixture_git(cwd: &Path, args: &[&str]) {
        let result = crate::git_binary::command()
            .current_dir(cwd)
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .args([
                "-c",
                "user.name=Office Test",
                "-c",
                "user.email=office@example.test",
                "-c",
                "core.hooksPath=/dev/null",
            ])
            .args(args)
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
    }

    pub fn skipped(feature: &str) {
        eprintln!(
            "SKIP {}: installed Git does not support {feature}",
            thread::current().name().unwrap_or("Git test")
        );
    }

    fn supports_option(command: &[&str], option: &str) -> bool {
        let output = crate::git_binary::command()
            .env("LC_ALL", "C")
            .args(command)
            .arg("-h")
            .output()
            .unwrap();
        // Direct help exits successfully in Git 2.56 and with usage status in older Git.
        assert!(matches!(output.status.code(), Some(0 | 129)), "{output:?}");
        String::from_utf8_lossy(&output.stdout).contains(option)
            || String::from_utf8_lossy(&output.stderr).contains(option)
    }

    #[test]
    fn legacy_rev_parse_requires_file_refs_in_repository_config() {
        for (config, expected) in [
            (&b"core.repositoryformatversion\n0\0"[..], true),
            (&b"extensions.refstorage\nfiles\0"[..], true),
            (&b"extensions.refstorage\nreftable\0"[..], false),
            (&b"extensions.refstorage\0"[..], false),
        ] {
            let fixture = Fixture::new(false);
            let old_git = fixture.dir.path().join("legacy-git");
            fs::write(&old_git, b"case \"$1\" in rev-parse) printf '%s\\n' \"$2\" ;; config) cat legacy-config ;; *) exit 1 ;; esac\n").unwrap();
            fs::write(fixture.repo.join("legacy-config"), config).unwrap();
            let can_use_files = files_refs(|args| {
                // Git for Windows has its `sh` for aliases, and it is not on the search path.
                #[cfg(windows)]
                let mut shell = {
                    let mut git = crate::git_binary::command();
                    let script = crate::test_support::sh_path(&old_git);
                    git.args(["-c", &format!("alias.legacy=!sh '{script}'"), "legacy"]);
                    git
                };
                #[cfg(unix)]
                let mut shell = {
                    let mut shell = Command::new("/bin/sh");
                    shell.arg(&old_git);
                    shell
                };
                let output = shell.args(args).current_dir(&fixture.repo).output()?;
                assert!(output.status.success());
                Ok(output.stdout)
            });
            assert_eq!(can_use_files.unwrap(), expected);
        }
    }

    #[test]
    fn registers_valid_git_projects_and_restores_existing_linked_worktrees() {
        registers_linked_worktree(&[]);
    }

    #[test]
    fn registers_a_linked_worktree_with_relative_paths() {
        if !supports_option(&["worktree", "add"], "relative-paths") {
            skipped("relative worktrees (Git 2.48)");
            return;
        }
        registers_linked_worktree(&["--relative-paths"]);
    }

    fn registers_linked_worktree(options: &[&str]) {
        let f = Fixture::new(true);
        let sibling = f.repo.with_file_name("existing linked");
        let args = [
            &["worktree", "add", "--detach"][..],
            options,
            &["--", sibling.to_str().unwrap(), "HEAD"],
        ]
        .concat();
        fixture_git(&f.repo, &args);
        let workspace = f.workspace();
        let child = f.repo.join("inside");
        fs::create_dir(&child).unwrap();
        assert_eq!(
            workspace.register(&child).unwrap_err().code,
            Code::NotTopFolder
        );
        assert_eq!(workspace.snapshot(false).unwrap().project_count, 0);
        workspace.register(&sibling).unwrap();
        workspace.register(&f.repo).unwrap();
        let restored = f.workspace().snapshot(false).unwrap();
        assert_eq!(restored.project_count, 1);
        assert_eq!(restored.rooms.len(), 2);
        assert!(restored.warnings.is_empty());
        assert!(restored
            .rooms
            .iter()
            .all(|room| room.project == "sample checkout"));
        let linked = restored
            .rooms
            .iter()
            .find(|room| room.path == sibling)
            .unwrap();
        assert_eq!(linked.branch, None);
        assert!(matches!(linked.state, crate::terminal::Status::Idle));
        assert_eq!(f.workspace().resolve(&linked.id).unwrap().path, sibling);
        assert!(workspace.resolve(sibling.to_str().unwrap()).is_err());
        assert!(workspace.resolve(&"a".repeat(64)).is_err());
    }

    #[test]
    fn linked_checkout_with_separate_metadata_explains_how_to_add_the_primary() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("checkout");
        let admin = dir.path().join("metadata");
        let linked = dir.path().join("linked");
        fs::create_dir(&root).unwrap();
        let root = canonical(&root).unwrap();
        fixture_git(
            &root,
            &[
                "init",
                "-q",
                "-b",
                "main",
                "--template=",
                "--separate-git-dir",
                admin.to_str().unwrap(),
            ],
        );
        Fixture::commit(&root);
        fixture_git(
            &root,
            &[
                "worktree",
                "add",
                "-b",
                "side",
                "--",
                linked.to_str().unwrap(),
            ],
        );
        let linked = canonical(&linked).unwrap();
        let workspace = Workspace::new(dir.path().join("app"), Known::default());
        let id = workspace.register(&linked).unwrap();
        let snapshot = workspace.snapshot(false).unwrap();
        assert_eq!(snapshot.rooms.len(), 1);
        assert_eq!(snapshot.rooms[0].path, linked);
        let warnings = serde_json::to_value(&snapshot.warnings).unwrap();
        assert_eq!(warnings[0]["fault"]["code"], "separatePrimaryUnknown");
        assert_eq!(workspace.register(&root).unwrap(), id);
        let fixed = workspace.snapshot(false).unwrap();
        assert_eq!(fixed.rooms.len(), 2);
        assert!(fixed.warnings.is_empty());
    }

    #[test]
    fn registers_a_primary_checkout_with_separate_git_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("checkout");
        let admin = dir.path().join("separate metadata");
        fs::create_dir(&root).unwrap();
        let root = canonical(&root).unwrap();
        fixture_git(
            &root,
            &[
                "init",
                "-q",
                "-b",
                "main",
                "--template=",
                "--separate-git-dir",
                admin.to_str().unwrap(),
            ],
        );
        Fixture::commit(&root);
        let workspace = Workspace::new(dir.path().join("app"), Known::default());
        workspace.register(&root).unwrap();
        let base = workspace.snapshot(false).unwrap().rooms.remove(0);
        assert_eq!(base.path, root);
        let second = workspace.create(&base.id, "feature").unwrap();
        workspace.register(&second.path).unwrap();
        let snapshot = workspace.snapshot(false).unwrap();
        assert_eq!(snapshot.project_count, 1);
        assert_eq!(snapshot.rooms.len(), 2);
        assert!(snapshot.warnings.is_empty());
        assert!(workspace.resolve(&base.id).is_ok());
    }

    #[test]
    fn refuses_a_base_that_changed_since_the_create_dialog_was_opened() {
        let f = Fixture::new(true);
        let main = f.register();
        let workspace = f.workspace();
        assert_eq!(main.branch.as_deref(), Some("main"));
        let shown = workspace.start(&main.id).unwrap();
        fixture_git(&f.repo, &["switch", "-c", "outside"]);
        // A different branch naming the same commit also requires confirmation.
        assert_eq!(
            workspace
                .create_confirmed(&main.id, "new-branch", &shown)
                .err()
                .unwrap()
                .code,
            Code::WorktreeBaseChanged,
        );
        fs::write(f.repo.join("readme.txt"), "different commit\n").unwrap();
        fixture_git(&f.repo, &["commit", "-qam", "outside", "--no-gpg-sign"]);
        assert_eq!(
            workspace
                .create_confirmed(&main.id, "new-branch", &shown)
                .err()
                .unwrap()
                .code,
            Code::WorktreeBaseChanged,
        );
        assert_eq!(workspace.snapshot(true).unwrap().rooms.len(), 1);
        let updated = workspace.start(&main.id).unwrap();
        let made = workspace
            .create_confirmed(&main.id, "new-branch", &updated)
            .unwrap();
        assert_eq!(workspace.start(&made.id).unwrap().commit, updated.commit);
    }

    #[test]
    fn a_failed_checkout_leaves_no_branch_and_can_retry_the_same_name() {
        let f = Fixture::new(true);
        fs::write(f.repo.join(".gitattributes"), "readme.txt filter=test\n").unwrap();
        fixture_git(&f.repo, &["add", ".gitattributes"]);
        fixture_git(&f.repo, &["commit", "-qm", "filter", "--no-gpg-sign"]);
        fixture_git(&f.repo, &["config", "filter.test.smudge", "false"]);
        fixture_git(&f.repo, &["config", "filter.test.required", "true"]);
        let main = f.register();
        let workspace = f.workspace();
        assert!(workspace.create(&main.id, "retry").is_err());
        let refs = git(
            &f.repo,
            &["for-each-ref", "--format=%(refname)", "refs/heads/retry"],
            Duration::from_secs(5),
        )
        .unwrap();
        assert!(refs.is_empty(), "checkout failure created the branch");
        assert_eq!(workspace.snapshot(true).unwrap().rooms.len(), 1);
        fixture_git(&f.repo, &["config", "--unset", "filter.test.required"]);
        assert_eq!(
            workspace
                .create(&main.id, "retry")
                .unwrap()
                .branch
                .as_deref(),
            Some("retry")
        );
    }

    #[test]
    fn checkout_uses_the_confirmed_commit_even_if_head_moves_after_validation() {
        let f = Fixture::new(true);
        fixture_git(&f.repo, &["switch", "-c", "outside"]);
        fs::write(f.repo.join("readme.txt"), "different commit\n").unwrap();
        fixture_git(&f.repo, &["commit", "-qam", "outside", "--no-gpg-sign"]);
        fixture_git(&f.repo, &["switch", "main"]);
        let main = f.register();
        let workspace = f.workspace();
        let shown = workspace.start(&main.id).unwrap();
        let repo = f.repo.clone();
        BEFORE_CHECKOUT.set(Some(Box::new(move || {
            fixture_git(&repo, &["switch", "outside"])
        })));
        let made = workspace
            .create_confirmed(&main.id, "pinned", &shown)
            .unwrap();
        assert_eq!(workspace.start(&made.id).unwrap().commit, shown.commit);
        assert_eq!(
            fs::read_to_string(made.path.join("readme.txt")).unwrap(),
            "original\n"
        );
    }

    #[test]
    fn preserves_an_external_branch_created_while_checkout_is_starting() {
        let f = Fixture::new(true);
        fs::write(f.repo.join("readme.txt"), "later commit\n").unwrap();
        fixture_git(&f.repo, &["commit", "-qam", "later", "--no-gpg-sign"]);
        let main = f.register();
        let workspace = f.workspace();
        let repo = f.repo.clone();
        BEFORE_CHECKOUT.set(Some(Box::new(move || {
            fixture_git(&repo, &["branch", "outside", "main^"])
        })));
        let error = workspace.create(&main.id, "outside").err().unwrap();
        assert_eq!(error.code, Code::WorktreePartlyCreated);
        let output = git(
            &f.repo,
            &["rev-parse", "refs/heads/outside"],
            Duration::from_secs(5),
        )
        .unwrap();
        assert_eq!(
            output,
            git(&f.repo, &["rev-parse", "main^"], Duration::from_secs(5)).unwrap()
        );
        let path = Path::new(error.value.as_deref().unwrap());
        let snapshot = workspace.snapshot(true).unwrap();
        let detached = snapshot
            .rooms
            .iter()
            .find(|room| room.path == path)
            .unwrap();
        assert_eq!(detached.branch, None);
        assert_eq!(
            workspace.start(&detached.id).unwrap().commit,
            workspace.start(&main.id).unwrap().commit
        );
    }

    #[test]
    fn workspace_names_produce_valid_readable_branches() {
        let f = Fixture::new(true);
        let room = f.register();
        let workspace = f.workspace();
        for (name, expected) in [
            ("  새 숲 🍃 기록  ", "새-숲-기록"),
            ("Field notes", "Field-notes"),
            ("🍄🪴", "workspace"),
            ("-- ... @{} / ? *", "workspace"),
            ("HEAD", "workspace-HEAD"),
            ("con", "workspace-con"),
        ] {
            assert_eq!(
                workspace.suggested_branch(&room.id, name).unwrap(),
                expected
            );
        }
        let korean = workspace
            .create_spot(
                &room.id,
                "새 숲 🍃 기록",
                None,
                &workspace.start(&room.id).unwrap(),
                None,
            )
            .unwrap()
            .room;
        assert_eq!(korean.name, "새 숲 🍃 기록");
        assert_eq!(korean.branch.as_deref(), Some("새-숲-기록"));
        assert_eq!(korean.path.file_name().unwrap(), "새-숲-기록");
        let long = workspace
            .suggested_branch(&room.id, &"한".repeat(256))
            .unwrap();
        assert_eq!(long, "한".repeat(26));
        for invalid in ["", "  ", "with\ncontrol", &"a".repeat(257)] {
            assert_eq!(
                workspace
                    .suggested_branch(&room.id, invalid)
                    .unwrap_err()
                    .code,
                Code::BadWorkspaceName
            );
        }
    }

    #[test]
    fn workspace_creation_allocates_around_existing_folders_and_branches_concurrently() {
        let f = Fixture::new(true);
        let main = f.register();
        let workspace = f.workspace();
        let expected = workspace.start(&main.id).unwrap();
        fixture_git(&f.repo, &["branch", "Field-notes/topic"]);
        let parent = f.data.join("worktrees").join(&main.project_id);
        let occupied = parent.join("Field-notes-2");
        fs::create_dir_all(&occupied).unwrap();
        assert_eq!(
            workspace.suggested_branch(&main.id, "Field notes").unwrap(),
            "Field-notes-3"
        );

        let barrier = Barrier::new(2);
        let branches = thread::scope(|scope| {
            let run = || {
                let workspace = f.workspace();
                barrier.wait();
                let made = workspace
                    .create_spot(&main.id, "Field notes", None, &expected, None)
                    .unwrap()
                    .room;
                assert_eq!(made.name, "Field notes");
                let branch = made.branch.unwrap();
                assert_eq!(made.path.file_name().unwrap(), branch.as_str());
                branch
            };
            let a = scope.spawn(run);
            let b = scope.spawn(run);
            let mut branches = [a.join().unwrap(), b.join().unwrap()];
            branches.sort();
            branches
        });
        assert_eq!(branches, ["Field-notes-3", "Field-notes-4"]);
        assert!(occupied.is_dir());
    }

    #[test]
    fn typed_workspace_label_survives_restart_and_older_checkouts_use_the_folder() {
        let f = Fixture::new(true);
        let main = f.register();
        let workspace = f.workspace();
        let legacy = f.repo.parent().unwrap().join("legacy-checkout");
        fixture_git(
            &f.repo,
            &["worktree", "add", "-b", "old", legacy.to_str().unwrap()],
        );
        let expected = workspace.start(&main.id).unwrap();
        let typed = "  한글 이름 🍃  ";
        let created = workspace
            .create_spot(&main.id, typed, Some("review/spring"), &expected, None)
            .unwrap()
            .room;
        assert_eq!(created.name, typed);
        assert_eq!(created.branch.as_deref(), Some("review/spring"));
        drop(workspace);

        let restarted = Workspace::new(f.data.clone(), Known::default());
        let snapshot = restarted.snapshot(true).unwrap();
        let label = |id: &str| {
            snapshot
                .rooms
                .iter()
                .find(|room| room.id == id)
                .unwrap()
                .name
                .as_str()
        };
        assert_eq!(label(&created.id), typed);
        assert_eq!(label(&main.id), main.name);
        assert!(snapshot
            .rooms
            .iter()
            .any(|room| room.name == "legacy-checkout"));

        let tree = restarted.resolve(&created.id).unwrap();
        fs::write(tree.label_record(), b"broken").unwrap();
        assert_eq!(
            f.workspace().resolve(&created.id).unwrap().room().name,
            "review-spring"
        );
    }

    #[test]
    fn worktree_creation_checks_base_failure_retry_and_simultaneous_requests() {
        let f = Fixture::new(false);
        let main = f.register();
        let workspace = f.workspace();
        let unborn = Start {
            branch: main.branch.clone(),
            commit: "1".repeat(40),
        };
        assert!(workspace
            .create_confirmed(&main.id, "--force", &unborn)
            .is_err());
        assert_eq!(
            workspace.start(&main.id).unwrap_err().code,
            Code::WorktreeNoCommit
        );
        assert!(workspace
            .create_confirmed(&main.id, "feature", &unborn)
            .is_err());
        assert_eq!(workspace.snapshot(false).unwrap().rooms.len(), 1);
        Fixture::commit(&f.repo);

        let barrier = Barrier::new(2);
        let (one, two) = thread::scope(|scope| {
            let run = || {
                barrier.wait();
                workspace.create(&main.id, "feature")
            };
            let one = scope.spawn(run);
            let two = scope.spawn(run);
            (one.join().unwrap(), two.join().unwrap())
        });
        let (created, failure) = if one.is_ok() { (one, two) } else { (two, one) };
        let created = created.unwrap();
        assert!(failure.is_err());
        assert_eq!(created.branch.as_deref(), Some("feature"));
        assert_eq!(
            fs::read_to_string(created.path.join("readme.txt")).unwrap(),
            "original\n"
        );
        assert_eq!(workspace.snapshot(false).unwrap().rooms.len(), 2);
        let another = workspace.create(&created.id, "second").unwrap();
        assert!(workspace.resolve(&another.id).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn does_not_replace_the_project_list_when_opening_it_is_temporarily_denied() {
        use std::os::unix::fs::PermissionsExt;
        let fixture = Fixture::new(true);
        fixture.register();
        let registry = fixture.data.join("projects.json");
        let previous = fs::read(&registry).unwrap();
        fs::set_permissions(&registry, fs::Permissions::from_mode(0o000)).unwrap();
        let result = fixture.workspace().register(&fixture.repo);
        fs::set_permissions(&registry, fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(result.unwrap_err().code, Code::ProjectsUnreadable);
        assert_eq!(fs::read(&registry).unwrap(), previous);
    }

    #[test]
    fn can_register_again_after_preserving_a_damaged_project_file() {
        let fixture = Fixture::new(true);
        fixture.register();
        let registry = fixture.data.join("projects.json");
        fs::write(&registry, b"[damaged").unwrap();
        assert!(fixture.workspace().snapshot(false).is_err());
        fixture.workspace().register(&fixture.repo).unwrap();
        assert_eq!(fixture.workspace().snapshot(false).unwrap().rooms.len(), 1);
        assert!(fs::read_dir(&fixture.data).unwrap().flatten().any(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with("projects-damaged-")
                && fs::read(entry.path().join("projects.json"))
                    .is_ok_and(|bytes| bytes == b"[damaged")
        }));
    }

    /// Another repository next to the one of the fixture.
    fn beside(fixture: &Fixture) -> PathBuf {
        let repo = fixture.repo.parent().unwrap().join("another checkout");
        fs::create_dir(&repo).unwrap();
        fixture_git(&repo, &["init", "-q", "-b", "main", "--template="]);
        Fixture::commit(&repo);
        repo
    }

    #[test]
    fn going_to_the_public_version_and_back_loses_no_project() {
        let fixture = Fixture::new(true);
        let first = fixture.register();
        let second = beside(&fixture);
        let workspace = fixture.workspace();
        let registry = fixture.data.join("projects.json");
        let old = || published::read::<Vec<published::Project>>(&registry).unwrap();

        // The public version writes the list, without a format.
        published::store(&registry, &old()).unwrap();
        let unmarked = fs::read(&registry).unwrap();
        assert!(!String::from_utf8_lossy(&unmarked).contains("format"));
        let listed = workspace.snapshot(true).unwrap();
        assert_eq!(listed.rooms[0].id, first.id);
        assert!(listed.warnings.is_empty());
        // Reading changes nothing.
        assert_eq!(fs::read(&registry).unwrap(), unmarked);
        assert!(published::backups(&fixture.data, "projects").is_empty());

        // This version adds one. What was there is kept first.
        workspace.register(&second).unwrap();
        assert_eq!(
            published::backups(&fixture.data, "projects"),
            [("projects-backup-1.json".to_owned(), unmarked)]
        );
        let marked: Vec<serde_json::Value> = published::read(&registry).unwrap();
        assert_eq!(marked.len(), 2);
        assert!(marked.iter().all(|entry| entry["format"] == 1));

        // The public version sees both, and what it writes is whole again here.
        let both = old();
        assert_eq!(both.len(), 2);
        published::store(&registry, &both).unwrap();
        assert_eq!(workspace.snapshot(true).unwrap().rooms.len(), 2);
        workspace.unregister(&first.project_id, false).unwrap();
        assert_eq!(old(), both[1..]);
        assert_eq!(published::backups(&fixture.data, "projects").len(), 2);
    }

    #[test]
    fn a_newer_project_list_is_used_but_never_replaced() {
        let fixture = Fixture::new(true);
        let room = fixture.register();
        let second = beside(&fixture);
        let workspace = fixture.workspace();
        let registry = fixture.data.join("projects.json");
        let mut entries: Vec<serde_json::Value> = published::read(&registry).unwrap();
        entries[0]["format"] = 2.into();
        entries[0]["later"] = "only a newer version knows".into();
        let readable = serde_json::to_vec(&entries).unwrap();
        let other = br#"{"format": 2, "projects": {}}"#.to_vec();
        let not_changed = Fault::because(Code::Storage, Code::ProjectsNewer.into());
        for newer in [&readable, &other] {
            fs::write(&registry, newer).unwrap();
            let refused = workspace.register(&second).unwrap_err();
            assert_eq!(refused, not_changed);
            assert_eq!(&fs::read(&registry).unwrap(), newer);
        }
        let failed = workspace.snapshot(true).err().unwrap();
        assert_eq!(failed, Code::ProjectsNewer.into());

        // Its projects stay in use, with a word on why the list cannot change.
        fs::write(&registry, &readable).unwrap();
        let refused = workspace.unregister(&room.project_id, false).unwrap_err();
        assert_eq!(refused, not_changed);
        assert_eq!(fs::read(&registry).unwrap(), readable);
        let listed = workspace.snapshot(true).unwrap();
        assert_eq!(listed.rooms[0].id, room.id);
        let said = serde_json::to_value(&listed.warnings).unwrap();
        assert_eq!(said[0]["fault"]["code"], "projectsNewer");
        assert!(workspace.resolve(&room.id).is_ok());
        workspace.back_up();
        assert_eq!(saved(&fixture).len(), 1);
        for kept in ["projects-damaged-", "projects-backup-"] {
            assert!(published::names(&fixture.data, kept).is_empty());
        }
    }

    /// The lists of projects kept for a restore by name, with what is in them.
    fn saved(fixture: &Fixture) -> Vec<(String, Vec<u8>)> {
        let mut names = published::names(&fixture.data, "projects-saved-");
        names.sort();
        let read = |name: String| (name.clone(), fs::read(fixture.data.join(name)).unwrap());
        names.into_iter().map(read).collect()
    }

    /// Damages the list where it is, and answers with the names that come back.
    fn damaged_and_restored(fixture: &Fixture) -> Vec<String> {
        let workspace = fixture.workspace();
        let registry = fixture.data.join("projects.json");
        fs::write(&registry, b"[damaged").unwrap();
        let shown = workspace.damage().unwrap().unwrap();
        let kept = workspace.restore(&shown.stamp).unwrap().unwrap();
        assert_eq!(fs::read(kept).unwrap(), b"[damaged");
        let shown = shown.backup.unwrap().projects.into_iter();
        let names: Vec<_> = shown.map(|one| one.name).collect();
        let listed = workspace.snapshot(true).unwrap().projects.into_iter();
        assert_eq!(listed.map(|one| one.name).collect::<Vec<_>>(), names);
        names
    }

    #[test]
    fn a_damaged_list_goes_back_to_the_last_one_that_was_saved() {
        let fixture = Fixture::new(true);
        let workspace = fixture.workspace();
        let first = label(&fixture.repo);
        // The first project of a new user, in a list that never had another format.
        let room = fixture.register();
        assert_eq!(damaged_and_restored(&fixture), [first.as_str()]);
        let second = beside(&fixture);
        workspace.register(&second).unwrap();
        assert_eq!(damaged_and_restored(&fixture), [first, label(&second)]);
        workspace.unregister(&room.project_id, false).unwrap();
        assert_eq!(damaged_and_restored(&fixture), [label(&second)]);
        // Each list once: neither the restore nor another registration of the same project adds one.
        workspace.register(&second).unwrap();
        assert_eq!(saved(&fixture).len(), 3);
        assert!(published::backups(&fixture.data, "projects").is_empty());
    }

    #[test]
    fn a_list_without_a_backup_gets_one_when_the_app_starts() {
        let fixture = Fixture::new(true);
        let workspace = fixture.workspace();
        // There may be no list at all.
        workspace.back_up();
        fixture.register();
        let registry = fixture.data.join("projects.json");
        // As the version before this one left it, a while ago.
        fs::remove_file(fixture.data.join("projects-saved-1.json")).unwrap();
        let time = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        crate::test_support::set_modified(&registry, time);
        let list = fs::read(&registry).unwrap();

        for _ in 0..2 {
            workspace.back_up();
            assert_eq!(
                saved(&fixture),
                [("projects-saved-1.json".to_owned(), list.clone())]
            );
            assert_eq!(fs::read(&registry).unwrap(), list);
            // From when the list was saved, and not from when it was copied.
            let copy = fs::metadata(fixture.data.join("projects-saved-1.json")).unwrap();
            assert_eq!(copy.modified().unwrap(), time);
        }
        fs::write(&registry, b"[damaged").unwrap();
        let shown = workspace.damage().unwrap().unwrap().backup.unwrap();
        assert_eq!(shown.saved, 1_700_000_000_000);
        // Starting with a damaged list leaves everything to the user.
        workspace.back_up();
        assert_eq!(saved(&fixture).len(), 1);
        assert_eq!(fs::read(&registry).unwrap(), b"[damaged");
    }

    #[test]
    fn a_failed_backup_does_not_make_a_saved_list_a_failure() {
        let fixture = Fixture::new(true);
        let room = fixture.register();
        let second = beside(&fixture);
        let workspace = fixture.workspace();
        // No number is left after this one.
        let last = fixture
            .data
            .join(format!("projects-saved-{}.json", u64::MAX));
        fs::write(&last, "[]").unwrap();
        let before = saved(&fixture);
        let id = workspace.register(&second).unwrap();
        assert_eq!(workspace.snapshot(true).unwrap().project_count, 2);
        workspace.unregister(&room.project_id, false).unwrap();
        let listed = workspace.snapshot(true).unwrap().projects;
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, id);
        assert_eq!(saved(&fixture), before);
        // The next start makes up for it.
        fs::remove_file(last).unwrap();
        workspace.back_up();
        assert_eq!(damaged_and_restored(&fixture), [label(&second)]);
    }

    /// Two projects in a list of the public version, which became a backup when it was changed. The
    /// version before this one made no other.
    fn backed_up(fixture: &Fixture) -> (Room, PathBuf) {
        let first = fixture.register();
        let second = beside(fixture);
        let workspace = fixture.workspace();
        workspace.register(&second).unwrap();
        let registry = fixture.data.join("projects.json");
        let list: Vec<published::Project> = published::read(&registry).unwrap();
        published::store(&registry, &list).unwrap();
        workspace.unregister(&first.project_id, false).unwrap();
        assert_eq!(published::backups(&fixture.data, "projects").len(), 1);
        for (name, _) in saved(fixture) {
            fs::remove_file(fixture.data.join(name)).unwrap();
        }
        (first, second)
    }

    #[test]
    fn a_damaged_project_list_goes_back_to_its_backup() {
        let fixture = Fixture::new(true);
        let (first, second) = backed_up(&fixture);
        let workspace = fixture.workspace();
        let registry = fixture.data.join("projects.json");
        assert!(workspace.damage().unwrap().is_none());
        fs::write(&registry, b"[damaged").unwrap();
        // One of the folders is gone by now.
        fs::remove_dir_all(&second).unwrap();

        let failed = workspace.snapshot(false).err().unwrap();
        assert_eq!(failed.code, Code::ProjectsDamaged);
        let shown = workspace.damage().unwrap().unwrap();
        let backup = shown.backup.unwrap();
        let projects: Vec<_> = backup.projects.iter().map(|one| &one.path).collect();
        assert_eq!(projects, [&fixture.repo, &second]);
        let file = fs::metadata(fixture.data.join("projects-backup-1.json")).unwrap();
        let saved = file.modified().unwrap().duration_since(UNIX_EPOCH).unwrap();
        assert_eq!(u128::from(backup.saved), saved.as_millis());
        // Looking changes nothing.
        assert_eq!(fs::read(&registry).unwrap(), b"[damaged");
        assert!(published::names(&fixture.data, "projects-damaged-").is_empty());

        let kept = workspace.restore(&shown.stamp).unwrap().unwrap();
        assert_eq!(fs::read(&kept).unwrap(), b"[damaged");
        assert!(kept.starts_with(&fixture.data));
        // The same app shows them, the one that is gone with its reason.
        let listed = workspace.snapshot(false).unwrap();
        assert_eq!(listed.project_count, 2);
        assert_eq!(listed.rooms.len(), 1);
        assert_eq!(listed.rooms[0].id, first.id);
        let problems = listed.projects.iter().map(|one| &one.problem);
        let codes: Vec<_> = problems
            .map(|one| one.as_ref().map(|one| one.code))
            .collect();
        assert_eq!(codes, [None, Some(Code::RepositoryMissing)]);
        assert_eq!(published::backups(&fixture.data, "projects").len(), 1);
        // A second answer to the same question finds nothing to restore.
        let again = workspace.restore(&shown.stamp).unwrap_err();
        assert_eq!(again, Code::ProjectsChanged.into());
    }

    #[test]
    fn missing_project_list_offers_a_backup_and_never_replaces_a_new_list() {
        let fixture = Fixture::new(true);
        let workspace = fixture.workspace();
        assert_eq!(workspace.snapshot(false).unwrap().project_count, 0);
        fixture.register();
        let registry = fixture.data.join("projects.json");
        let saved = fs::read(&registry).unwrap();
        fs::remove_file(&registry).unwrap();
        workspace.back_up();
        assert!(workspace.snapshot(false).is_err());
        let shown = workspace.damage().unwrap().unwrap();
        assert_eq!(shown.backup.unwrap().projects.len(), 1);

        fs::write(&registry, b"[]").unwrap();
        assert_eq!(
            workspace.restore(&shown.stamp).unwrap_err().code,
            Code::ProjectsChanged
        );
        assert_eq!(fs::read(&registry).unwrap(), b"[]");
        fs::remove_file(&registry).unwrap();
        workspace.restore(&shown.stamp).unwrap();
        assert_eq!(fs::read(&registry).unwrap(), saved);
    }

    #[test]
    fn removing_the_last_project_keeps_old_backups_without_offering_them_on_loss() {
        let fixture = Fixture::new(true);
        let project = fixture.register();
        let registry = fixture.data.join("projects.json");
        let workspace = fixture.workspace();
        let before = saved(&fixture);
        workspace.unregister(&project.project_id, false).unwrap();
        fs::remove_file(registry).unwrap();
        assert_eq!(workspace.snapshot(false).unwrap().project_count, 0);
        assert!(workspace.damage().unwrap().is_none());
        assert_eq!(
            saved(&fixture)
                .into_iter()
                .filter(|(_, bytes)| bytes != b"[]")
                .collect::<Vec<_>>(),
            before
        );
    }

    #[test]
    fn failure_to_record_an_empty_backup_keeps_the_last_project_registered() {
        let fixture = Fixture::new(true);
        let project = fixture.register();
        let workspace = fixture.workspace();
        let registry = fixture.data.join("projects.json");
        let before = fs::read(&registry).unwrap();
        // The backup sequence has no free number for the empty list.
        fs::write(
            fixture
                .data
                .join(format!("projects-saved-{}.json", u64::MAX)),
            &before,
        )
        .unwrap();
        assert!(workspace.unregister(&project.project_id, false).is_err());
        assert_eq!(fs::read(registry).unwrap(), before);
    }

    #[test]
    fn without_a_backup_a_damaged_project_list_stays() {
        let fixture = Fixture::new(true);
        fixture.register();
        fs::remove_file(fixture.data.join("projects-saved-1.json")).unwrap();
        let registry = fixture.data.join("projects.json");
        fs::write(&registry, b"[damaged").unwrap();
        let shown = fixture.workspace().damage().unwrap().unwrap();
        assert!(shown.backup.is_none());
        let refused = fixture.workspace().restore(&shown.stamp).unwrap_err();
        assert_eq!(refused, Code::ProjectsChanged.into());
        assert_eq!(fs::read(&registry).unwrap(), b"[damaged");
    }

    #[cfg(unix)]
    #[test]
    fn a_newer_or_unreadable_project_list_is_not_offered_a_backup() {
        use std::os::unix::fs::PermissionsExt;
        let fixture = Fixture::new(true);
        backed_up(&fixture);
        let workspace = fixture.workspace();
        let registry = fixture.data.join("projects.json");
        let healthy = fs::read(&registry).unwrap();
        let mut entries: Vec<serde_json::Value> = published::read(&registry).unwrap();
        entries[0]["format"] = 2.into();
        let readable = serde_json::to_vec(&entries).unwrap();
        for newer in [readable.as_slice(), br#"{"format": 2, "projects": {}}"#] {
            fs::write(&registry, newer).unwrap();
            assert!(workspace.damage().unwrap().is_none());
            assert!(workspace.restore("").is_err());
            assert_eq!(fs::read(&registry).unwrap(), newer);
        }

        // Also when it was damaged and shown before it could not be read any more.
        fs::write(&registry, b"[damaged").unwrap();
        let shown = workspace.damage().unwrap().unwrap().stamp;
        let mode = |mode| fs::set_permissions(&registry, fs::Permissions::from_mode(mode)).unwrap();
        mode(0o000);
        let codes = [
            workspace.snapshot(false).err().unwrap().code,
            workspace.damage().err().unwrap().code,
        ];
        let refused = workspace.restore(&shown);
        mode(0o600);
        assert_eq!(codes, [Code::ProjectsUnreadable; 2]);
        assert!(refused.is_err());
        assert_eq!(fs::read(&registry).unwrap(), b"[damaged");
        fs::write(&registry, healthy).unwrap();
        assert_eq!(workspace.snapshot(false).unwrap().project_count, 1);
        assert!(published::names(&fixture.data, "projects-damaged-").is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_that_cannot_be_written_keeps_the_project_list() {
        use std::os::unix::fs::PermissionsExt;
        let fixture = Fixture::new(true);
        fixture.register();
        let second = beside(&fixture);
        let workspace = fixture.workspace();
        let registry = fixture.data.join("projects.json");
        let old: Vec<published::Project> = published::read(&registry).unwrap();
        published::store(&registry, &old).unwrap();
        let before = (
            fs::read(&registry).unwrap(),
            published::names(&fixture.data, ""),
        );
        let mode =
            |mode| fs::set_permissions(&fixture.data, fs::Permissions::from_mode(mode)).unwrap();
        mode(0o500);
        let refused = workspace.register(&second);
        mode(0o700);
        assert_eq!(refused.unwrap_err().code, Code::Storage);
        let after = (
            fs::read(&registry).unwrap(),
            published::names(&fixture.data, ""),
        );
        assert_eq!(after, before);
        workspace.register(&second).unwrap();
        assert_eq!(workspace.snapshot(true).unwrap().rooms.len(), 2);
    }

    #[test]
    fn replacement_and_move_cannot_reuse_old_worktree_or_editor_identity() {
        let f = Fixture::new(true);
        let main = f.register();
        let workspace = f.workspace();
        let tree = workspace.create(&main.id, "feature").unwrap();
        let verified = workspace.resolve(&tree.id).unwrap();
        let root = editor::Root::worktree(&verified);
        let saved = editor::read(root, "readme.txt").unwrap();
        let moved = tree.path.with_file_name("moved feature");
        fixture_git(
            &f.repo,
            &[
                "worktree",
                "move",
                tree.path.to_str().unwrap(),
                moved.to_str().unwrap(),
            ],
        );
        fs::create_dir(&tree.path).unwrap();
        fs::write(tree.path.join("readme.txt"), "replacement\n").unwrap();

        assert!(verified.verify().is_err());
        assert!(workspace.resolve(&tree.id).is_err());
        assert!(editor::read(root, "readme.txt").is_err());
        let error = editor::Editor::default()
            .save(&f.data, root, "readme.txt", &saved.version, "draft")
            .unwrap_err();
        assert_eq!(
            serde_json::to_value(error).unwrap()["code"],
            "worktreeChanged"
        );
        assert_eq!(
            fs::read_to_string(tree.path.join("readme.txt")).unwrap(),
            "replacement\n"
        );
        assert_eq!(
            fs::read_to_string(moved.join("readme.txt")).unwrap(),
            "original
"
        );

        let refreshed = workspace.snapshot(false).unwrap();
        let moved_room = refreshed
            .rooms
            .iter()
            .find(|room| room.path == moved)
            .unwrap();
        assert_ne!(moved_room.id, tree.id);
    }

    #[test]
    fn a_replaced_git_directory_requires_explicit_registration() {
        let f = Fixture::new(true);
        let main = f.register();
        let workspace = f.workspace();
        fs::rename(f.repo.join(".git"), f.repo.join("old-git")).unwrap();
        fixture_git(&f.repo, &["init", "-q", "-b", "main", "--template="]);
        let snapshot = workspace.snapshot(false).unwrap();
        assert_eq!(snapshot.project_count, 1);
        assert_eq!(snapshot.warnings.len(), 1);
        assert!(snapshot.rooms.is_empty());
        assert!(workspace.resolve(&main.id).is_err());
        workspace.register(&f.repo).unwrap();
        assert_ne!(workspace.snapshot(false).unwrap().rooms[0].id, main.id);
    }

    type Seen = (PathBuf, (u64, u64), (i64, i64), u32, Vec<u8>);

    /// Every file and folder below `dir` with what a change to it would show.
    fn on_disk(dir: &Path) -> Vec<Seen> {
        let mut found = Vec::new();
        let mut left = vec![dir.to_owned()];
        while let Some(path) = left.pop() {
            let metadata = fs::symlink_metadata(&path).unwrap();
            let bytes = if metadata.is_file() {
                fs::read(&path).unwrap()
            } else {
                Vec::new()
            };
            if metadata.is_dir() {
                left.extend(fs::read_dir(&path).unwrap().map(|one| one.unwrap().path()));
            }
            let seen = crate::test_support::seen(&path);
            found.push((path, seen.identity, seen.modified, seen.mode, bytes));
        }
        found.sort();
        found
    }

    #[test]
    fn unregistering_changes_only_the_list() {
        let f = Fixture::new(true);
        let main = f.register();
        let workspace = f.workspace();
        // One worktree of Mossband's own and one of the user's, with work that is not committed.
        let own = workspace.create(&main.id, "feature").unwrap();
        fs::write(own.path.join("draft.txt"), "draft\n").unwrap();
        let linked = f.repo.with_file_name("linked");
        fixture_git(
            &f.repo,
            &[
                "worktree",
                "add",
                "-b",
                "side",
                "--",
                linked.to_str().unwrap(),
                "HEAD",
            ],
        );
        let other = f.repo.with_file_name("other");
        fs::create_dir(&other).unwrap();
        fixture_git(&other, &["init", "-q", "-b", "main", "--template="]);
        Fixture::commit(&other);
        let other_id = workspace.register(&other).unwrap();

        let tree = workspace.resolve(&own.id).unwrap();
        let worktrees = f.data.join("worktrees");
        let state = || [&f.repo, &linked, &other, &worktrees].map(|dir| on_disk(dir));
        let before = state();
        assert!(workspace.unregister(&main.project_id, true).is_err());
        assert_eq!(workspace.snapshot(false).unwrap().project_count, 2);
        workspace.unregister(&main.project_id, false).unwrap();
        assert!(before == state(), "a file on disk changed");

        let snapshot = workspace.snapshot(false).unwrap();
        assert_eq!(snapshot.project_count, 1);
        assert_eq!(snapshot.projects[0].id, other_id);
        assert!(snapshot.warnings.is_empty());
        assert!(snapshot
            .rooms
            .iter()
            .all(|room| room.project_id == other_id));
        assert!(workspace.resolve(&own.id).is_err());
        assert!(workspace.check_registered(&tree).is_err());
        // Asking twice removes nothing else.
        assert!(workspace.unregister(&main.project_id, false).is_err());
        assert_eq!(workspace.snapshot(false).unwrap().project_count, 1);

        // Registering again brings every worktree back as it was.
        assert_eq!(workspace.register(&f.repo).unwrap(), main.project_id);
        assert!(workspace.check_registered(&tree).is_ok());
        assert!(workspace.resolve(&own.id).is_ok());
        assert_eq!(workspace.snapshot(false).unwrap().rooms.len(), 4);
        assert!(before == state(), "a file on disk changed");
    }

    #[cfg(unix)]
    #[test]
    fn a_moved_deleted_or_replaced_repository_says_why_and_can_be_ended() {
        let f = Fixture::new(true);
        let main = f.register();
        let workspace = f.workspace();
        let problem = || {
            workspace.snapshot(false).unwrap().projects[0]
                .problem
                .clone()
        };
        assert_eq!(problem(), None);

        // A deleted worktree says how Git forgets it. The project itself is fine.
        let gone = workspace.create(&main.id, "gone").unwrap();
        fs::remove_dir_all(&gone.path).unwrap();
        let warnings = workspace.snapshot(false).unwrap().warnings;
        assert_eq!(warnings.len(), 1);
        assert_eq!(warnings[0].fault.code, Code::WorktreeMissing);
        assert_eq!(problem(), None);
        fixture_git(&f.repo, &["worktree", "prune"]);
        assert!(workspace.snapshot(false).unwrap().warnings.is_empty());

        // Moved: registering the new place ends the warning, under the same id.
        let moved = f.repo.with_file_name("moved");
        fs::rename(&f.repo, &moved).unwrap();
        assert_eq!(problem().unwrap().code, Code::RepositoryMissing);
        assert_eq!(workspace.snapshot(false).unwrap().projects[0].path, f.repo);
        assert_eq!(workspace.register(&moved).unwrap(), main.project_id);
        let snapshot = workspace.snapshot(false).unwrap();
        assert_eq!((snapshot.project_count, snapshot.warnings.len()), (1, 0));
        assert_eq!(snapshot.projects[0].path, moved);

        // The same repository, reached by a link from its registered path.
        let beside = moved.with_file_name("beside");
        fs::rename(&moved, &beside).unwrap();
        std::os::unix::fs::symlink(&beside, &moved).unwrap();
        assert_eq!(problem().unwrap().code, Code::RepositoryMoved);
        fs::remove_file(&moved).unwrap();
        fs::rename(&beside, &moved).unwrap();
        assert_eq!(problem(), None);

        // Replaced: another repository is there now, so the old entry stays until it is removed.
        fs::rename(moved.join(".git"), moved.join("old-git")).unwrap();
        fixture_git(&moved, &["init", "-q", "-b", "main", "--template="]);
        assert_eq!(problem().unwrap().code, Code::RepositoryReplaced);
        assert_ne!(workspace.register(&moved).unwrap(), main.project_id);
        assert_eq!(workspace.snapshot(false).unwrap().project_count, 2);
        workspace.unregister(&main.project_id, true).unwrap();
        let snapshot = workspace.snapshot(false).unwrap();
        assert_eq!((snapshot.project_count, snapshot.warnings.len()), (1, 0));

        // Deleted: only taking it off the list ends the warning.
        fs::remove_dir_all(&moved).unwrap();
        let id = workspace.snapshot(false).unwrap().projects[0].id.clone();
        assert_eq!(problem().unwrap().code, Code::RepositoryMissing);
        workspace.unregister(&id, false).unwrap();
        let snapshot = workspace.snapshot(false).unwrap();
        assert_eq!((snapshot.project_count, snapshot.warnings.len()), (0, 0));
    }

    #[test]
    fn git_is_asked_again_only_for_a_change_or_on_request() {
        let f = Fixture::new(true);
        let base = f.register();
        let workspace = f.workspace();
        for name in ["one", "two"] {
            workspace.create(&base.id, name).unwrap();
        }
        // Many branches make a long config, and Finder leaves files of its own.
        let config = f.repo.join(".git/config");
        let mut text = fs::read_to_string(&config).unwrap();
        for index in 0..300 {
            text += &format!("[branch \"feature-{index}\"]\n\tremote = origin\n");
        }
        fs::write(&config, text).unwrap();
        fs::write(f.repo.join(".git/worktrees/.DS_Store"), "").unwrap();
        let (first, asked) = runs(|| workspace.snapshot(false).unwrap());
        assert_eq!((first.rooms.len(), asked), (3, 4));
        // Every command of the window has a workspace of its own.
        let ((), asked) = runs(|| {
            for _ in 0..20 {
                assert_eq!(f.workspace().snapshot(false).unwrap().rooms.len(), 3);
                f.workspace().resolve(&first.rooms[1].id).unwrap();
                assert!(f.workspace().resolve(&"a".repeat(64)).is_err());
            }
        });
        assert_eq!(asked, 0);
        // A commit changes no worktree. Newer Git may prune stray files from .git/worktrees
        // in the maintenance that follows a commit, which is a change of its own.
        fixture_git(&f.repo, &["config", "maintenance.auto", "false"]);
        workspace.snapshot(false).unwrap();
        fs::write(f.repo.join("readme.txt"), "second\n").unwrap();
        fixture_git(&f.repo, &["commit", "-qam", "second", "--no-gpg-sign"]);
        assert_eq!(runs(|| workspace.snapshot(false).unwrap()).1, 0);
        assert_eq!(runs(|| workspace.snapshot(true).unwrap()).1, 4);
        assert_eq!(runs(|| workspace.snapshot(false).unwrap()).1, 0);
    }

    #[test]
    fn every_change_from_outside_is_in_the_next_list() {
        let f = Fixture::new(true);
        f.register();
        let path = |name: &str| f.repo.parent().unwrap().join(name);
        let text = |name: &str| path(name).to_str().unwrap().to_owned();
        let git = |args: &[&str]| fixture_git(&f.repo, args);
        let changes: [(&str, &dyn Fn()); 15] = [
            ("nothing", &|| ()),
            ("add", &|| {
                git(&["worktree", "add", "-qb", "one", &text("one")])
            }),
            ("add another", &|| {
                git(&["worktree", "add", "-qb", "two", &text("two")])
            }),
            ("switch", &|| git(&["switch", "-qc", "topic"])),
            ("rename", &|| git(&["branch", "-m", "topic", "other"])),
            ("detach", &|| {
                fixture_git(&path("one"), &["switch", "-q", "--detach"])
            }),
            ("switch in a worktree", &|| {
                fixture_git(&path("one"), &["switch", "-qc", "late"])
            }),
            ("move with git", &|| {
                git(&["worktree", "move", &text("one"), &text("three")])
            }),
            ("move by hand", &|| {
                fs::rename(path("three"), path("four")).unwrap()
            }),
            ("move back", &|| {
                fs::rename(path("four"), path("three")).unwrap()
            }),
            ("lock", &|| git(&["worktree", "lock", &text("three")])),
            ("lose a locked one", &|| {
                fs::remove_dir_all(path("three")).unwrap()
            }),
            ("unlock", &|| git(&["worktree", "unlock", &text("three")])),
            ("prune", &|| git(&["worktree", "prune"])),
            ("remove", &|| git(&["worktree", "remove", &text("two")])),
        ];
        let json = |snapshot: Snapshot| serde_json::to_value(snapshot).unwrap();
        for (name, change) in changes {
            change();
            let seen = json(f.workspace().snapshot(false).unwrap());
            let new = Workspace::new(f.data.clone(), Known::default());
            assert_eq!(seen, json(new.snapshot(false).unwrap()), "{name}");
            let again = runs(|| f.workspace().snapshot(false).unwrap());
            assert_eq!((json(again.0), again.1), (seen, 0), "{name}");
        }
        // The repository itself.
        fs::rename(&f.repo, path("moved")).unwrap();
        assert!(f.workspace().snapshot(false).unwrap().rooms.is_empty());
        fs::rename(path("moved"), &f.repo).unwrap();
        assert_eq!(f.workspace().snapshot(false).unwrap().rooms.len(), 1);
    }

    #[test]
    fn a_primary_checkout_that_comes_back_beside_its_metadata_is_seen() {
        let f = Fixture::new(false);
        let (root, metadata) = (f.dir.path().join("root"), f.dir.path().join("metadata"));
        fixture_git(
            f.dir.path(),
            &[
                "init",
                "-q",
                "--separate-git-dir",
                metadata.to_str().unwrap(),
                root.to_str().unwrap(),
            ],
        );
        let workspace = f.workspace();
        workspace.register(&root).unwrap();
        assert_eq!(workspace.snapshot(false).unwrap().rooms.len(), 1);
        let away = f.dir.path().join("away");
        fs::rename(&root, &away).unwrap();
        assert_eq!(workspace.snapshot(false).unwrap().warnings.len(), 1);
        fs::rename(&away, &root).unwrap();
        assert_eq!(workspace.snapshot(false).unwrap().rooms.len(), 1);
    }

    #[test]
    fn a_branch_kept_in_a_reftable_is_seen() {
        if !supports_option(&["init"], "ref-format") {
            skipped("reftable repositories (Git 2.45)");
            return;
        }
        let f = Fixture::new(false);
        let repo = f.dir.path().join("tables");
        fixture_git(
            f.dir.path(),
            &[
                "init",
                "-q",
                "-b",
                "main",
                "--ref-format=reftable",
                "tables",
            ],
        );
        Fixture::commit(&repo);
        let workspace = f.workspace();
        workspace.register(&canonical(&repo).unwrap()).unwrap();
        let branch = || {
            workspace
                .snapshot(false)
                .unwrap()
                .rooms
                .remove(0)
                .branch
                .unwrap()
        };
        assert_eq!(branch(), "main");
        fixture_git(&repo, &["switch", "-qc", "topic"]);
        assert_eq!(runs(branch), ("topic".into(), 2));
        assert_eq!(runs(branch), ("topic".into(), 0));
    }

    #[test]
    fn what_cannot_be_watched_is_asked_every_time() {
        let f = Fixture::new(true);
        f.register();
        let workspace = f.workspace();
        let asked = || runs(|| assert_eq!(workspace.snapshot(false).unwrap().rooms.len(), 1)).1;
        assert_eq!((asked(), asked()), (0, 0));
        // Git does not read it, but Mossband cannot tell.
        fs::create_dir(f.repo.join(".git/config.worktree")).unwrap();
        assert_eq!((asked(), asked(), asked()), (2, 2, 2));
        fs::remove_dir(f.repo.join(".git/config.worktree")).unwrap();
        assert_eq!((asked(), asked()), (2, 0));
        // An answer that failed is no answer to keep.
        let git = f.repo.join(".git");
        fixture_git(&f.repo, &["worktree", "add", "-qb", "broken", "../broken"]);
        fs::write(f.repo.parent().unwrap().join("broken/.git"), "nonsense").unwrap();
        assert!(git.exists());
        assert_eq!((asked(), asked()), (3, 3));
    }

    #[test]
    fn a_change_while_git_runs_is_asked_about_once_more() {
        let f = Fixture::new(true);
        f.register();
        let workspace = f.workspace();
        let repo = f.repo.clone();
        MEANWHILE.set(Some(Box::new(move || {
            fixture_git(&repo, &["switch", "-qc", "late"]);
        })));
        let branch = || {
            workspace
                .snapshot(false)
                .unwrap()
                .rooms
                .remove(0)
                .branch
                .unwrap()
        };
        workspace.snapshot(true).unwrap();
        assert_eq!(runs(branch), ("late".into(), 2));
        assert_eq!(runs(branch), ("late".into(), 0));
    }

    #[test]
    fn what_changes_back_after_git_read_it_is_not_kept() {
        let f = Fixture::new(true);
        let linked = f.repo.with_file_name("linked");
        fixture_git(
            &f.repo,
            &["worktree", "add", "-qb", "feat", linked.to_str().unwrap()],
        );
        f.register();
        let workspace = f.workspace();
        let seen = |fresh| {
            let rooms = workspace.snapshot(fresh).unwrap().rooms;
            let main = rooms.iter().find(|room| room.path == f.repo).unwrap();
            (main.branch.clone().unwrap(), rooms.len())
        };
        // Git sees another branch only while it lists the worktrees.
        let repo = f.repo.clone();
        MEANWHILE.set(Some(Box::new(move || {
            fixture_git(&repo, &["switch", "-qc", "side"]);
            MEANWHILE.set(Some(Box::new(move || {
                fixture_git(&repo, &["switch", "-q", "main"]);
            })));
        })));
        assert_eq!(seen(true).0, "side");
        assert_eq!(seen(false), ("main".into(), 2));
        // A folder that was away while Git looked.
        let away = f.repo.with_file_name("away");
        let (from, to) = (linked.clone(), away.clone());
        MEANWHILE.set(Some(Box::new(move || fs::rename(from, to).unwrap())));
        assert_eq!(seen(true).1, 1);
        fs::rename(away, linked).unwrap();
        assert_eq!(seen(false).1, 2);
    }

    #[test]
    fn a_repository_that_broke_is_not_shown_from_memory() {
        for part in ["objects", "refs"] {
            let f = Fixture::new(true);
            f.register();
            let workspace = f.workspace();
            assert_eq!(workspace.snapshot(false).unwrap().rooms.len(), 1);
            let git = f.repo.join(".git");
            fs::rename(git.join(part), git.join("gone")).unwrap();
            assert_eq!(workspace.snapshot(false).unwrap().rooms.len(), 0, "{part}");
        }
    }

    #[test]
    fn a_failure_serves_everyone_who_waited_for_it() {
        let f = Fixture::new(true);
        let id = f.register().project_id;
        fs::write(f.repo.join(".git/config"), "[nonsense").unwrap();
        let workspace = f.workspace();
        workspace.snapshot(false).unwrap();
        let entry = Arc::clone(&workspace.known.projects.lock().unwrap()[&id]);
        // An earlier look is still under way when they come.
        let held = entry.last.lock().unwrap();
        let asked: usize = thread::scope(|scope| {
            let requests: Vec<_> = (0..4)
                .map(|_| scope.spawn(|| runs(|| workspace.snapshot(false).unwrap()).1))
                .collect();
            thread::sleep(Duration::from_millis(300));
            drop(held);
            requests.into_iter().map(|one| one.join().unwrap()).sum()
        });
        assert_eq!(asked, 1);
        // Later it is asked again.
        assert_eq!(runs(|| workspace.snapshot(false).unwrap()).1, 1);
    }

    #[test]
    fn simultaneous_requests_share_one_answer() {
        let f = Fixture::new(true);
        f.register();
        fixture_git(&f.repo, &["switch", "-qc", "topic"]);
        let start = Barrier::new(4);
        let asked: usize = thread::scope(|scope| {
            let requests: Vec<_> = (0..4)
                .map(|_| {
                    scope.spawn(|| {
                        start.wait();
                        runs(|| f.workspace().snapshot(false).unwrap()).1
                    })
                })
                .collect();
            requests.into_iter().map(|one| one.join().unwrap()).sum()
        });
        assert_eq!(asked, 2);
    }

    #[test]
    fn every_form_of_a_drive_path_is_the_one_that_is_stored() {
        for form in [
            r"C:\Users\a b\.git",
            "C:/Users/a b/.git",
            "c:/Users/a b/.git",
            r"\\?\C:\Users\a b\.git",
            r"\\?\c:\Users\a b\.git",
        ] {
            assert_eq!(
                drive_path(form).as_deref(),
                Some(r"C:\Users\a b\.git"),
                "{form}"
            );
        }
        assert_eq!(drive_path(r"\\?\D:\").as_deref(), Some(r"D:\"));
    }

    #[test]
    fn network_device_and_relative_paths_are_refused() {
        for form in [
            r"\\server\share\repo",
            "//server/share/repo",
            r"\\?\UNC\server\share\repo",
            "//?/UNC/server/share/repo",
            r"\\.\C:\repo",
            r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\repo",
            "C:repo",
            "C:",
            r"\repo",
            "/repo",
            "repo",
            "",
        ] {
            assert_eq!(drive_path(form), None, "{form}");
        }
    }

    #[test]
    fn a_name_that_means_another_in_the_plain_form_is_refused() {
        for form in [
            r"\\?\C:\a\old.",
            r"\\?\C:\a\old ",
            r"\\?\C:\old.\a",
            r"\\?\C:\a\nul",
            r"\\?\C:\a\Com1.txt",
            r"\\?\C:\a\aux .txt",
            "C:/a/../b",
        ] {
            assert_eq!(drive_path(form), None, "{form}");
        }
        for form in [r"C:\a\HEAD", r"C:\a\.git", r"C:\a\console"] {
            assert_eq!(drive_path(form).as_deref(), Some(form));
        }
    }

    #[test]
    fn an_identity_with_a_part_missing_is_none() {
        assert!(full_identity((1, 2), Some(3)).is_some());
        assert!(full_identity((1, 2), None).is_none());
        assert!(full_identity((1, 0), Some(3)).is_none());
        assert!(full_identity((1, u64::MAX), Some(3)).is_none());
    }

    #[cfg(windows)]
    #[test]
    fn a_folder_made_anew_at_the_same_path_is_not_the_old_one() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("checkout");
        fs::create_dir(&path).unwrap();
        let (plain, old) = directory(&path).unwrap();
        assert!(!plain.to_str().unwrap().starts_with(r"\\"));
        assert_eq!(from_git(&plain.to_str().unwrap().replace('\\', "/")), plain);
        fs::rename(&path, dir.path().join("moved")).unwrap();
        assert!(directory(&path).is_err());
        fs::create_dir(&path).unwrap();
        assert!(directory(&path).unwrap().1 != old);
    }

    #[cfg(windows)]
    #[test]
    fn a_lock_is_refused_while_another_has_it() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = Workspace::new(dir.path().to_owned(), Known::default());
        let lock = workspace.try_lock("record.lock").unwrap();
        assert!(workspace.try_lock("record.lock").is_err());
        drop(lock);
        assert!(workspace.try_lock("record.lock").is_ok());
    }
}
