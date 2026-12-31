//! Prepare checkout bytes in isolation. The real index lock excludes other Git writers while
//! each reviewed path is exchanged. Keep the old inodes until the ref transaction commits.
use super::{finish::git, recover, *};
#[cfg(any(windows, test))]
use crate::held_folder;
use std::{
    collections::{BTreeMap, BTreeSet},
    io::Write,
    process::Stdio,
};

#[cfg(target_os = "macos")]
use std::os::fd::AsRawFd;
#[cfg(unix)]
use std::os::{fd::OwnedFd, unix::fs::OpenOptionsExt};

pub(super) struct Install<'a> {
    roots: Vec<Unit>,
    index: PathBuf,
    lock: PathBuf,
    candidate: (u64, u64),
    prior: Option<(u64, u64)>,
    stage: recover::Archive,
    cwd: &'a Path,
}

#[derive(Default)]
struct Unit {
    before: Option<PathBuf>,
    after: Option<PathBuf>,
    saved: bool,
    published: bool,
    old_leaves: BTreeSet<PathBuf>,
    new_files: Vec<(PathBuf, Stamp)>,
}

#[derive(PartialEq, Eq)]
pub(super) struct Stamp(
    pub(super) (u64, u64),
    pub(super) u32,
    pub(super) u64,
    pub(super) (i64, i64),
);

impl Stamp {
    #[cfg(unix)]
    fn of(item: &fs::Metadata) -> Self {
        Self(
            (item.dev(), item.ino()),
            item.mode(),
            item.size(),
            (item.mtime(), item.mtime_nsec()),
        )
    }

    pub(super) fn at(path: &Path, item: &fs::Metadata) -> io::Result<Self> {
        #[cfg(unix)]
        {
            let _ = path;
            Ok(Self::of(item))
        }
        #[cfg(windows)]
        {
            let (folder, name) = parent(path)?;
            Self::windows(held_folder::stat(&folder, name)?, item)
        }
    }

    pub(super) fn opened(file: &File, item: &fs::Metadata) -> io::Result<Self> {
        #[cfg(unix)]
        {
            let _ = file;
            Ok(Self::of(item))
        }
        #[cfg(windows)]
        {
            Self::windows(held_folder::stat_open(file)?, item)
        }
    }

    #[cfg(windows)]
    fn windows(stat: held_folder::Stat, item: &fs::Metadata) -> io::Result<Self> {
        if !matches!(stat.kind, held_folder::Kind::File if item.is_file())
            && !matches!(stat.kind, held_folder::Kind::Folder if item.is_dir())
        {
            return Err(io::ErrorKind::Unsupported.into());
        }
        valid_id(stat.identity)?;
        Ok(Self(stat.identity, stat.mode, stat.size, stat.modified))
    }

    fn reviewed(self, stamp: [i64; 8]) -> bool {
        self == Self(
            (stamp[0] as u64, stamp[1] as u64),
            stamp[2] as u32,
            stamp[3] as u64,
            (stamp[4], stamp[5]),
        )
    }
}

impl<'a> Install<'a> {
    pub(super) fn prepare(
        cwd: &'a Path,
        admin: &Path,
        plan: &Plan,
        old: &str,
        tip: &str,
        receipts: &Path,
        key: &str,
    ) -> Result<Self, Fault> {
        #[cfg(windows)]
        for path in plan.old_paths.iter().chain(&plan.new_paths) {
            if !valid_path(path) || path.contains(['\\', ':', '\0']) {
                return Err(Code::PullUnsupported.into());
            }
            extended_path(&cwd.join(path))?;
        }
        let index = admin.join("index");
        let lock = admin.join("index.lock");
        if fs::symlink_metadata(&lock).is_ok() {
            return Err(Code::PullChanged.into());
        }
        let common = super::recover::common(cwd)?;
        let stage = recover::Archive::create(&common, receipts, key)?;
        let stage_device = directory_device(stage.path())?;
        if stage_device != directory_device(cwd)? {
            return Err(Code::PullUnsupported.into());
        }
        #[cfg(windows)]
        if stage_device != directory_device(admin)? {
            return Err(Code::PullUnsupported.into());
        }
        let candidate = stage.path().join("index");
        let news = stage.path().join("new");
        fs::create_dir(&news)?;
        fs::create_dir(stage.path().join("old"))?;
        fs::hard_link(&index, stage.path().join("original-index"))?;
        fs::copy(&index, &candidate)?;
        let shadow = shadow_git(cwd, stage.path(), old)?;
        let output = shadow
            .command(cwd)
            .env("GIT_INDEX_FILE", &candidate)
            .args(["read-tree", "-m", "-i", "--no-recurse-submodules", old, tip])
            .status()?;
        if !output.success() {
            return Err(Code::PullChanged.into());
        }
        if !plan.new_paths.is_empty() {
            let prefix = format!("--prefix={}/", news.display());
            let mut child = shadow
                .command(cwd)
                .env("GIT_INDEX_FILE", &candidate)
                .args(["checkout-index", &prefix, "-z", "--stdin"])
                .stdin(Stdio::piped())
                .spawn()?;
            let wrote = child
                .stdin
                .take()
                .ok_or(Code::GitNotRun)?
                .write_all((plan.new_paths.join("\0") + "\0").as_bytes());
            if !child.wait()?.success() || wrote.is_err() {
                return Err(Code::PullUnsupported.into());
            }
        }
        let permissions = fs::metadata(&index)?.permissions();
        #[cfg(unix)]
        fs::set_permissions(&candidate, permissions)?;
        recover::sync_file(&candidate)?;
        #[cfg(windows)]
        {
            fs::set_permissions(&candidate, permissions)?;
            fs::hard_link(&candidate, stage.path().join(SWAP_INDEX))?;
        }
        let candidate = identity(&candidate)?;
        let roots = units(cwd, &news, plan)?;
        let names: Vec<_> = roots.iter().map(|unit| &unit.before).collect();
        fs::write(
            stage.path().join("original-paths.json"),
            serde_json::to_vec(&names).map_err(|_| Code::PullUnknown)?,
        )?;
        let names: Vec<_> = roots.iter().map(|unit| &unit.after).collect();
        fs::write(
            stage.path().join("published-paths.json"),
            serde_json::to_vec(&names).map_err(|_| Code::PullUnknown)?,
        )?;
        fs::write(
            stage.path().join("checkout.txt"),
            cwd.as_os_str().as_encoded_bytes(),
        )?;
        fs::remove_dir_all(stage.path().join("git"))?;
        Ok(Self {
            roots,
            index,
            lock,
            candidate,
            prior: None,
            stage,
            cwd,
        })
    }

