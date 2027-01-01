//! A read-only comparison. Git sees the real objects and index, with its own empty repository
//! configuration. In particular, a filter named in .gitattributes has no command to run here.

use super::*;
use crate::{editor, held_folder::Stat};
use std::collections::{BTreeMap, HashSet};
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;

pub mod commit;

const FILES: usize = 200;
const BLOB: usize = 256 * 1024;
const PATCH: usize = 96 * 1024;
const LINES: usize = 800;
// For all Git calls of one look. Starting Git takes much longer on Windows.
const TIME: Duration = Duration::from_secs(if cfg!(windows) { 20 } else { 6 });
#[cfg(test)]
thread_local!(static TEST_TIME: std::cell::Cell<Duration> = const { std::cell::Cell::new(TIME) });

/// The time all Git calls of one look at a checkout share.
fn read_time() -> Duration {
    #[cfg(test)]
    return TEST_TIME.get();
    #[cfg(not(test))]
    TIME
}

/// For a test that is about what Git answers, on a runner too loaded to answer in time.
#[cfg(test)]
fn with_read_time<T>(time: Duration, run: impl FnOnce() -> T) -> T {
    let old = TEST_TIME.replace(time);
    let result = run();
    TEST_TIME.set(old);
    result
}
const INDEX_BYTES: u64 = 48 * 1024 * 1024;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Scope {
    Pending,
    All,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    base: Option<Base>,
    files: Vec<ChangedFile>,
    partial: bool,
    submodules: bool,
    preview: Option<Preview>,
    request_page: Option<String>,
}

