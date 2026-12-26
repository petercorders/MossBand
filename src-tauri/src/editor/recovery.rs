//! Keep the displaced inode where an already open file descriptor can still write to it.

use super::{identity, snapshot, Snapshot, DIRECTORY};
use crate::fault::{Code, Fault};
use rustix::fs::{self, AtFlags, Dir, FileType, Mode, OFlags};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    ffi::{c_int, c_void, CStr},
    fs::File,
    io::{self, Read, Write},
    os::{fd::AsRawFd, unix::fs::MetadataExt},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, SystemTime},
};

const FOLDER: &str = "editor-recovery";
const PREVIOUS: &str = "previous";
const RECORD: &str = "record.json";
const COUNT_LIMIT: usize = 16;
const BYTE_LIMIT: u64 = 16 * 1024 * 1024;
const AGE_LIMIT: Duration = Duration::from_secs(7 * 24 * 60 * 60);
const RECORD_LIMIT: u64 = 64 * 1024;

#[derive(Serialize)]
pub struct Recovery {
    original: PathBuf,
    path: Option<PathBuf>,
    changed: bool,
    interrupted: bool,
}

#[derive(Deserialize, Serialize)]
struct Record {
    original: PathBuf,
    fingerprint: String,
    replacement: (u64, u64),
    prepared: String,
}

pub(super) struct Store {
    path: PathBuf,
    dir: File,
}

impl Store {
    fn open(data: &Path, base: &File) -> Result<Self, Fault> {
        let path = data.join(FOLDER);
        let dir = check_private(File::from(fs::openat(
            base,
            FOLDER,
            DIRECTORY,
            Mode::empty(),
        )?))?;
        Ok(Self { path, dir })
    }

    pub fn for_save(data: &Path, root: &File, device: u64) -> Result<Self, Fault> {
        let data = data.canonicalize().map_err(Fault::from)?;
        let base = File::from(fs::open(&data, DIRECTORY, Mode::empty())?);
        if inside(&base, identity(&root.metadata()?))? {
            return Err(Code::RecoveryUnavailable.into());
        }
        if base.metadata()?.dev() != device {
            return Err(Code::RecoveryVolume.into());
        }
        match fs::mkdirat(&base, FOLDER, Mode::RWXU) {
            Ok(()) | Err(rustix::io::Errno::EXIST) => (),
            Err(error) => return Err(error.into()),
        }
        let store = Self::open(&data, &base)?;
        if store.dir.metadata()?.dev() != device {
            return Err(Code::RecoveryVolume.into());
        }
        store.sweep(SystemTime::now(), false)?;
        Ok(store)
    }

    pub fn read(data: &Path) -> Result<Vec<Recovery>, Fault> {
        let store = (|| {
            let data = data.canonicalize().map_err(Fault::from)?;
            let base = File::from(fs::open(&data, DIRECTORY, Mode::empty())?);
            Self::open(&data, &base)
        })();
        match store {
            Ok(store) => store.sweep(SystemTime::now(), true),
            Err(error) if error.code == Code::FileMissing => Ok(vec![]),
            Err(error) => Err(error),
        }
    }