    pub(super) fn publish(&mut self, plan: &Plan) -> Result<(), Fault> {
        let stage = self.stage.path();
        for (number, unit) in self.roots.iter_mut().enumerate() {
            let backup = stage.join("old").join(number.to_string());
            if let Some(before) = &unit.before {
                let live = self.cwd.join(before);
                move_exclusive(&live, &backup).map_err(|_| Code::PullChanged)?;
                unit.saved = true;
                super::recover::checkpoint("old-moved");
                let leaves = entries(&backup)?;
                let mut matched = 0;
                for (relative, actual) in &leaves {
                    let path = add_suffix(before, relative);
                    if actual.is_dir() {
                        if !unit
                            .old_leaves
                            .iter()
                            .any(|file| file != &path && file.starts_with(&path))
                        {
                            return Err(Fault::with(Code::PullUntracked, shown(&path)));
                        }
                        continue;
                    }
                    if !unit.old_leaves.contains(&path) {
                        return Err(Fault::with(Code::PullUntracked, shown(&path)));
                    }
                    let expected = plan
                        .paths
                        .iter()
                        .position(|name| Path::new(name) == path)
                        .and_then(|index| plan.guards.files[index])
                        .ok_or(Code::PullChanged)?;
                    if !Stamp::at(&add_suffix(&backup, relative), actual)?.reviewed(expected) {
                        return Err(Code::PullChanged.into());
                    }
                    matched += 1;
                }
                if matched != unit.old_leaves.len() {
                    return Err(Code::PullChanged.into());
                }
            }
            if let Some(after) = &unit.after {
                move_exclusive(&stage.join("new").join(after), &self.cwd.join(after))
                    .map_err(|_| Code::PullChanged)?;
                unit.published = true;
                super::recover::checkpoint("new-placed");
            }
        }
        if index_version(&self.index)? != plan.guards.index || !self.owns_lock(self.candidate) {
            return Err(Code::PullChanged.into());
        }
        let prior = identity(&self.index)?;
        #[cfg(windows)]
        {
            if prior != identity(&stage.join("original-index"))? {
                return Err(Code::PullChanged.into());
            }
            // Record the attempt before any step so a failed exchange can be reconciled.
            self.prior = Some(prior);
            swap_index(stage, &self.index, prior, self.candidate)?;
        }
        #[cfg(unix)]
        {
            swap(&self.index, &self.lock)?;
            self.prior = Some(prior);
        }
        super::recover::checkpoint("index-exchanged");
        Ok(())
    }

    pub(super) fn rollback(&mut self) -> Result<(), Fault> {
        let stage = self.stage.path();
        if let Some(prior) = self.prior {
            #[cfg(unix)]
            {
                if !self.owns_lock(prior) || identity(&self.index)? != self.candidate {
                    return Err(Code::PullUnknown.into());
                }
                swap(&self.index, &self.lock)?;
            }
            #[cfg(windows)]
            {
                if !self.owns_lock(self.candidate) {
                    return Err(Code::PullUnknown.into());
                }
                settle_index(stage, &self.index, &self.lock, prior, self.candidate)?;
                let live = identity(&self.index)?;
                if live == self.candidate {
                    swap_index(stage, &self.index, self.candidate, prior)?;
                } else if live != prior {
                    return Err(Code::PullUnknown.into());
                }
            }
            self.prior = None;
        }
        for (number, unit) in self.roots.iter_mut().enumerate().rev() {
            if let Some(after) = unit.after.as_ref().filter(|_| unit.published) {
                let live = self.cwd.join(after);
                undo_publication(
                    &live,
                    &stage.join("new").join(after),
                    &unit.new_files,
                    move_exclusive,
                )?;
                unit.published = false;
            }
            if let Some(before) = unit.before.as_ref().filter(|_| unit.saved) {
                let backup = stage.join("old").join(number.to_string());
                move_exclusive(&backup, &self.cwd.join(before))?;
                unit.saved = false;
            }
        }
        Ok(())
    }

