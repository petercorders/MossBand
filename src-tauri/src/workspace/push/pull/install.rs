//! Prepare checkout bytes in isolation. The real index lock excludes other Git writers while
//! each reviewed path is exchanged. Keep the old inodes until the ref transaction commits.
use super::{finish::git, *};
use std::{
    collections::{BTreeMap, BTreeSet},
    io::Write,
    os::fd::{AsRawFd, OwnedFd},
    os::unix::fs::OpenOptionsExt,
    process::Stdio,
};

pub(super) struct Install<'a> {
    roots: Vec<Unit>,
    index: PathBuf,
    lock: PathBuf,
    candidate: (u64, u64),
    prior: Option<(u64, u64)>,
    exposed_new_files: bool,
    stage: Option<tempfile::TempDir>,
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
struct Stamp(u64, u64, u32, u64, i64, i64);

impl Stamp {
    fn of(item: &fs::Metadata) -> Self {
        Self(
            item.dev(),
            item.ino(),
            item.mode(),
            item.size(),
            item.mtime(),
            item.mtime_nsec(),
        )
    }

    fn reviewed(self, stamp: [i64; 8]) -> bool {
        self == Self(
            stamp[0] as u64,
            stamp[1] as u64,
            stamp[2] as u32,
            stamp[3] as u64,
            stamp[4],
            stamp[5],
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
    ) -> Result<Self, Fault> {
        let index = admin.join("index");
        let lock = admin.join("index.lock");
        let mut lock_file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&lock)
            .map_err(|_| Code::PullChanged)?;
        let mut install = Self {
            roots: Vec::new(),
            index,
            lock,
            stage: None,
            candidate: identity(lock_file.metadata()?),
            prior: None,
            exposed_new_files: false,
            cwd,
        };
        let job = Job::default();
        let common = local(
            &job,
            cwd,
            &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        )?;
        let common = PathBuf::from(path_text(
            common.strip_suffix(b"\n").ok_or(Code::GitUnreadable)?,
        )?);
        let stage = tempfile::Builder::new()
            .prefix("mossband-pull-")
            .tempdir_in(common)?;
        if fs::metadata(stage.path())?.dev() != fs::metadata(cwd)?.dev() {
            return Err(Code::PullUnsupported.into());
        }
        let candidate = stage.path().join("index");
        let news = stage.path().join("new");
        fs::create_dir(&news)?;
        fs::create_dir(stage.path().join("old"))?;
        fs::copy(&install.index, &candidate)?;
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
        io::copy(&mut File::open(candidate)?, &mut lock_file)?;
        lock_file.set_permissions(fs::metadata(&install.index)?.permissions())?;
        lock_file.sync_all()?;
        install.roots = units(cwd, &news, plan)?;
        let names: Vec<_> = install.roots.iter().map(|unit| &unit.before).collect();
        fs::write(
            stage.path().join("original-paths.json"),
            serde_json::to_vec(&names).map_err(|_| Code::PullUnknown)?,
        )?;
        let names: Vec<_> = install.roots.iter().map(|unit| &unit.after).collect();
        fs::write(
            stage.path().join("published-paths.json"),
            serde_json::to_vec(&names).map_err(|_| Code::PullUnknown)?,
        )?;
        fs::write(
            stage.path().join("checkout.txt"),
            cwd.as_os_str().as_encoded_bytes(),
        )?;
        install.stage = Some(stage);
        Ok(install)
    }

