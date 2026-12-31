//! Only the publication and rollback exchanges touch the real index. Between them Git
//! owns the normal index and locks, so all four hooks see Git's usual partial commit.

use super::*;
use std::io::{self, Write};
use transaction::{index_bytes, index_version, same_file, store};

const PREFIX: &str = "mossband-native-index-";

#[cfg(unix)]
fn sync_admin(path: &Path) -> io::Result<()> {
    File::open(path)?.sync_all()
}

#[cfg(windows)]
fn sync_admin(path: &Path) -> io::Result<()> {
    crate::held_folder::sync(&crate::held_folder::open(path)?)
}

#[cfg(test)]
thread_local! {
    pub(in crate::workspace::changes::commit) static AFTER_SWAP: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
}

#[derive(Default, Deserialize, Serialize)]
pub(super) struct Stage {
    added: BTreeMap<String, String>,
    installed: Option<IndexProof>,
    #[serde(default)]
    unverified: bool,
    swap: Option<Swap>,
    pub retained: Vec<String>,
}

#[derive(Deserialize, Serialize)]
struct Swap {
    name: String,
    index: IndexProof,
    armed: bool,
}

#[derive(Clone, Deserialize, Serialize)]
struct IndexProof {
    identity: Identity,
    version: String,
}

impl IndexProof {
    fn matches(&self, index: &Path, version: &str) -> Result<bool, Fault> {
        Ok(self.version == version && same_file(index, &self.identity)?)
    }
}

impl Stage {
    pub(super) fn pending(&self) -> bool {
        !self.added.is_empty() || self.swap.is_some()
    }

    fn owns_index(&self, index: &Path, version: &str) -> Result<bool, Fault> {
        // Another Git writer can explicitly stage the exact same entry. Its
        // inode change invalidates our proof even if the entry still matches.
        self.installed
            .as_ref()
            .map_or(Ok(false), |proof| proof.matches(index, version))
    }
}

pub(super) fn add(
    git: &ReadGit<'_>,
    record: &Path,
    review: &Review,
    attempt: &mut Attempt,
    new_paths: &[String],
) -> Result<(), Fault> {
    let shadow = git.shadow.path().join("index");
    let source = index_version(&index_bytes(&shadow)?);
    let before = rows(git)?;
    let mut args = vec!["add", "--"];
    args.extend(new_paths.iter().map(String::as_str));
    git.run(&args, true, false)?;
    let after = rows(git)?;
    if new_paths
        .iter()
        .any(|name| before.contains_key(name.as_bytes()))
        || !staging(&before).eq(staging(&after)
            .filter(|(name, _)| !new_paths.iter().any(|path| path.as_bytes() == *name)))
    {
        return Err(Code::CommitIndex.into());
    }
    let mut added = BTreeMap::new();
    for name in new_paths {
        let expected = attempt
            .selected
            .get(name)
            .and_then(Option::as_ref)
            .ok_or(Code::CommitIndex)?;
        let row = after.get(name.as_bytes()).ok_or(Code::CommitIndex)?;
        let prefix = format!("H {} {} 0\t{}\0", expected.mode, expected.object, name);
        if !row.staged.starts_with(prefix.as_bytes()) {
            return Err(Fault::with(Code::CommitChanged, name));
        }
        added.insert(name.clone(), index_version(&row.full));
    }
    attempt.stage.added = added;
    exchange(
        git.tree,
        record,
        attempt,
        &source,
        &index_bytes(&shadow)?,
        Some(review),
    )
}

pub(super) fn finish(
    tree: &Worktree,
    record: &Path,
    attempt: &mut Attempt,
    published: bool,
) -> Result<(), Fault> {
    if !attempt.stage.pending() {
        return Ok(());
    }
    tree.verify_git()?;
    discard_swap(tree, record, attempt)?;
    if (attempt.stage.installed.is_some() || attempt.stage.unverified) && !published {
        let git = ReadGit::open(tree)?;
        let shadow = git.shadow.path().join("index");
        let source = index_version(&index_bytes(&shadow)?);
        let owns_index = attempt
            .stage
            .owns_index(&tree.admin.join("index"), &source)?;
        let before = rows(&git)?;
        let mut retained = Vec::new();
        let mut remove = Vec::new();
        for (name, version) in &attempt.stage.added {
            if allowed(name.as_bytes()) != Some(name) {
                return Err(Code::CommitUnknown.into());
            }
            if let Some(row) = before.get(name.as_bytes()) {
                if owns_index && index_version(&row.full) == *version {
                    remove.push(name);
                } else {
                    retained.push(display(name.as_bytes()));
                }
            }
        }
        attempt.stage.retained = retained;
        if !remove.is_empty() {
            let mut input = Vec::new();
            let zeros = "0".repeat(attempt.old_head.len());
            for name in &remove {
                input.extend(format!("0 {zeros}\t{name}\0").bytes());
            }
            git.run_with_input(
                &["update-index", "-z", "--index-info"],
                true,
                false,
                Some(input),
            )?;
            let after = rows(&git)?;
            if !staging(&before)
                .filter(|(name, _)| !remove.iter().any(|path| path.as_bytes() == *name))
                .eq(staging(&after))
            {
                return Err(Code::CommitIndex.into());
            }
            exchange(tree, record, attempt, &source, &index_bytes(&shadow)?, None)?;
        }
    }
    attempt.stage.added.clear();
    store(record, attempt)
}