    pub(super) fn path(&self) -> &Path {
        self.stage.path()
    }

    pub(super) fn journal(
        &self,
        checkout: &str,
        folded: bool,
    ) -> Result<super::recover::Journal, Fault> {
        use super::recover::{Capture, Journal, PathPair};
        let paths = self
            .roots
            .iter()
            .map(|unit| {
                let old = unit
                    .before
                    .as_ref()
                    .map(|path| Capture::read(&self.cwd.join(path)))
                    .transpose()?;
                let new = unit
                    .after
                    .as_ref()
                    .map(|path| Capture::read(&self.path().join("new").join(path)))
                    .transpose()?;
                Ok(PathPair {
                    before: unit.before.clone(),
                    after: unit.after.clone(),
                    old,
                    new,
                })
            })
            .collect::<Result<Vec<_>, Fault>>()?;
        Journal::new(self.path(), checkout, folded, paths, &self.index)
    }

    pub(super) fn arm(&mut self) {
        // The receipt now refers to this directory. A lost process or a failed rollback
        // must leave its contents for the next check.
        self.stage.arm();
    }

    pub(super) fn lock_index(&self) -> Result<(), Fault> {
        fs::hard_link(self.path().join("index"), &self.lock).map_err(|_| Code::PullChanged)?;
        super::recover::sync_dir(self.lock.parent().ok_or(Code::PullUnknown)?)?;
        Ok(())
    }

    pub(super) fn settle(self) -> Result<(), Fault> {
        let expected = if cfg!(windows) {
            self.candidate
        } else {
            self.prior.unwrap_or(self.candidate)
        };
        recover::release_lock(self.path(), &self.lock, expected)
    }

    fn owns_lock(&self, expected: (u64, u64)) -> bool {
        recover::lock_inode(&self.lock) == Some(expected)
    }
}

/// A path of the checkout as Git names it, which is how the app lists paths.
pub(super) fn shown(path: &Path) -> String {
    let path = path.to_string_lossy();
    if cfg!(windows) {
        path.replace('\\', "/")
    } else {
        path.into_owned()
    }
}

pub(super) fn add_suffix(path: &Path, suffix: &Path) -> PathBuf {
    if suffix.as_os_str().is_empty() {
        path.to_owned()
    } else {
        path.join(suffix)
    }
}

pub(super) fn identity(path: &Path) -> io::Result<(u64, u64)> {
    Ok(Stamp::at(path, &fs::symlink_metadata(path)?)?.0)
}

#[cfg(unix)]
fn directory_device(path: &Path) -> io::Result<u64> {
    Ok(fs::metadata(path)?.dev())
}

#[cfg(windows)]
fn directory_device(path: &Path) -> io::Result<u64> {
    Ok(valid_id(held_folder::identity(&held_folder::open(path)?)?)?.0)
}

fn stamps(root: &Path) -> Result<Vec<(PathBuf, Stamp)>, Fault> {
    entries(root)?
        .into_iter()
        .map(|(path, item)| {
            let stamp = Stamp::at(&add_suffix(root, &path), &item)?;
            Ok((path, stamp))
        })
        .collect()
}

fn undo_publication(
    live: &Path,
    staged: &Path,
    expected: &[(PathBuf, Stamp)],
    move_to_stage: impl FnOnce(&Path, &Path) -> io::Result<()>,
) -> Result<(), Fault> {
    if stamps(live)? != expected {
        return Err(Code::PullUnknown.into());
    }
    move_to_stage(live, staged)?;
    if !stamps(staged).is_ok_and(|actual| actual == expected) {
        // Keep both versions recoverable if the editor has already taken the live name again.
        let _ = move_exclusive(staged, live);
        return Err(Code::PullUnknown.into());
    }
    Ok(())
}

pub(super) fn entries(root: &Path) -> Result<Vec<(PathBuf, fs::Metadata)>, Fault> {
    fn visit(
        base: &Path,
        path: &Path,
        found: &mut Vec<(PathBuf, fs::Metadata)>,
    ) -> Result<(), Fault> {
        let entry = fs::symlink_metadata(path)?;
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
            if entry.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return Err(Code::PullUnsupported.into());
            }
        }
        let is_dir = entry.is_dir();
        found.push((
            path.strip_prefix(base)
                .map_err(|_| Code::PullUnsupported)?
                .to_owned(),
            entry,
        ));
        if is_dir {
            for item in fs::read_dir(path)? {
                visit(base, &item?.path(), found)?;
            }
        }
        Ok(())
    }
    let mut found = Vec::new();
    visit(root, root, &mut found)?;
    found.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(found)
}