    pub fn stage(&self) -> Result<Stage<'_>, Fault> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        for _ in 0..64 {
            let name = format!(
                "save-{}-{:020}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            );
            match fs::mkdirat(&self.dir, name.as_str(), Mode::RWXU) {
                Ok(()) => (),
                Err(rustix::io::Errno::EXIST) => continue,
                Err(error) => return Err(error.into()),
            }
            let dir = fs::openat(&self.dir, name.as_str(), DIRECTORY, Mode::empty())
                .map(File::from)
                .map_err(Fault::from)
                .and_then(check_private);
            match dir {
                Ok(dir) => {
                    return Ok(Stage {
                        store: self,
                        name,
                        dir,
                        keep: false,
                    })
                }
                Err(error) => {
                    let _ = fs::unlinkat(&self.dir, name.as_str(), AtFlags::REMOVEDIR);
                    return Err(error);
                }
            }
        }
        Err(Code::RecoveryUnavailable.into())
    }

    pub fn sweep(&self, now: SystemTime, report: bool) -> Result<Vec<Recovery>, Fault> {
        let mut entries = Vec::new();
        for entry in Dir::read_from(&self.dir)? {
            let entry = entry?;
            let name = entry.file_name();
            if !name.to_bytes().starts_with(b"save-") {
                continue;
            }
            let Ok(dir) = fs::openat(&self.dir, name, DIRECTORY, Mode::empty()) else {
                continue;
            };
            let dir = check_private(File::from(dir))?;
            let created = dir.metadata()?.created()?;
            entries.push((created, name.to_owned(), dir));
        }
        entries.sort_by(|a, b| (&b.0, &b.1).cmp(&(&a.0, &a.1)));
        let mut used = 0;
        let mut count = 0;
        let mut recovery = Vec::new();
        for (created, name, dir) in entries {
            if count == COUNT_LIMIT
                || now
                    .duration_since(created)
                    .is_ok_and(|age| age >= AGE_LIMIT)
            {
                self.remove(&name, &dir)?;
                continue;
            }
            let stat = match fs::statat(&dir, PREVIOUS, AtFlags::SYMLINK_NOFOLLOW) {
                Ok(stat) => stat,
                Err(rustix::io::Errno::NOENT) => {
                    if let Some(record) = read_record(&dir)? {
                        count += 1;
                        if report {
                            recovery.push(Recovery {
                                original: record.original,
                                path: None,
                                changed: true,
                                interrupted: false,
                            });
                        }
                    } else {
                        self.remove(&name, &dir)?;
                    }
                    continue;
                }
                Err(error) => return Err(error.into()),
            };
            // A path may have been replaced by a directory during an exchange. Leave it alone.
            if FileType::from_raw_mode(stat.st_mode) != FileType::RegularFile {
                continue;
            }
            let bytes = payload_bytes(&stat);
            if bytes > BYTE_LIMIT {
                if let Some(record) = read_record(&dir)? {
                    fs::unlinkat(&dir, PREVIOUS, AtFlags::empty())?;
                    count += 1;
                    if report {
                        recovery.push(Recovery {
                            original: record.original,
                            path: None,
                            changed: true,
                            interrupted: false,
                        });
                    }
                } else {
                    self.remove(&name, &dir)?;
                }
                continue;
            }
            if bytes > BYTE_LIMIT - used {
                self.remove(&name, &dir)?;
                continue;
            }
            used += bytes;
            count += 1;
            if report {
                if let Some(record) = read_record(&dir)? {
                    // The prepared file may be the only surviving draft if the app stopped
                    // before the swap. Show it in history without calling it a late write.
                    let prepared = record.replacement == (stat.st_dev as u64, stat.st_ino);
                    let baseline = if prepared {
                        record.prepared
                    } else {
                        record.fingerprint
                    };
                    let changed = match snapshot(&dir, PREVIOUS, OFlags::RDONLY)
                        .and_then(|file| fingerprint(&file))
                    {
                        Ok(value) => value != baseline,
                        Err(_) => true,
                    };
                    let name = name.to_str().map_err(|_| Code::RecoveryUnavailable)?;
                    recovery.push(Recovery {
                        original: record.original,
                        path: Some(self.path.join(name).join(PREVIOUS)),
                        changed,
                        interrupted: prepared && !changed,
                    });
                }
            }
        }
        Ok(recovery)
    }

    fn remove(&self, name: &CStr, dir: &File) -> Result<(), Fault> {
        // Only remove the two entries this app creates, even in a malformed history folder.
        for entry in [PREVIOUS, RECORD] {
            match fs::unlinkat(dir, entry, AtFlags::empty()) {
                Ok(()) | Err(rustix::io::Errno::NOENT) => (),
                Err(error) => return Err(error.into()),
            }
        }
        fs::unlinkat(&self.dir, name, AtFlags::REMOVEDIR)?;
        Ok(())
    }
}

fn payload_bytes(stat: &fs::Stat) -> u64 {
    (stat.st_size as u64).max((stat.st_blocks as u64).saturating_mul(512))
}

fn inside(dir: &File, root: (u64, u64)) -> Result<bool, Fault> {
    let mut dir = dir.try_clone()?;
    for _ in 0..1024 {
        let here = identity(&dir.metadata()?);
        if here == root {
            return Ok(true);
        }
        dir = File::from(fs::openat(&dir, "..", DIRECTORY, Mode::empty())?);
        if here == identity(&dir.metadata()?) {
            return Ok(false);
        }
    }
    Err(Code::RecoveryUnavailable.into())
}

