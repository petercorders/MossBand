//! Import the old package's records before opening a window or starting background work.
use rustix::fs::{flock, renameat_with, FlockOperation, RenameFlags, CWD};
use std::{
    fs::{self, File, FileTimes, OpenOptions},
    io::{self, ErrorKind, Read},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::Path,
};

pub const RELEASE_ID: &str = "io.github.petercorders.mossband";
const LEGACY_ID: &str = "local.agentoffice.desktop";
const DONE: &str = ".legacy-imported";
const PENDING: &str = ".legacy-import-in-progress";
const STAGING: &str = ".mossband-copy-";
const WEBSITE_DATA: &str = "WebsiteData";
const GIT_RECORDS: [&str; 3] = ["commit-attempts", "push-attempts", "pull-attempts"];
// Modern WebKit uses Default (including its origin salt); older WebKit uses LocalStorage.
const WEB_STORAGE: [&str; 2] = ["Default", "LocalStorage"];

pub fn migrate(data: &Path, home: &Path) -> io::Result<()> {
    let old_data = data.with_file_name(LEGACY_ID);
    let webkit = home.join("Library/WebKit");
    import(
        &old_data,
        data,
        &webkit.join(LEGACY_ID).join(WEBSITE_DATA),
        &webkit.join(RELEASE_ID).join(WEBSITE_DATA),
    )
}

fn import(old: &Path, new: &Path, old_web: &Path, new_web: &Path) -> io::Result<()> {
    if exists(&new.join(DONE))? {
        return Ok(());
    }
    let pending = new.join(PENDING);
    let import_records = directory(old)? && (exists(&pending)? || !has_records(new)?);
    let import_web = directory(old_web)? && !exists(new_web)?;
    if import_records || import_web {
        // The old app holds this same lock while it can write. An offline backup with no
        // lock to contend for can be read as-is. Never create or write a file in the old store.
        let _legacy = lock_legacy(&old.join("instance.lock"))?;
        if import_records {
            // Commit and pull helpers can keep running after the old app exits.
            let _commit_helpers = lock_helpers(&old.join("commit-attempts"))?;
            let _pull_helpers = lock_helpers(&old.join("pull-attempts"))?;
            if exists(&pending)? {
                check_copied_journals(old, new)?;
            } else {
                mark(&pending)?;
            }
            for entry in fs::read_dir(old)? {
                let entry = entry?;
                if entry.file_name().to_str().is_some_and(record_name) {
                    copy_new(&entry.path(), &new.join(entry.file_name()))?;
                }
            }
        }
        if import_web {
            copy_webkit(old_web, new_web)?;
        }
    }
    // Even an empty or already populated destination is settled once. Later launches
    // must never reimport records the user removed since the first launch.
    mark(&new.join(DONE))
}