fn key(path: &Path, folded: bool) -> Result<String, Fault> {
    let text = path.to_str().ok_or(Code::PullUnsupported)?;
    Ok(if folded {
        text.to_lowercase()
    } else {
        text.to_owned()
    })
}

fn units(cwd: &Path, news: &Path, plan: &Plan) -> Result<Vec<Unit>, Fault> {
    let folded = plan.guards.folded;
    let touched: BTreeSet<_> = plan
        .paths
        .iter()
        .map(|path| key(Path::new(path), folded))
        .collect::<Result<_, _>>()?;
    let root = |path: &Path| -> Result<PathBuf, Fault> {
        let mut prefixes: Vec<_> = path
            .ancestors()
            .filter(|path| !path.as_os_str().is_empty())
            .collect();
        prefixes.reverse();
        for prefix in prefixes {
            if touched.contains(&key(prefix, folded)?) {
                return Ok(prefix.to_owned());
            }
            match fs::symlink_metadata(cwd.join(prefix)) {
                Ok(item) if item.is_dir() => {
                    #[cfg(windows)]
                    if !held_folder::path(&held_folder::open(&cwd.join(prefix))?)
                        .is_some_and(|actual| actual.file_name() == prefix.file_name())
                    {
                        return Err(Code::PullUnsupported.into());
                    }
                }
                Ok(_) => return Err(Code::PullChanged.into()),
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    return Ok(prefix.to_owned())
                }
                Err(error) => return Err(error.into()),
            }
        }
        Err(Code::PullChanged.into())
    };
    let mut units = BTreeMap::<String, Unit>::new();
    for path in &plan.old_paths {
        let root = root(Path::new(path))?;
        let unit = units.entry(key(&root, folded)?).or_default();
        unit.before = Some(root);
        unit.old_leaves.insert(PathBuf::from(path));
    }
    for path in &plan.new_paths {
        let root = root(Path::new(path))?;
        let unit = units.entry(key(&root, folded)?).or_default();
        if unit.after.as_ref().is_some_and(|after| after != &root) {
            return Err(Fault::with(Code::PullUnsupported, path));
        }
        unit.after = Some(root);
    }
    for unit in units.values_mut() {
        if let Some(after) = &unit.after {
            unit.new_files = stamps(&news.join(after))?;
        }
    }
    #[cfg(windows)]
    check_staged_files(units.values(), &plan.new_paths)?;
    Ok(units.into_values().collect())
}

#[cfg(any(windows, test))]
fn check_staged_files<'a>(
    units: impl Iterator<Item = &'a Unit>,
    expected: &[String],
) -> Result<(), Fault> {
    let mut paths = BTreeSet::new();
    let mut ids = BTreeSet::new();
    let expected: BTreeSet<_> = expected.iter().map(Path::new).collect();
    for unit in units {
        if let Some(after) = &unit.after {
            for (suffix, stamp) in &unit.new_files {
                // Checkout makes each file separately. A duplicate inode means two paths
                // addressed the same file on this filesystem.
                if !ids.insert(stamp.0) {
                    return Err(Code::PullUnsupported.into());
                }
                #[cfg(windows)]
                let folder = stamp.1
                    & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_DIRECTORY
                    != 0;
                #[cfg(unix)]
                let folder = stamp.1 & libc::S_IFMT as u32 == libc::S_IFDIR as u32;
                if !folder {
                    let path = add_suffix(after, suffix);
                    if !expected.contains(path.as_path()) {
                        return Err(Code::PullUnsupported.into());
                    }
                    paths.insert(path);
                }
            }
        }
    }
    if paths.len() != expected.len() {
        return Err(Code::PullUnsupported.into());
    }
    Ok(())
}

struct Shadow {
    dir: PathBuf,
    objects: PathBuf,
    settings: Vec<String>,
}

impl Shadow {
    fn command(&self, cwd: &Path) -> std::process::Command {
        let mut command = git(cwd);
        command
            .env("GIT_DIR", &self.dir)
            .env("GIT_WORK_TREE", cwd)
            .env("GIT_OBJECT_DIRECTORY", &self.objects)
            .env(
                "GIT_CONFIG_GLOBAL",
                if cfg!(windows) { "NUL" } else { "/dev/null" },
            )
            .env("GIT_CONFIG_NOSYSTEM", "1");
        for setting in &self.settings {
            command.args(["-c", setting]);
        }
        command
    }
}