#[derive(Debug, Serialize)]
struct Base {
    branch: String,
    commit: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Status {
    Added,
    Modified,
    Deleted,
    Renamed,
    Untracked,
    Conflict,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Notice {
    Hidden,
    BinaryOrLarge,
    Link,
    Submodule,
    Unavailable,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ChangedFile {
    path: String,
    version: Option<String>,
    previous: Option<String>,
    status: Status,
    added: Option<usize>,
    removed: Option<usize>,
    notice: Option<Notice>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Preview {
    path: String,
    patch: String,
    partial: bool,
    notice: Option<Notice>,
    editor_path: Option<String>,
}

#[derive(Default)]
struct Item {
    version: Option<String>,
    previous: Option<Vec<u8>>,
    status: Option<Status>,
    old_mode: String,
    new_mode: String,
    old_object: String,
    new_object: String,
    counts: Option<(usize, usize)>,
    notice: Option<Notice>,
}

impl Item {
    fn status(&self) -> Status {
        self.status.unwrap_or(Status::Untracked)
    }

    fn special(&self, mode: &str) -> bool {
        self.old_mode == mode || self.new_mode == mode
    }

    fn protect(&mut self, path: &[u8], can_read: bool) {
        self.notice = if !can_read
            || allowed(path).is_none()
            || self
                .previous
                .as_deref()
                .is_some_and(|path| allowed(path).is_none())
        {
            Some(Notice::Hidden)
        } else if self.special("160000") {
            Some(Notice::Submodule)
        } else if self.special("120000") {
            Some(Notice::Link)
        } else {
            self.notice
        };
        if self.notice.is_some() {
            self.counts = None;
        }
    }

    fn row(&self, path: &[u8]) -> ChangedFile {
        ChangedFile {
            path: display(path),
            version: self.version.clone(),
            previous: self.previous.as_deref().map(display),
            status: self.status(),
            added: self.counts.map(|(added, _)| added),
            removed: self.counts.map(|(_, removed)| removed),
            notice: self.notice,
        }
    }
}

struct ReadGit<'a> {
    tree: &'a Worktree,
    shadow: tempfile::TempDir,
    started: std::time::Instant,
    settings: Vec<String>,
}

impl<'a> ReadGit<'a> {
    fn open(tree: &'a Worktree) -> Result<Self, Fault> {
        tree.verify_git()?;
        let shadow = tempfile::Builder::new()
            .prefix("mossband-view-")
            .tempdir()?;
        let mut reader = Self {
            tree,
            shadow,
            started: std::time::Instant::now(),
            settings: Vec::new(),
        };
        let format = reader.original(&["rev-parse", "--show-object-format"])?;
        let config = match format.as_slice() {
            b"sha1\n" => "[core]\nrepositoryFormatVersion = 0\n",
            b"sha256\n" => {
                "[core]\nrepositoryFormatVersion = 1\n[extensions]\nobjectFormat = sha256\n"
            }
            _ => return Err(Code::GitUnreadable.into()),
        };
        // Git's discovery expects a HEAD and refs directory even with an explicit object directory.
        fs::create_dir(reader.shadow.path().join("refs"))?;
        fs::write(
            reader.shadow.path().join("HEAD"),
            b"ref: refs/heads/empty\n",
        )?;
        fs::write(reader.shadow.path().join("config"), config)?;
        reader.copy_index()?;
        reader.copy_settings()?;
        Ok(reader)
    }

    fn copy_index(&self) -> Result<(), Fault> {
        // Reading a split index can freshen its sharedindex mtime even with optional locks off.
        // Keep the original index mtime in the copy for Git's racy-stat check.
        let mut remaining = INDEX_BYTES;
        let shadow = self.shadow.path();
        copy_git_file(
            &self.tree.admin.join("index"),
            &shadow.join("index"),
            &mut remaining,
        )?;
        for (at, entry) in fs::read_dir(&self.tree.admin)?.enumerate() {
            if at == 4096 {
                return Err(Code::GitListTooLarge.into());
            }
            let entry = entry?;
            let name = entry.file_name();
            if name
                .to_str()
                .and_then(|name| name.strip_prefix("sharedindex."))
                .is_some_and(|name| oid(name.as_bytes()).is_some())
            {
                copy_git_file(&entry.path(), &shadow.join(name), &mut remaining)?;
            }
        }
        Ok(())
    }

    fn copy_settings(&mut self) -> Result<(), Fault> {
        // These values affect what Git considers changed or ignored. The temporary config has no
        // filter, diff driver, hook, or included file from the repository or user config.
        let values = self.original(&[
            "config",
            "--null",
            "--path",
            "--get-regexp",
            "^core\\.(filemode|ignorecase|precomposeunicode|symlinks|autocrlf|eol|excludesfile)$",
        ]);
        match values {
            Ok(values) => {
                for value in paths(&values) {
                    if let Some((key, value)) = std::str::from_utf8(value)
                        .ok()
                        .and_then(|entry| entry.split_once('\n'))
                    {
                        self.settings.push(format!("{key}={value}"));
                    }
                }
            }
            Err(error) if error == Fault::said(Code::GitFailed, "") => (),
            Err(error) => return Err(error),
        }
        let info = self.shadow.path().join("info");
        fs::create_dir(&info)?;
        let mut limit = MAX_CONFIG;
        copy_git_file(
            &self.tree.project.git_dir.join("info/exclude"),
            &info.join("exclude"),
            &mut limit,
        )?;
        Ok(())
    }

    fn run(&self, args: &[&str], shadow: bool, difference: bool) -> Result<Vec<u8>, Fault> {
        self.run_with_input(args, shadow, difference, None)
    }

    fn run_with_input(
        &self,
        args: &[&str],
        shadow: bool,
        difference: bool,
        input: Option<Vec<u8>>,
    ) -> Result<Vec<u8>, Fault> {
        let time = read_time().saturating_sub(self.started.elapsed());
        if time.is_zero() {
            return Err(Code::GitTimeout.into());
        }
        let mut flags = vec![
            "--no-pager",
            "--no-optional-locks",
            "--no-replace-objects",
            "--literal-pathspecs",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.untrackedCache=false",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "log.showSignature=false",
            "-c",
            "core.bigFileThreshold=256k",
        ];
        if shadow {
            for value in &self.settings {
                flags.extend(["-c", value.as_str()]);
            }
        }
        run_git(
            &self.tree.path,
            &[flags.as_slice(), args].concat(),
            time,
            input,
            difference,
            difference,
            |command| {
                command
                    .env("GIT_NO_LAZY_FETCH", "1")
                    .env("GIT_ALLOW_PROTOCOL", "");
                if shadow {
                    command
                        .env("GIT_DIR", self.shadow.path())
                        .env("GIT_WORK_TREE", &self.tree.path)
                        .env(
                            "GIT_OBJECT_DIRECTORY",
                            self.tree.project.git_dir.join("objects"),
                        )
                        .env("GIT_CONFIG_GLOBAL", "/dev/null")
                        .env("GIT_CONFIG_NOSYSTEM", "1")
                        .env("GIT_ATTR_NOSYSTEM", "1");
                }
            },
        )
    }

    fn original(&self, args: &[&str]) -> Result<Vec<u8>, Fault> {
        self.run(args, false, false)
    }

    fn head(&self) -> Result<Option<String>, Fault> {
        match self.original(&["rev-parse", "--verify", "--quiet", "HEAD"]) {
            Ok(bytes) => Ok(Some(object_line(&bytes)?.into())),
            Err(error) if error == Fault::said(Code::GitFailed, "") => Ok(None),
            Err(error) => Err(error),
        }
    }

    fn base(&self, head: &str) -> Option<Base> {
        let reference = self.original(&["symbolic-ref", "--quiet", "HEAD"]).ok()?;
        let reference = std::str::from_utf8(reference.strip_suffix(b"\n")?).ok()?;
        let branch = reference.strip_prefix("refs/heads/")?;
        // Use the oldest surviving entry only when it records creation. Expired, detached and
        // rewritten branches can have too little evidence. An upstream can be the same topic.
        let entries = self
            .original(&[
                "reflog",
                "show",
                "--no-show-signature",
                "--format=%H%x00%gs",
                "-z",
                reference,
            ])
            .ok()?;
        let entries = entries.strip_suffix(b"\0")?;
        if entries
            .split(|byte| *byte == 0)
            .skip(1)
            .step_by(2)
            .any(|message| message.starts_with(b"Branch: copied "))
        {
            return None;
        }
        let mut entries = entries.rsplit(|byte| *byte == 0);
        if !entries.next()?.starts_with(b"branch: Created from ") {
            return None;
        }
        let commit = oid(entries.next()?)?;
        self.original(&["merge-base", "--is-ancestor", commit, head])
            .ok()?;
        Some(Base {
            branch: display(branch.as_bytes()),
            commit: commit.into(),
        })
    }

    fn comparison(&self, base: Option<&str>) -> Result<String, Fault> {
        if let Some(base) = base {
            Ok(base.into())
        } else {
            let empty = self.run(&["hash-object", "-t", "tree", "--stdin"], true, false)?;
            Ok(object_line(&empty)?.into())
        }
    }

    fn tracked(&self, base: &str, paths: &[&str]) -> Result<BTreeMap<Vec<u8>, Item>, Fault> {
        let mut args = vec![
            "diff",
            "--raw",
            "-z",
            "--no-abbrev",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--ignore-submodules=dirty",
            "--submodule=short",
            "--find-renames",
            "-l200",
            base,
            "--",
        ];
        if !paths.is_empty() {
            args.insert(2, "--numstat");
            args.insert(3, "--ignore-cr-at-eol");
            args.extend_from_slice(paths);
        }
        let output = self.run(&args, true, false)?;
        parse_diff(&output)
    }

    fn object_sizes<'b>(
        &self,
        names: impl Iterator<Item = &'b str>,
    ) -> Result<HashMap<String, u64>, Fault> {
        let names: HashSet<_> = names.filter(|name| has_object(name)).collect();
        if names.is_empty() {
            return Ok(HashMap::new());
        }
        let input = names
            .into_iter()
            .flat_map(|name| name.bytes().chain(*b"\n"))
            .collect();
        let sizes = self.run_with_input(
            &["cat-file", "--batch-check=%(objectname) %(objectsize)"],
            false,
            false,
            Some(input),
        )?;
        Ok(std::str::from_utf8(&sizes)
            .map_err(|_| Code::GitUnreadable)?
            .lines()
            .filter_map(|line| {
                let (name, size) = line.split_once(' ')?;
                Some((name.into(), size.parse().ok()?))
            })
            .collect())
    }

    fn blob(&self, name: &str) -> Result<String, Fault> {
        if !has_object(name) {
            return Ok(String::new());
        }
        let size = self.original(&["cat-file", "-s", name])?;
        if std::str::from_utf8(&size)
            .ok()
            .and_then(|size| size.trim_end().parse::<usize>().ok())
            .filter(|size| *size <= BLOB)
            .is_none()
        {
            return Err(Code::FileTooLarge.into());
        }
        editor::preview_text(self.original(&["cat-file", "blob", name])?)
    }

    fn patch(&self, old: &str, new: &str, exact: bool) -> Result<(String, bool), Fault> {
        if old == new {
            return Ok((String::new(), false));
        }
        let before = self.shadow.path().join("before");
        let after = self.shadow.path().join("after");
        fs::write(&before, old)?;
        fs::write(&after, new)?;
        // The two files are compared as they are: a line ending setting or attribute would
        // convert them, and warn that it will. Run from the folder that holds them, Git reads
        // no .gitattributes of the repository.
        let shadow = self.shadow.path().to_str().ok_or(Code::FileBlocked)?;
        let mut args = vec![
            "-C",
            shadow,
            "-c",
            "core.autocrlf=false",
            "-c",
            "core.attributesFile=/dev/null",
            "diff",
            "--no-index",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--text",
            "--unified=3",
        ];
        if !exact {
            args.push("--ignore-cr-at-eol");
        }
        args.extend([
            "--",
            before.to_str().ok_or(Code::FileBlocked)?,
            after.to_str().ok_or(Code::FileBlocked)?,
        ]);
        let output = self.run(&args, true, true)?;
        let mut text = String::new();
        let mut lines = std::str::from_utf8(&output)
            .map_err(|_| Code::NotText)?
            .split_inclusive('\n')
            .skip_while(|line| !line.starts_with("@@ "));
        for line in lines.by_ref().take(LINES) {
            if text.len() + line.len() > PATCH {
                let start = line.floor_char_boundary(PATCH - text.len());
                text.push_str(&line[..start]);
                return Ok((text, true));
            }
            text.push_str(line);
        }
        Ok((text, lines.next().is_some()))
    }

    fn preview(&self, path: &str, item: &Item, missing: bool) -> Preview {
        let mut preview = Preview {
            path: display(path.as_bytes()),
            patch: String::new(),
            partial: false,
            notice: item.notice,
            editor_path: None,
        };
        if item
            .notice
            .is_some_and(|notice| notice != Notice::BinaryOrLarge)
        {
            return preview;
        }
        let root = editor::Root::worktree(self.tree);
        let content = when_present(root, path, missing).or_else(|fault| {
            if fault.code == Code::FileMissing && !item.new_object.is_empty() && !missing {
                self.blob(&item.new_object).map(|text| (text, false))
            } else {
                Err(fault)
            }
        });
        let result = content.and_then(|(new, present)| {
            preview.editor_path = present.then(|| path.to_owned());
            self.patch(&self.blob(&item.old_object)?, &new, false)
        });
        match result {
            Ok((patch, partial)) => {
                preview.patch = patch;
                preview.partial = partial;
                preview.notice = None;
            }
            Err(error) => preview.notice = Some(preview_notice(error)),
        }
        preview
    }
}

#[cfg(unix)]
fn open_git_file(path: &Path) -> std::io::Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
}

#[cfg(windows)]
use crate::record_file::windows::open_record as open_git_file;

fn copy_git_file(source: &Path, destination: &Path, remaining: &mut u64) -> Result<(), Fault> {
    let mut input = match open_git_file(source) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    let metadata = input.metadata()?;
    if !metadata.is_file() || metadata.len() > *remaining {
        return Err(Code::GitListTooLarge.into());
    }
    let mut output = File::create(destination)?;
    let copied = std::io::copy(&mut (&mut input).take(*remaining + 1), &mut output)?;
    if copied != metadata.len() || metadata.modified()? != input.metadata()?.modified()? {
        return Err(Code::FileChanged.into());
    }
    output.set_modified(metadata.modified()?)?;
    *remaining -= copied;
    Ok(())
}

fn allowed(path: &[u8]) -> Option<&str> {
    std::str::from_utf8(path)
        .ok()
        .filter(|path| editor::allows_path(path))
}

fn display(path: &[u8]) -> String {
    let mut result = String::new();
    for chunk in path.utf8_chunks() {
        for ch in chunk.valid().chars() {
            if ch.is_control()
                || matches!(ch, '\\' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
            {
                result.extend(ch.escape_default());
            } else {
                result.push(ch);
            }
        }
        for byte in chunk.invalid() {
            use std::fmt::Write;
            let _ = write!(result, "\\x{byte:02x}");
        }
    }
    result
}

fn oid(value: &[u8]) -> Option<&str> {
    (matches!(value.len(), 40 | 64) && value.iter().all(u8::is_ascii_hexdigit))
        .then(|| std::str::from_utf8(value).expect("hexadecimal object name"))
}

fn has_object(name: &str) -> bool {
    name.bytes().any(|byte| byte != b'0')
}

fn object_line(value: &[u8]) -> Result<&str, Fault> {
    value
        .strip_suffix(b"\n")
        .and_then(oid)
        .ok_or_else(|| Code::GitUnreadable.into())
}

fn parse_diff(output: &[u8]) -> Result<BTreeMap<Vec<u8>, Item>, Fault> {
    let bad = Code::GitUnreadable;
    let mut items = BTreeMap::new();
    let mut records = output.split(|byte| *byte == 0).peekable();
    while records.peek().is_some_and(|value| value.starts_with(b":")) {
        let header = std::str::from_utf8(&records.next().ok_or(bad)?[1..]).map_err(|_| bad)?;
        let [old_mode, new_mode, old_object, new_object, status] =
            <[_; 5]>::try_from(header.split(' ').collect::<Vec<_>>()).map_err(|_| bad)?;
        let status = match status.as_bytes().first() {
            Some(b'A') => Status::Added,
            Some(b'D') => Status::Deleted,
            Some(b'R' | b'C') => Status::Renamed,
            Some(b'U') => Status::Conflict,
            Some(b'M' | b'T') => Status::Modified,
            _ => return Err(bad.into()),
        };
        let first = records.next().filter(|path| !path.is_empty()).ok_or(bad)?;
        let (path, previous) = if status == Status::Renamed {
            (
                records.next().filter(|path| !path.is_empty()).ok_or(bad)?,
                Some(first.to_vec()),
            )
        } else {
            (first, None)
        };
        items.insert(
            path.to_vec(),
            Item {
                previous,
                status: Some(status),
                old_mode: old_mode.into(),
                new_mode: new_mode.into(),
                old_object: oid(old_object.as_bytes()).ok_or(bad)?.into(),
                new_object: oid(new_object.as_bytes()).ok_or(bad)?.into(),
                ..Item::default()
            },
        );
    }
    while let Some(record) = records.next().filter(|value| !value.is_empty()) {
        let mut pieces = record.splitn(3, |byte| *byte == b'\t');
        let number = |bytes| std::str::from_utf8(bytes).ok()?.parse::<usize>().ok();
        let added = number(pieces.next().ok_or(bad)?);
        let removed = number(pieces.next().ok_or(bad)?);
        let name = pieces.next().ok_or(bad)?;
        let name = if name.is_empty() {
            records.next().ok_or(bad)?; // previous path of a rename
            records.next().ok_or(bad)?
        } else {
            name
        };
        let item = items.get_mut(name).ok_or(bad)?;
        item.counts = added.zip(removed);
        if item.counts.is_none() {
            item.notice = Some(Notice::BinaryOrLarge);
        }
    }
    Ok(items)
}

fn paths(bytes: &[u8]) -> impl Iterator<Item = &[u8]> {
    bytes
        .split(|byte| *byte == 0)
        .filter(|path| !path.is_empty())
}

fn preview_notice(error: Fault) -> Notice {
    match error.code {
        Code::NotText | Code::FileTooLarge | Code::GitListTooLarge => Notice::BinaryOrLarge,
        Code::FileBlocked => Notice::Link,
        _ => Notice::Unavailable,
    }
}

fn when_present(
    root: editor::Root<'_>,
    path: &str,
    missing: bool,
) -> Result<(String, bool), Fault> {
    if missing {
        return Ok((String::new(), false));
    }
    editor::read_preview(root, path, BLOB).map(|text| (text, true))
}

fn bounded<T: Default>(result: Result<T, Fault>, partial: &mut bool) -> Result<T, Fault> {
    result.or_else(|error| {
        if matches!(error.code, Code::GitListTooLarge | Code::GitTimeout) {
            *partial = true;
            Ok(T::default())
        } else {
            Err(error)
        }
    })
}

impl Workspace {
    pub fn changes(&self, id: &str, scope: Scope, selected: Option<&str>) -> Result<View, Fault> {
        look(&self.resolve(id)?, scope, selected)
    }
}

fn look(tree: &Worktree, scope: Scope, selected: Option<&str>) -> Result<View, Fault> {
    let git = match ReadGit::open(tree) {
        Ok(git) => git,
        Err(error) if error.code == Code::GitListTooLarge => {
            return Ok(View {
                base: None,
                files: Vec::new(),
                partial: true,
                submodules: false,
                preview: None,
                request_page: None,
            })
        }
        Err(error) => return Err(error),
    };
    let head = git.head()?;
    let base = head.as_deref().and_then(|head| git.base(head));
    let compare = match scope {
        Scope::All => base
            .as_ref()
            .map(|base| base.commit.as_str())
            .or(head.as_deref()),
        Scope::Pending => head.as_deref(),
    };
    let mut partial = false;
    let compare = git.comparison(compare)?;
    let mut items = bounded(git.tracked(&compare, &[]), &mut partial)?;
    let staged = bounded(
        git.run(&["ls-files", "--stage", "-z"], true, false),
        &mut partial,
    )?;
    let mut submodules = false;
    for entry in paths(&staged) {
        let split = entry
            .iter()
            .position(|byte| *byte == b'\t')
            .ok_or(Code::GitUnreadable)?;
        let (metadata, path) = entry.split_at(split);
        submodules |= metadata.starts_with(b"160000 ");
        if !metadata.ends_with(b" 0") {
            items.entry(path[1..].to_vec()).or_default().status = Some(Status::Conflict);
        }
    }
    let untracked = bounded(
        git.run(
            &["ls-files", "--others", "--exclude-standard", "-z"],
            true,
            false,
        ),
        &mut partial,
    )?;
    let untracked: HashSet<_> = paths(&untracked).collect();
    for path in &untracked {
        items.entry(path.to_vec()).or_default();
    }
    let root = editor::Root::worktree(tree);
    let can_read = editor::can_preview(root);
    partial |= items.len() > FILES;
    // Keep an already open file visible when newly created files sort ahead of it.
    let keep = selected
        .and_then(|selected| {
            items
                .keys()
                .skip(FILES)
                .find(|path| display(path) == selected)
        })
        .cloned();
    let limit = FILES - usize::from(keep.is_some());
    let mut visible: Vec<_> = items
        .into_iter()
        .enumerate()
        .filter_map(|(index, (path, item))| {
            (index < limit || keep.as_ref() == Some(&path)).then_some((path, item))
        })
        .collect();
    for (path, item) in &mut visible {
        item.protect(path, can_read);
    }
    count_lines(&git, root, &compare, &mut visible, &mut partial)?;
    let mut preview = None;
    let mut files = Vec::with_capacity(visible.len());
    for (path, mut item) in visible {
        if item.notice.is_some() && item.notice != Some(Notice::BinaryOrLarge) {
            item.version = None;
        }
        let row = item.row(&path);
        if selected == Some(&row.path) {
            let missing = item.status() == Status::Deleted && !untracked.contains(path.as_slice());
            preview = Some(if let Some(path) = allowed(&path) {
                git.preview(path, &item, missing)
            } else {
                Preview {
                    path: row.path.clone(),
                    patch: String::new(),
                    partial: false,
                    notice: item.notice,
                    editor_path: None,
                }
            });
        }
        files.push(row);
    }
    let request_page = super::push::request_page::upstream(&tree.path);
    tree.verify_git()?;
    Ok(View {
        base,
        files,
        partial,
        submodules,
        preview,
        request_page,
    })
}

fn review_file_metadata(s: &Stat) -> impl Serialize {
    // A remount can assign a different device number to the same file.
    (
        s.identity.1,
        s.mode,
        s.size,
        s.changed.0,
        s.changed.1,
        s.modified.0,
        s.modified.1,
    )
}

fn count_lines(
    git: &ReadGit<'_>,
    root: editor::Root<'_>,
    compare: &str,
    visible: &mut [(Vec<u8>, Item)],
    partial: &mut bool,
) -> Result<(), Fault> {
    let sizes = bounded(
        git.object_sizes(
            visible
                .iter()
                .filter(|(_, item)| item.notice.is_none())
                .flat_map(|(_, item)| [item.old_object.as_str(), item.new_object.as_str()]),
        ),
        partial,
    )?;
    let mut specs = Vec::new();
    let mut budget = 80 * 1024;
    for (path, item) in visible.iter_mut().filter(|(_, item)| item.notice.is_none()) {
        let Some(name) = allowed(path) else { continue };
        let entry = match editor::preview_stat(root, name) {
            Ok(entry) => Some(entry),
            Err(error) if error.code == Code::FileMissing => None,
            Err(error) => {
                item.notice = Some(preview_notice(error));
                continue;
            }
        };
        // Git reports a zero object id for unstaged edits. Reuse the guarded size
        // check so the whole list can invalidate marks without reading every blob.
        item.version = key(&(
            item.status(),
            &item.previous,
            &item.old_object,
            &item.new_object,
            &item.old_mode,
            &item.new_mode,
            entry.as_ref().map(review_file_metadata),
        ))
        .ok();
        if item.status() == Status::Untracked {
            match editor::read_preview(root, name, BLOB) {
                Ok(text) => item.counts = Some((text.lines().count(), 0)),
                Err(error) => item.notice = Some(preview_notice(error)),
            }
            continue;
        }
        let old = sizes.get(&item.old_object).copied().unwrap_or(0);
        let new = sizes.get(&item.new_object).copied().unwrap_or(0);
        let working = entry.map_or(0, |s| s.size);
        if old.max(new).max(working) > BLOB as u64 {
            item.notice = Some(Notice::BinaryOrLarge);
            continue;
        }
        let previous = item.previous.as_deref().and_then(allowed);
        let bytes = name.len() + previous.map_or(0, str::len) + 2;
        if bytes > budget {
            item.notice = Some(Notice::Unavailable);
            continue;
        }
        budget -= bytes;
        specs.extend(previous);
        specs.push(name);
    }
    if specs.is_empty() {
        return Ok(());
    }
    let stats = bounded(git.tracked(compare, &specs), partial)?;
    for (path, item) in visible
        .iter_mut()
        .filter(|(_, item)| item.notice.is_none() && item.status() != Status::Untracked)
    {
        if let Some(stat) = stats
            .get(path)
            .filter(|stat| stat.previous == item.previous)
        {
            item.counts = stat.counts;
            item.notice = stat.notice;
        } else if item.status() != Status::Conflict {
            item.notice = Some(Notice::Unavailable);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