    pub(super) fn publish(&mut self, plan: &Plan) -> Result<(), Fault> {
        let stage = self.stage.as_ref().ok_or(Code::PullUnknown)?.path();
        for (number, unit) in self.roots.iter_mut().enumerate() {
            let backup = stage.join("old").join(number.to_string());
            if let Some(before) = &unit.before {
                let live = self.cwd.join(before);
                move_exclusive(&live, &backup).map_err(|_| Code::PullChanged)?;
                unit.saved = true;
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
                            return Err(Fault::with(Code::PullUntracked, path.display()));
                        }
                        continue;
                    }
                    if !unit.old_leaves.contains(&path) {
                        return Err(Fault::with(Code::PullUntracked, path.display()));
                    }
                    let expected = plan
                        .paths
                        .iter()
                        .position(|name| Path::new(name) == path)
                        .and_then(|index| plan.guards.files[index])
                        .ok_or(Code::PullChanged)?;
                    if !Stamp::of(actual).reviewed(expected) {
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
                self.exposed_new_files = true;
            }
        }
        if index_version(&self.index)? != plan.guards.index || !self.owns_lock(self.candidate) {
            return Err(Code::PullChanged.into());
        }
        let prior = identity(fs::symlink_metadata(&self.index)?);
        swap(&self.index, &self.lock)?;
        self.prior = Some(prior);
        Ok(())
    }

    pub(super) fn rollback(&mut self) -> Result<(), Fault> {
        let stage = self.stage.as_ref().ok_or(Code::PullUnknown)?.path();
        if let Some(prior) = self.prior {
            if !self.owns_lock(prior)
                || identity(fs::symlink_metadata(&self.index)?) != self.candidate
            {
                return Err(Code::PullUnknown.into());
            }
            swap(&self.index, &self.lock)?;
            self.prior = None;
        }
        for (number, unit) in self.roots.iter_mut().enumerate().rev() {
            if let Some(after) = unit.after.as_ref().filter(|_| unit.published) {
                let live = self.cwd.join(after);
                let actual: Vec<_> = entries(&live)?
                    .into_iter()
                    .map(|(path, item)| (path, Stamp::of(&item)))
                    .collect();
                if actual != unit.new_files {
                    return Err(Code::PullUnknown.into());
                }
                move_exclusive(&live, &stage.join("new").join(after))?;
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

    pub(super) fn id(&self) -> Result<&str, Fault> {
        self.stage
            .as_ref()
            .and_then(|dir| dir.path().file_name()?.to_str())
            .ok_or_else(|| Code::PullUnknown.into())
    }

    pub(super) fn finish(mut self) {
        // A process can still have an old inode open after the branch moves. Keep the
        // originals and their path map so a later write to that inode can be recovered.
        if self.roots.iter().any(|unit| unit.saved) {
            if let Some(stage) = self.stage.take() {
                let stage = stage.keep();
                let _ = fs::remove_dir_all(stage.join("new"));
                let _ = fs::remove_dir_all(stage.join("git"));
                let _ = fs::remove_file(stage.join("index"));
            }
        }
        self.remove_lock();
        self.prior = None;
        self.exposed_new_files = false;
        self.roots.clear();
    }

    fn owns_lock(&self, expected: (u64, u64)) -> bool {
        fs::symlink_metadata(&self.lock).is_ok_and(|meta| identity(meta) == expected)
    }

    fn remove_lock(&self) {
        if self.owns_lock(self.prior.unwrap_or(self.candidate)) {
            let _ = fs::remove_file(&self.lock);
        }
    }
}

impl Drop for Install<'_> {
    fn drop(&mut self) {
        if self.prior.is_some() || self.roots.iter().any(|unit| unit.saved || unit.published) {
            // Someone changed a path during rollback or Git could not answer. Preserve original
            // inodes for inspection. Release the index lock only after saving its exact contents.
            if let Some(stage) = self.stage.take() {
                let kept = stage.keep();
                if self.owns_lock(self.prior.unwrap_or(self.candidate)) {
                    let _ = move_exclusive(&self.lock, &kept.join("prior-index"));
                }
            }
        } else {
            if self.exposed_new_files {
                if let Some(stage) = self.stage.take() {
                    let stage = stage.keep();
                    let _ = fs::remove_dir_all(stage.join("git"));
                    let _ = fs::remove_file(stage.join("index"));
                }
            }
            self.remove_lock();
        }
    }
}

fn add_suffix(path: &Path, suffix: &Path) -> PathBuf {
    if suffix.as_os_str().is_empty() {
        path.to_owned()
    } else {
        path.join(suffix)
    }
}

fn identity(item: fs::Metadata) -> (u64, u64) {
    (item.dev(), item.ino())
}

fn entries(root: &Path) -> Result<Vec<(PathBuf, fs::Metadata)>, Fault> {
    fn visit(
        base: &Path,
        path: &Path,
        found: &mut Vec<(PathBuf, fs::Metadata)>,
    ) -> Result<(), Fault> {
        let entry = fs::symlink_metadata(path)?;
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
                Ok(item) if item.is_dir() => (),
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
            let actual = entries(&news.join(after))?;
            unit.new_files = actual
                .into_iter()
                .map(|(path, item)| (path, Stamp::of(&item)))
                .collect();
        }
    }
    Ok(units.into_values().collect())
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
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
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
    match fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW)
        .open(git_path("info/attributes")?)
    {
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
fn move_exclusive(from: &Path, to: &Path) -> io::Result<()> {
    rename(from, to, libc::RENAME_EXCL)
}

#[cfg(target_os = "macos")]
fn swap(a: &Path, b: &Path) -> io::Result<()> {
    rename(a, b, libc::RENAME_SWAP)
}

#[cfg(target_os = "linux")]
fn move_exclusive(from: &Path, to: &Path) -> io::Result<()> {
    use rustix::fs::{renameat_with, RenameFlags};
    let (from_dir, from) = parent(from)?;
    let (to_dir, to) = parent(to)?;
    renameat_with(&from_dir, from, &to_dir, to, RenameFlags::NOREPLACE).map_err(Into::into)
}

#[cfg(target_os = "linux")]
fn swap(a: &Path, b: &Path) -> io::Result<()> {
    use rustix::fs::{renameat_with, RenameFlags};
    let (a_dir, a) = parent(a)?;
    let (b_dir, b) = parent(b)?;
    renameat_with(&a_dir, a, &b_dir, b, RenameFlags::EXCHANGE).map_err(Into::into)
}

fn parent(path: &Path) -> io::Result<(OwnedFd, &std::ffi::OsStr)> {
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