fn shadow_git(cwd: &Path, stage: &Path, old: &str) -> Result<Shadow, Fault> {
    let job = Job::default();
    let dir = stage.join("git");
    fs::create_dir(&dir)?;
    fs::create_dir(dir.join("refs"))?;
    fs::create_dir(dir.join("info"))?;
    fs::write(dir.join("HEAD"), format!("{old}\n"))?;
    let config = match local(&job, cwd, &["rev-parse", "--show-object-format"])?.as_slice() {
        b"sha1\n" => "[core]\nrepositoryFormatVersion = 0\n",
        b"sha256\n" => "[core]\nrepositoryFormatVersion = 1\n[extensions]\nobjectFormat = sha256\n",
        _ => return Err(Code::PullUnsupported.into()),
    };
    fs::write(dir.join("config"), config)?;
    let git_path = |name| -> Result<PathBuf, Fault> {
        let raw = local(
            &job,
            cwd,
            &["rev-parse", "--path-format=absolute", "--git-path", name],
        )?;
        Ok(PathBuf::from(path_text(
            raw.strip_suffix(b"\n").ok_or(Code::GitUnreadable)?,
        )?))
    };
    match open_regular(&git_path("info/attributes")?, false) {
        Ok(attributes) if attributes.metadata()?.is_file() => {
            let mut contents = Vec::new();
            attributes
                .take(1024 * 1024 + 1)
                .read_to_end(&mut contents)?;
            if contents.len() > 1024 * 1024 {
                return Err(Code::PullUnsupported.into());
            }
            fs::write(dir.join("info/attributes"), contents)?;
        }
        Ok(_) => return Err(Code::PullUnsupported.into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => (),
        Err(error) => return Err(error.into()),
    }
    let mut settings = Vec::new();
    for name in [
        "core.filemode",
        "core.ignorecase",
        "core.precomposeunicode",
        "core.symlinks",
        "core.autocrlf",
        "core.eol",
        "core.safecrlf",
    ] {
        if let Some(value) = setting(&job, cwd, name)? {
            settings.push(format!("{name}={value}"));
        }
    }
    #[cfg(windows)]
    settings.push("core.longpaths=true".to_owned());
    if let Some(path) = local_optional(
        &job,
        cwd,
        &["config", "--path", "--get", "core.attributesFile"],
    )? {
        settings.push(format!("core.attributesFile={path}"));
    }
    Ok(Shadow {
        dir,
        objects: git_path("objects")?,
        settings,
    })
}

pub(super) fn working_diff(
    job: &Job,
    cwd: &Path,
    admin: &Path,
    args: &[&str],
) -> Result<Vec<u8>, Fault> {
    let before = head(job, cwd)?.ok_or(Code::PullChanged)?;
    let scratch = tempfile::Builder::new()
        .prefix("mossband-pull-check-")
        .tempdir()?;
    let shadow = shadow_git(cwd, scratch.path(), &before)?;
    // Porcelain diff refreshes Git's cached stat data before comparing bytes. Keep that
    // refresh in the copy and keep repository filter commands out of the comparison.
    fs::copy(admin.join("index"), shadow.dir.join("index"))?;
    let mut command = shadow.command(cwd);
    command.args(args);
    let output = job.read_prepared(command, super::super::LOCAL)?;
    if !output.status.success() {
        return Err(Code::PullUnsupported.into());
    }
    Ok(output.readable()?)
}

#[cfg(target_os = "macos")]
fn rename(from: &Path, to: &Path, flags: u32) -> io::Result<()> {
    let (from_dir, from) = parent(from)?;
    let (to_dir, to) = parent(to)?;
    let from = std::ffi::CString::new(from.as_encoded_bytes())?;
    let to = std::ffi::CString::new(to.as_encoded_bytes())?;
    // SAFETY: both paths are live and NUL-terminated. Neither call follows a leaf symlink.
    if unsafe {
        libc::renameatx_np(
            from_dir.as_raw_fd(),
            from.as_ptr(),
            to_dir.as_raw_fd(),
            to.as_ptr(),
            flags,
        )
    } != 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(target_os = "macos")]
pub(in crate::workspace) fn move_exclusive(from: &Path, to: &Path) -> io::Result<()> {
    rename(from, to, libc::RENAME_EXCL)
}

#[cfg(target_os = "macos")]
pub(super) fn swap(a: &Path, b: &Path) -> io::Result<()> {
    rename(a, b, libc::RENAME_SWAP)
}

#[cfg(target_os = "linux")]
pub(in crate::workspace) fn move_exclusive(from: &Path, to: &Path) -> io::Result<()> {
    use rustix::fs::{renameat_with, RenameFlags};
    let (from_dir, from) = parent(from)?;
    let (to_dir, to) = parent(to)?;
    renameat_with(&from_dir, from, &to_dir, to, RenameFlags::NOREPLACE).map_err(Into::into)
}

#[cfg(target_os = "linux")]
pub(super) fn swap(a: &Path, b: &Path) -> io::Result<()> {
    use rustix::fs::{renameat_with, RenameFlags};
    let (a_dir, a) = parent(a)?;
    let (b_dir, b) = parent(b)?;
    renameat_with(&a_dir, a, &b_dir, b, RenameFlags::EXCHANGE).map_err(Into::into)
}

#[cfg(unix)]
pub(super) fn parent(path: &Path) -> io::Result<(OwnedFd, &std::ffi::OsStr)> {
    use rustix::fs::{openat, Mode, OFlags, CWD};
    use std::path::Component;
    let invalid = || io::Error::from(io::ErrorKind::InvalidInput);
    let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let mut base = openat(CWD, "/", flags, Mode::empty())?;
    let mut components = path.parent().ok_or_else(invalid)?.components();
    if components.next() != Some(Component::RootDir) {
        return Err(invalid());
    }
    for component in components {
        let Component::Normal(name) = component else {
            return Err(invalid());
        };
        base = openat(&base, name, flags, Mode::empty())?;
    }
    Ok((base, path.file_name().ok_or_else(invalid)?))
}

#[cfg(unix)]
pub(super) fn open_regular(path: &Path, write: bool) -> io::Result<File> {
    fs::OpenOptions::new()
        .read(true)
        .write(write)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW)
        .open(path)
}