fn read_record(dir: &File) -> Result<Option<Record>, Fault> {
    let file = match fs::openat(
        dir,
        RECORD,
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
        Mode::empty(),
    ) {
        Ok(file) => File::from(file),
        Err(rustix::io::Errno::NOENT) => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let meta = file.metadata()?;
    if !meta.is_file() || meta.nlink() != 1 || meta.len() > RECORD_LIMIT {
        return Err(Code::RecoveryUnavailable.into());
    }
    let mut bytes = Vec::new();
    file.take(RECORD_LIMIT + 1).read_to_end(&mut bytes)?;
    // A failed write or sudden shutdown can leave a partial record. It will still expire.
    Ok(serde_json::from_slice(&bytes).ok())
}

pub(super) struct Stage<'a> {
    store: &'a Store,
    name: String,
    pub dir: File,
    keep: bool,
}

impl Stage<'_> {
    pub fn record(
        &self,
        original: &Path,
        fingerprint: String,
        replacement: (u64, u64),
        prepared: String,
    ) -> Result<(), Fault> {
        let record = Record {
            original: original.into(),
            fingerprint,
            replacement,
            prepared,
        };
        let bytes = serde_json::to_vec(&record)
            .map_err(|error| Fault::said(Code::RecoveryUnavailable, error))?;
        let mut file = File::from(fs::openat(
            &self.dir,
            RECORD,
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC,
            Mode::RUSR | Mode::WUSR,
        )?);
        file.write_all(&bytes)?;
        file.sync_all()?;
        self.dir.sync_all()?;
        self.store.dir.sync_all()?;
        Ok(())
    }

    pub fn swap(&mut self, parent: &File, name: &CStr) -> Result<(), Fault> {
        if unsafe {
            libc::renameatx_np(
                self.dir.as_raw_fd(),
                c"previous".as_ptr(),
                parent.as_raw_fd(),
                name.as_ptr(),
                libc::RENAME_SWAP,
            )
        } != 0
        {
            let error = io::Error::last_os_error();
            return Err(if error.raw_os_error() == Some(libc::EXDEV) {
                Code::RecoveryVolume.into()
            } else {
                error.into()
            });
        }
        self.keep = true;
        Ok(())
    }

    pub fn recovery(&self) -> Fault {
        if fs::statat(&self.dir, PREVIOUS, AtFlags::SYMLINK_NOFOLLOW)
            .is_ok_and(|stat| payload_bytes(&stat) > BYTE_LIMIT)
        {
            return Code::RecoveryTooLarge.into();
        }
        Fault::with(
            Code::SaveOverlapped,
            self.store.path.join(&self.name).join(PREVIOUS).display(),
        )
    }
}

impl Drop for Stage<'_> {
    fn drop(&mut self) {
        if !self.keep {
            let name = std::ffi::CString::new(self.name.as_str()).expect("generated name");
            let _ = self.store.remove(&name, &self.dir);
        } else {
            let _ = self.store.sweep(SystemTime::now(), false);
        }
    }
}

fn check_private(dir: File) -> Result<File, Fault> {
    let meta = dir.metadata()?;
    if meta.mode() & 0o077 != 0 || meta.uid() != unsafe { libc::geteuid() } || acl(&dir)?.is_some()
    {
        return Err(Code::RecoveryUnavailable.into());
    }
    Ok(dir)
}

// Darwin's ACL is separate from the POSIX mode and from the listed xattrs.
extern "C" {
    fn acl_get_fd(fd: c_int) -> *mut c_void;
    fn acl_size(acl: *mut c_void) -> isize;
    fn acl_copy_ext(buffer: *mut c_void, acl: *mut c_void, size: isize) -> isize;
    fn acl_free(acl: *mut c_void) -> c_int;
}

fn acl(file: &File) -> io::Result<Option<Vec<u8>>> {
    let acl = unsafe { acl_get_fd(file.as_raw_fd()) };
    if acl.is_null() {
        let error = io::Error::last_os_error();
        return match error.raw_os_error() {
            Some(libc::ENOENT | libc::ENOTSUP) => Ok(None),
            _ => Err(error),
        };
    }
    let result = (|| {
        let size = checked(unsafe { acl_size(acl) })?;
        let mut bytes = vec![0; size];
        checked(unsafe { acl_copy_ext(bytes.as_mut_ptr().cast(), acl, size as isize) })?;
        Ok(Some(bytes))
    })();
    unsafe { acl_free(acl) };
    result
}

fn checked(size: isize) -> io::Result<usize> {
    usize::try_from(size).map_err(|_| io::Error::last_os_error())
}