fn exchange(
    tree: &Worktree,
    record: &Path,
    attempt: &mut Attempt,
    source: &str,
    after: &[u8],
    review: Option<&Review>,
) -> Result<(), Fault> {
    tree.verify_git()?;
    let index = tree.admin.join("index");
    let lock = tree.admin.join("index.lock");
    let mut staged = tempfile::Builder::new()
        .prefix(PREFIX)
        .tempfile_in(&tree.admin)?;
    staged
        .as_file()
        .set_permissions(transaction::regular(&index)?.metadata()?.permissions())?;
    staged.write_all(after)?;
    staged.as_file().sync_all()?;
    sync_admin(&tree.admin)?;
    attempt.stage.swap = Some(Swap {
        name: staged
            .path()
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or(Code::CommitIndex)?
            .into(),
        index: IndexProof {
            #[cfg(unix)]
            identity: Identity::of(&staged.as_file().metadata()?),
            #[cfg(windows)]
            identity: Identity::of_open(staged.as_file())?,
            version: index_version(after),
        },
        armed: false,
    });
    store(record, attempt)?;
    let (_, saved) = staged.keep().map_err(|error| error.error)?;
    fs::hard_link(&saved, &lock).map_err(|error| {
        if error.kind() == io::ErrorKind::AlreadyExists {
            Fault::from(Code::CommitLocked)
        } else {
            error.into()
        }
    })?;
    sync_admin(&tree.admin)?;
    if let Some(review) = review {
        recheck(&ReadGit::open(tree)?, review, true)?;
    }
    attempt
        .stage
        .swap
        .as_mut()
        .ok_or(Code::CommitUnknown)?
        .armed = true;
    store(record, attempt)?;
    tree.verify_git()?;
    let swap = attempt.stage.swap.as_ref().ok_or(Code::CommitUnknown)?;
    if index_version(&index_bytes(&index)?) != source
        || !same_file(&lock, &swap.index.identity)?
        || review.is_none() && !attempt.stage.owns_index(&index, source)?
    {
        return Err(Code::CommitIndex.into());
    }
    fs::rename(lock, index)?;
    #[cfg(test)]
    AFTER_SWAP.with(|callback| {
        if let Some(callback) = callback.take() {
            callback();
        }
    });
    sync_admin(&tree.admin)?;
    if review.is_some() {
        attempt.stage.installed = Some(swap.index.clone());
    }
    discard_swap(tree, record, attempt)
}

fn discard_swap(tree: &Worktree, record: &Path, attempt: &mut Attempt) -> Result<(), Fault> {
    let Some(swap) = &attempt.stage.swap else {
        return Ok(());
    };
    if !swap.name.starts_with(PREFIX) || swap.name.contains(['/', '\\']) {
        return Err(Code::CommitUnknown.into());
    }
    let saved = tree.admin.join(&swap.name);
    let lock = tree.admin.join("index.lock");
    let identity = swap.index.identity.clone();
    let owns_lock = same_file(&lock, &identity)?;
    if swap.armed {
        if !owns_lock && attempt.stage.installed.is_none() {
            // A crash can follow rename but precede the journal write. The retained
            // hard link proves publication only while the real index has our inode.
            if same_file(&tree.admin.join("index"), &identity)? {
                attempt.stage.installed = Some(swap.index.clone());
            } else {
                attempt.stage.unverified = true;
            }
        }
        attempt
            .stage
            .swap
            .as_mut()
            .ok_or(Code::CommitUnknown)?
            .armed = false;
        store(record, attempt)?;
    }
    for path in [lock, saved] {
        if same_file(&path, &identity)? {
            fs::remove_file(path)?;
        }
    }
    sync_admin(&tree.admin)?;
    attempt.stage.swap = None;
    store(record, attempt)
}

#[derive(Default)]
struct IndexEntry {
    full: Vec<u8>,
    staged: Vec<u8>,
}

fn staging(rows: &BTreeMap<Vec<u8>, IndexEntry>) -> impl Iterator<Item = (&[u8], &[u8])> {
    rows.iter()
        .map(|(name, row)| (name.as_slice(), row.staged.as_slice()))
}

// A Git index write can refresh or invalidate stat cache data for unrelated
// entries. Compare stages and flags for those, and use the full entry to decide
// whether a selected entry still belongs to us.
fn rows(git: &ReadGit<'_>) -> Result<BTreeMap<Vec<u8>, IndexEntry>, Fault> {
    let listing = git.run(&["ls-files", "--stage", "-v", "-z", "--debug"], true, false)?;
    let mut input = listing.as_slice();
    let mut rows = BTreeMap::<Vec<u8>, IndexEntry>::new();
    while !input.is_empty() {
        let tab = input
            .iter()
            .position(|byte| *byte == b'\t')
            .ok_or(Code::GitUnreadable)?;
        let name_len = input[tab + 1..]
            .iter()
            .position(|byte| *byte == 0)
            .ok_or(Code::GitUnreadable)?;
        let name_end = tab + 1 + name_len;
        let name = input[tab + 1..name_end].to_vec();
        let mut tail = &input[name_end + 1..];
        let mut flags = None;
        for prefix in ["  ctime: ", "  mtime: ", "  dev: ", "  uid: ", "  size: "] {
            let newline = tail
                .iter()
                .position(|byte| *byte == b'\n')
                .ok_or(Code::GitUnreadable)?;
            let (line, remaining) = tail.split_at(newline + 1);
            if !line.starts_with(prefix.as_bytes()) {
                return Err(Code::GitUnreadable.into());
            }
            if prefix == "  size: " {
                flags = line.split(|byte| *byte == b'\t').nth(1);
            }
            tail = remaining;
        }
        let row = rows.entry(name).or_default();
        row.full
            .extend_from_slice(&input[..input.len() - tail.len()]);
        row.staged.extend_from_slice(&input[..=name_end]);
        row.staged
            .extend_from_slice(flags.ok_or(Code::GitUnreadable)?);
        input = tail;
    }
    Ok(rows)
}