#[cfg(windows)]
pub(super) fn open_regular(path: &Path, write: bool) -> io::Result<File> {
    let (folder, name) = parent(path)?;
    if write {
        held_folder::open_file_to_change(&folder, name)
    } else {
        held_folder::open_file(&folder, name)
    }
}

#[cfg(windows)]
fn valid_id(id: (u64, u64)) -> io::Result<(u64, u64)> {
    match id.1 {
        0 | u64::MAX => Err(io::ErrorKind::Unsupported.into()),
        _ => Ok(id),
    }
}

#[cfg(windows)]
fn extended_path(path: &Path) -> io::Result<PathBuf> {
    let plain = path
        .to_str()
        .and_then(crate::workspace::drive_path)
        .ok_or(io::ErrorKind::Unsupported)?;
    if plain[3..]
        .split('\\')
        .any(|part| matches!(part, "." | "..") || part.contains([':', '\0']))
    {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(PathBuf::from(format!(r"\\?\{plain}")))
}

#[cfg(windows)]
pub(super) fn parent(path: &Path) -> io::Result<(File, &std::ffi::OsStr)> {
    use std::path::Component;
    let invalid = || io::Error::from(io::ErrorKind::InvalidInput);
    let full = extended_path(path)?;
    let mut parts = full.parent().ok_or_else(invalid)?.components();
    let Some(Component::Prefix(drive)) = parts.next() else {
        return Err(invalid());
    };
    if parts.next() != Some(Component::RootDir) {
        return Err(invalid());
    }
    let mut root = drive.as_os_str().to_os_string();
    root.push("\\");
    let mut folder = held_folder::open(Path::new(&root))?;
    for part in parts {
        let Component::Normal(name) = part else {
            return Err(invalid());
        };
        folder = held_folder::open_folder(&folder, name)?;
    }
    Ok((folder, path.file_name().ok_or_else(invalid)?))
}

#[cfg(windows)]
pub(in crate::workspace) fn move_exclusive(from: &Path, to: &Path) -> io::Result<()> {
    use std::os::windows::{
        ffi::OsStrExt,
        fs::{MetadataExt, OpenOptionsExt},
    };
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES, FILE_SHARE_READ,
        MOVEFILE_WRITE_THROUGH,
    };

    fn pin(path: &Path) -> io::Result<(Vec<File>, Vec<u16>)> {
        let full = extended_path(path)?;
        let mut ancestors: Vec<_> = full.ancestors().skip(1).filter(|p| p.has_root()).collect();
        if ancestors.is_empty() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        ancestors.reverse();
        let mut pins = Vec::new();
        for ancestor in ancestors {
            // Keep the parent names and reparse status fixed while MoveFileExW resolves them.
            let file = fs::OpenOptions::new()
                .access_mode(FILE_READ_ATTRIBUTES)
                .share_mode(FILE_SHARE_READ)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
                .open(ancestor)?;
            let meta = file.metadata()?;
            if !meta.is_dir() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return Err(io::ErrorKind::NotADirectory.into());
            }
            pins.push(file);
        }
        Ok((pins, full.as_os_str().encode_wide().chain([0]).collect()))
    }

    let (_from_pins, from) = pin(from)?;
    let (_to_pins, to) = pin(to)?;
    // SAFETY: both extended names are NUL-terminated and remain live during the call.
    crate::record_file::windows::done(unsafe {
        MoveFileExW(from.as_ptr(), to.as_ptr(), MOVEFILE_WRITE_THROUGH)
    })
}

// Keep the candidate link at index.lock throughout the Windows exchange. Git cannot acquire
// that name while the live index is briefly absent, and the archive keeps both known inodes.
#[cfg(any(windows, test))]
pub(super) const SWAP_INDEX: &str = "index-swap";

#[cfg(windows)]
pub(super) fn swap_index(
    stage: &Path,
    index: &Path,
    live: (u64, u64),
    pending: (u64, u64),
) -> Result<(), Fault> {
    let stage_dir = held_folder::open(stage)?;
    let (admin, name) = parent(index)?;
    let is_file =
        |info: held_folder::Stat, id| info.kind == held_folder::Kind::File && info.identity == id;
    if held_folder::holds_displaced(&stage_dir)
        || !is_file(held_folder::stat(&stage_dir, SWAP_INDEX)?, pending)
        || !is_file(held_folder::stat(&admin, name)?, live)
    {
        return Err(Code::PullUnknown.into());
    }
    held_folder::swap(&stage_dir, SWAP_INDEX, &admin, name)
}