pub(super) fn fingerprint(file: &Snapshot) -> Result<String, Fault> {
    let fd = file.file.as_raw_fd();
    let list = |buffer: &mut [u8]| {
        checked(unsafe { libc::flistxattr(fd, buffer.as_mut_ptr().cast(), buffer.len(), 0) })
    };
    let mut names = vec![0; list(&mut [])?];
    let count = list(&mut names)?;
    names.truncate(count);
    let mut names: Vec<_> = names.split_inclusive(|byte| *byte == 0).collect();
    names.sort_unstable();
    let mut hash = Sha256::new();
    for name in names {
        let name = CStr::from_bytes_with_nul(name).map_err(|_| Code::FileChanged)?;
        let get = |buffer: &mut [u8]| {
            checked(unsafe {
                libc::fgetxattr(
                    fd,
                    name.as_ptr(),
                    buffer.as_mut_ptr().cast(),
                    buffer.len(),
                    0,
                    0,
                )
            })
        };
        let size = get(&mut [])?;
        if size as u64 > BYTE_LIMIT {
            return Err(Code::RecoveryUnavailable.into());
        }
        let mut value = vec![0; size];
        if get(&mut value)? != size {
            return Err(Code::FileChanged.into());
        }
        hash.update(name.to_bytes_with_nul());
        hash.update((size as u64).to_le_bytes());
        hash.update(value);
    }
    let stat = fs::fstat(&file.file)?;
    hash.update(stat.st_flags.to_le_bytes());
    if let Some(bytes) = acl(&file.file)? {
        hash.update(bytes);
    }
    let current = file.file.metadata()?;
    if identity(&current) != identity(&file.metadata)
        || (current.ctime(), current.ctime_nsec())
            != (file.metadata.ctime(), file.metadata.ctime_nsec())
    {
        return Err(Code::FileChanged.into());
    }
    Ok(format!(
        "{}:{:02x?}",
        file.content_version,
        hash.finalize().as_slice()
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::editor::{Editor, Root};

    #[test]
    fn enforces_recovery_limits_and_reports_a_late_write_that_outgrows_them() {
        let data = tempfile::tempdir().unwrap();
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let path = root.join("file.txt");
        std::fs::write(&path, "first").unwrap();
        let editor = Editor::default();
        let save = |text: &str| {
            let root = Root::fixture(&root);
            let version = crate::editor::read(root, "file.txt").unwrap().version;
            editor
                .save(data.path(), root, "file.txt", &version, text)
                .unwrap();
        };
        for n in 0..COUNT_LIMIT + 2 {
            save(&format!("draft {n}"));
        }
        let history = Store::read(data.path()).unwrap();
        assert_eq!(history.len(), COUNT_LIMIT);
        let previous = history.first().unwrap().path.as_ref().unwrap();
        let outside = std::fs::OpenOptions::new()
            .write(true)
            .open(previous)
            .unwrap();
        outside.set_len(BYTE_LIMIT + 1).unwrap();
        let history = Store::read(data.path()).unwrap();
        assert!(history[0].changed && history[0].path.is_none());
        assert!(!previous.exists());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "draft 17");
        assert!(Store::read(data.path()).unwrap()[0].path.is_none());

        let base = File::open(data.path()).unwrap();
        let store = Store::open(data.path(), &base).unwrap();
        assert!(store
            .sweep(SystemTime::now() + AGE_LIMIT, true)
            .unwrap()
            .is_empty());
        assert_eq!(Dir::read_from(&store.dir).unwrap().count(), 2); // "." and ".."
    }

    #[test]
    fn refuses_to_stage_inside_the_checkout_or_on_another_device() {
        let root = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        let checkout = File::open(root.path()).unwrap();
        let device = checkout.metadata().unwrap().dev();
        assert!(
            matches!(Store::for_save(root.path(), &checkout, device), Err(error) if error.code == Code::RecoveryUnavailable)
        );
        assert!(!root.path().join(FOLDER).exists());
        let wrong_device = data.path().metadata().unwrap().dev() ^ 1;
        assert!(
            matches!(Store::for_save(data.path(), &checkout, wrong_device), Err(error) if error.code == Code::RecoveryVolume)
        );
        assert!(!data.path().join(FOLDER).exists());
        assert_eq!(
            Fault::from(io::Error::from_raw_os_error(libc::ENOSPC)).code,
            Code::DiskFull
        );
    }
}