fn lock_legacy(path: &Path) -> io::Result<Option<File>> {
    match open_read_only(path) {
        Ok(file) => {
            if !file.metadata()?.is_file() {
                return Err(io::Error::other("invalid legacy instance lock"));
            }
            flock(&file, FlockOperation::NonBlockingLockExclusive)?;
            Ok(Some(file))
        }
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

fn lock_helpers(folder: &Path) -> io::Result<Vec<File>> {
    let mut locks = Vec::new();
    if directory(folder)? {
        for entry in fs::read_dir(folder)? {
            let path = entry?.path();
            if path
                .extension()
                .is_some_and(|extension| extension == "lock")
            {
                locks.extend(lock_legacy(&path)?);
            }
        }
    }
    Ok(locks)
}

fn check_copied_journals(old: &Path, new: &Path) -> io::Result<()> {
    for name in GIT_RECORDS {
        let destination = new.join(name);
        if exists(&destination)? && !same_journal(&old.join(name), &destination)? {
            return Err(io::Error::new(
                ErrorKind::InvalidData,
                "legacy Git records changed during an interrupted import",
            ));
        }
    }
    Ok(())
}

fn same_journal(source: &Path, destination: &Path) -> io::Result<bool> {
    let source_kind = match fs::symlink_metadata(source) {
        Ok(metadata) => metadata.file_type(),
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error),
    };
    let destination_kind = fs::symlink_metadata(destination)?.file_type();
    if source_kind != destination_kind || source_kind.is_symlink() {
        return Ok(false);
    }
    if source_kind.is_file() {
        let mut from = open_read_only(source)?;
        let mut to = open_read_only(destination)?;
        let mut remaining = from.metadata()?.len();
        if remaining != to.metadata()?.len() {
            return Ok(false);
        }
        let mut old = [0; 8192];
        let mut new = [0; 8192];
        while remaining > 0 {
            let count = remaining.min(old.len() as u64) as usize;
            from.read_exact(&mut old[..count])?;
            to.read_exact(&mut new[..count])?;
            if old[..count] != new[..count] {
                return Ok(false);
            }
            remaining -= count as u64;
        }
        return Ok(true);
    }
    if !source_kind.is_dir() {
        return Ok(false);
    }
    let names = |path: &Path| {
        fs::read_dir(path)?
            .map(|entry| entry.map(|entry| entry.file_name()))
            .collect::<io::Result<std::collections::BTreeSet<_>>>()
    };
    let source_names = names(source)?;
    if source_names != names(destination)? {
        return Ok(false);
    }
    for name in source_names {
        if !same_journal(&source.join(&name), &destination.join(&name))? {
            return Ok(false);
        }
    }
    Ok(true)
}

fn record_name(name: &str) -> bool {
    GIT_RECORDS.contains(&name)
        || matches!(
            name,
            "conversations-in-progress"
                | "editor-drafts"
                | "editor-draft-discard.pending"
                | "editor-recovery"
                | "forest-news.json"
        )
        || name.starts_with(".record-empty-")
        || [
            "projects",
            "conversations",
            "notifications",
            "worktree-agents",
        ]
        .iter()
        .any(|stem| {
            name.strip_prefix(stem).is_some_and(|tail| {
                tail == ".json"
                    || ["-saved-", "-backup-", "-damaged-", "-cleared.json"]
                        .iter()
                        .any(|prefix| tail.starts_with(prefix))
            })
        })
}

fn has_records(data: &Path) -> io::Result<bool> {
    for entry in fs::read_dir(data)? {
        if entry?
            .file_name()
            .to_str()
            .is_some_and(|name| name == "worktrees" || record_name(name))
        {
            return Ok(true);
        }
    }
    Ok(false)
}

fn directory(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_dir() => Ok(true),
        Ok(_) => Err(io::Error::other("expected a storage directory")),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

fn exists(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

fn open_read_only(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
}

fn mark(path: &Path) -> io::Result<()> {
    let parent = path.parent().expect("marker inside app data");
    let file = tempfile::NamedTempFile::new_in(parent)?;
    file.as_file().sync_all()?;
    publish(file.path(), path)
}

fn copy_new(source: &Path, destination: &Path) -> io::Result<()> {
    if exists(destination)? {
        return Ok(());
    }
    let stage = stage_at(destination)?;
    let item = stage.path().join("item");
    copy(source, &item)?;
    publish(&item, destination)
}

fn copy_webkit(source: &Path, destination: &Path) -> io::Result<()> {
    let stage = stage_at(destination)?;
    let item = stage.path().join("item");
    private_dir(&item)?;
    for name in WEB_STORAGE {
        let old = source.join(name);
        if directory(&old)? {
            copy(&old, &item.join(name))?;
        }
    }
    File::open(&item)?.sync_all()?;
    publish(&item, destination)
}

fn stage_at(destination: &Path) -> io::Result<tempfile::TempDir> {
    let parent = destination.parent().expect("storage has a parent");
    if !directory(parent)? {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(parent)?;
        if let Some(ancestor) = parent.parent() {
            File::open(ancestor)?.sync_all()?;
        }
    }
    tempfile::Builder::new().prefix(STAGING).tempdir_in(parent)
}

fn private_dir(path: &Path) -> io::Result<()> {
    fs::DirBuilder::new().mode(0o700).create(path)
}

fn copy(source: &Path, destination: &Path) -> io::Result<()> {
    let kind = fs::symlink_metadata(source)?.file_type();
    if kind.is_dir() {
        private_dir(destination)?;
        for entry in fs::read_dir(source)? {
            let entry = entry?;
            copy(&entry.path(), &destination.join(entry.file_name()))?;
        }
        return File::open(destination)?.sync_all();
    }
    if !kind.is_file() {
        return Err(io::Error::other(
            "unexpected link or special file in legacy storage",
        ));
    }
    let mut from = open_read_only(source)?;
    let mut to = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(destination)?;
    io::copy(&mut from, &mut to)?;
    if let Ok(modified) = from.metadata()?.modified() {
        to.set_times(FileTimes::new().set_modified(modified))?;
    }
    to.sync_all()
}

fn publish(staged: &Path, destination: &Path) -> io::Result<()> {
    match renameat_with(CWD, staged, CWD, destination, RenameFlags::NOREPLACE) {
        Ok(()) => File::open(destination.parent().expect("storage has a parent"))?.sync_all(),
        Err(rustix::io::Errno::EXIST | rustix::io::Errno::NOTEMPTY) => Ok(()),
        Err(error) => Err(error.into()),
    }
}

#[cfg(test)]
mod tests;