#[cfg(any(windows, test))]
pub(super) fn settle_index(
    stage: &Path,
    index: &Path,
    lock: &Path,
    old: (u64, u64),
    new: (u64, u64),
) -> Result<(), Fault> {
    let stage_dir = held_folder::open(stage)?;
    if !held_folder::holds_displaced(&stage_dir) {
        return Ok(());
    }
    if recover::lock_inode(lock) != Some(new) {
        return Err(Code::PullUnknown.into());
    }
    let displaced = identity(&stage.join(held_folder::DISPLACED))?;
    let other = if displaced == old {
        new
    } else if displaced == new {
        old
    } else {
        return Err(Code::PullUnknown.into());
    };
    let staged = stage.join(SWAP_INDEX);
    if recover::present(&staged)? {
        if identity(&staged)? != other || recover::present(index)? {
            return Err(Code::PullUnknown.into());
        }
    } else if identity(index)? != other {
        return Err(Code::PullUnknown.into());
    }
    #[cfg(windows)]
    let (admin, name) = parent(index)?;
    #[cfg(unix)]
    let (admin, name) = (
        held_folder::open(index.parent().ok_or(Code::PullUnknown)?)?,
        index.file_name().ok_or(Code::PullUnknown)?,
    );
    held_folder::settle_swap(&stage_dir, SWAP_INDEX, &admin, name)?;
    if held_folder::holds_displaced(&stage_dir) {
        return Err(Code::PullUnknown.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rollback_preserves_an_edit_made_after_stamp_validation() {
        for live_name_taken in [false, true] {
            let lab = tempfile::tempdir().unwrap();
            let root = lab.path().canonicalize().unwrap();
            let live = root.join("live");
            let staged = root.join("staged");
            let edit = root.join("editor-save");
            fs::write(&live, b"published").unwrap();
            fs::write(&edit, b"user edit").unwrap();
            let expected = stamps(&live).unwrap();

            let result = undo_publication(&live, &staged, &expected, |from, to| {
                fs::remove_file(from)?;
                move_exclusive(&edit, from)?;
                move_exclusive(from, to)?;
                if live_name_taken {
                    fs::write(from, b"later edit")?;
                }
                Ok(())
            });

            assert_eq!(result.unwrap_err().code, Code::PullUnknown);
            if live_name_taken {
                assert_eq!(fs::read(&live).unwrap(), b"later edit");
                assert_eq!(fs::read(&staged).unwrap(), b"user edit");
            } else {
                assert_eq!(fs::read(&live).unwrap(), b"user edit");
                assert!(!staged.exists());
            }
        }
    }

    fn failed_install(prime_failure: impl FnOnce(&Path, &Path) -> File) {
        let lab = tempfile::tempdir().unwrap();
        let cwd = lab.path().canonicalize().unwrap();
        let stage = recover::Archive::create(&cwd, &cwd.join("receipts"), "test").unwrap();
        let index = cwd.join("index");
        let lock = cwd.join("index.lock");
        fs::write(&index, "old index").unwrap();
        fs::write(stage.path().join("index"), "candidate index").unwrap();
        fs::create_dir(stage.path().join("old")).unwrap();
        fs::create_dir(stage.path().join("new")).unwrap();
        let mut plan = Plan {
            paths: Vec::new(),
            old_paths: Vec::new(),
            new_paths: Vec::new(),
            guards: Guard {
                index: index_version(&index).unwrap(),
                files: Vec::new(),
                folded: false,
            },
            local: Local::default(),
            tracking: None,
        };
        for name in ["a.txt", "z.txt"] {
            let live = cwd.join(name);
            fs::write(&live, format!("old {name}")).unwrap();
            fs::write(stage.path().join("new").join(name), format!("new {name}")).unwrap();
            let Stamp((device, inode), mode, size, (sec, ns)) =
                Stamp::at(&live, &fs::symlink_metadata(&live).unwrap()).unwrap();
            plan.guards.files.push(Some([
                device as i64,
                inode as i64,
                i64::from(mode),
                size as i64,
                sec,
                ns,
                0,
                0,
            ]));
            plan.paths.push(name.to_owned());
            plan.old_paths.push(name.to_owned());
            plan.new_paths.push(name.to_owned());
        }
        let roots = units(&cwd, &stage.path().join("new"), &plan).unwrap();
        let candidate = identity(&stage.path().join("index")).unwrap();
        let mut install = Install {
            roots,
            index,
            lock,
            candidate,
            prior: None,
            stage,
            cwd: &cwd,
        };
        install.lock_index().unwrap();
        let failure = prime_failure(&cwd, install.path());
        assert_eq!(install.publish(&plan).unwrap_err().code, Code::PullChanged);
        assert_eq!(fs::read(cwd.join("a.txt")).unwrap(), b"new a.txt");
        assert_eq!(fs::read(cwd.join("z.txt")).unwrap(), b"old z.txt");
        install.rollback().unwrap();
        assert_eq!(fs::read(cwd.join("a.txt")).unwrap(), b"old a.txt");
        assert_eq!(fs::read(cwd.join("z.txt")).unwrap(), b"old z.txt");
        assert_eq!(fs::read(cwd.join("index")).unwrap(), b"old index");
        assert_eq!(
            fs::read(install.path().join("new/a.txt")).unwrap(),
            b"new a.txt"
        );
        drop(failure);
        install.settle().unwrap();
        assert!(!cwd.join("index.lock").exists());
    }

    #[test]
    fn failed_move_stops_install_and_undoes_prior_move() {
        failed_install(|_, stage| {
            let path = stage.join("old/1");
            fs::write(&path, b"already there").unwrap();
            fs::File::open(path).unwrap()
        });
    }

    #[cfg(windows)]
    #[test]
    fn editor_sharing_violation_rolls_back_while_the_file_is_open() {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};

        failed_install(|cwd, _| {
            fs::OpenOptions::new()
                .read(true)
                .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
                .open(cwd.join("z.txt"))
                .unwrap()
        });
    }

    #[cfg(windows)]
    #[test]
    fn exclusive_moves_handle_long_paths_and_keep_the_requested_case() {
        let lab = tempfile::tempdir().unwrap();
        let mut root = lab.path().canonicalize().unwrap();
        for _ in 0..4 {
            root.push("directory".repeat(8));
        }
        fs::create_dir_all(&root).unwrap();
        let original = root.join("File.txt");
        let backup = root.join("backup");
        let target = root.join("file.txt");
        fs::write(&original, b"original").unwrap();
        fs::write(&backup, b"foreign").unwrap();
        assert!(move_exclusive(&original, &backup).is_err());
        assert_eq!(fs::read(&original).unwrap(), b"original");
        assert_eq!(fs::read(&backup).unwrap(), b"foreign");
        fs::remove_file(&backup).unwrap();
        move_exclusive(&original, &backup).unwrap();
        move_exclusive(&backup, &target).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"original");
        assert_eq!(
            fs::read_dir(root)
                .unwrap()
                .next()
                .unwrap()
                .unwrap()
                .file_name(),
            "file.txt"
        );
    }

    #[test]
    fn settle_reconciles_either_step_of_forward_and_reverse_index_swaps() {
        for reversed in [false, true] {
            for second_step in [false, true] {
                let lab = tempfile::tempdir().unwrap();
                let root = lab.path().canonicalize().unwrap();
                let stage = root.join("stage");
                fs::create_dir(&stage).unwrap();
                let index = root.join("index");
                let lock = root.join("index.lock");
                let staged = stage.join(SWAP_INDEX);
                let displaced = stage.join(held_folder::DISPLACED);
                fs::write(&index, b"live").unwrap();
                fs::write(&staged, b"pending").unwrap();
                let live = identity(&index).unwrap();
                let pending = identity(&staged).unwrap();
                let (old, new) = if reversed {
                    (pending, live)
                } else {
                    (live, pending)
                };
                fs::hard_link(if reversed { &index } else { &staged }, &lock).unwrap();
                move_exclusive(&index, &displaced).unwrap();
                if second_step {
                    move_exclusive(&staged, &index).unwrap();
                }
                for _ in 0..2 {
                    settle_index(&stage, &index, &lock, old, new).unwrap();
                    assert!(!displaced.exists());
                    assert_eq!(identity(&lock).unwrap(), new);
                    assert_eq!(
                        identity(&index).unwrap(),
                        if second_step { pending } else { live }
                    );
                    assert_eq!(
                        identity(&staged).unwrap(),
                        if second_step { live } else { pending }
                    );
                }
            }
        }
    }

    #[test]
    fn interrupted_exchange_leaves_a_foreign_lock_in_place() {
        let lab = tempfile::tempdir().unwrap();
        let root = lab.path().canonicalize().unwrap();
        let stage = root.join("stage");
        fs::create_dir(&stage).unwrap();
        let index = root.join("index");
        let lock = root.join("index.lock");
        let displaced = stage.join(held_folder::DISPLACED);
        let staged = stage.join(SWAP_INDEX);
        fs::write(&displaced, b"old").unwrap();
        fs::write(&staged, b"new").unwrap();
        fs::write(&lock, b"foreign").unwrap();
        let (old, new) = (identity(&displaced).unwrap(), identity(&staged).unwrap());
        assert!(settle_index(&stage, &index, &lock, old, new).is_err());
        assert!(!index.exists());
        assert_eq!(fs::read(&lock).unwrap(), b"foreign");
        assert_eq!(fs::read(&displaced).unwrap(), b"old");
        assert_eq!(fs::read(&staged).unwrap(), b"new");
    }

    #[test]
    fn staged_paths_cannot_alias_one_file() {
        let unit = |name: &str| Unit {
            after: Some(PathBuf::from(name)),
            new_files: vec![(PathBuf::new(), Stamp((1, 2), 0, 1, (0, 0)))],
            ..Unit::default()
        };
        let units = [unit("Foo"), unit("foo")];
        let expected = ["Foo".to_owned(), "foo".to_owned()];
        assert!(check_staged_files(units.iter(), &expected).is_err());
    }
}
