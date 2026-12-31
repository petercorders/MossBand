//! A commit uses a fresh index for the reviewed tree and a copy of the user's index for
//! reconciliation. Paths are validated and blobs come from the exact bytes shown in the review.

use super::*;
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;

mod native;
mod transaction;

pub use native::{run_helper, stop, HELPER_FLAG};

const MAX_SELECTED: usize = 40;
const MAX_REVIEW: usize = 2 * 1024 * 1024;
const MAX_MESSAGE: usize = 16 * 1024;
const HOOKS_PATH: &str = "core.hooksPath";
const FSMONITOR: &str = "core.fsmonitor";
const SIGN_FORMAT: &str = "gpg.format";
const COMMIT_HOOKS: [&str; 4] = [
    "pre-commit",
    "prepare-commit-msg",
    "commit-msg",
    "post-commit",
];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Action {
    Status,
    Prepare {
        files: Vec<Selection>,
    },
    Commit {
        review: Review,
        message: String,
        attempt: String,
    },
    Cancel {
        attempt: String,
    },
    Progress {
        attempt: String,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Selection {
    path: String,
    previous: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Answer {
    Ready,
    Prepared {
        review: Review,
        files: Vec<ReviewedFile>,
    },
    Committed {
        commit: String,
        attempt: String,
        #[serde(rename = "indexWarning")]
        index_warning: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        effects: Option<native::Effects>,
    },
    NotCommitted {
        attempt: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        problem: Option<Fault>,
        #[serde(rename = "retainedStaging", skip_serializing_if = "Vec::is_empty")]
        retained_staging: Vec<String>,
    },
    Blocked {
        receipt: Box<Answer>,
        problem: Fault,
    },
    Done,
    Progress {
        active: bool,
        hook: Option<String>,
        seconds: u64,
    },
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Review {
    branch: String,
    branch_label: String,
    head: String,
    files: Vec<ReviewedPath>,
    #[serde(default)]
    execution: Execution,
}

#[derive(Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
struct Execution {
    hooks: Vec<String>,
    signing: Option<String>,
    stamp: String,
}

impl Execution {
    fn native(&self) -> bool {
        !self.hooks.is_empty() || self.signing.is_some()
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ReviewedPath {
    selection: Selection,
    version: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewedFile {
    patch: String,
    old_mode: Option<String>,
    new_mode: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
struct Entry {
    mode: String,
    object: String,
}

#[derive(Debug)]
struct Candidate {
    /// The file as it is on disk, where Git records other bytes than these.
    disk: Option<String>,
    selection: Selection,
    old: Option<Entry>,
    new: Option<Entry>,
    text: String,
    /// HEAD and index entries for both sides of a rename take part in the review.
    version: String,
    untracked: bool,
}

fn unavailable(command: Result<Vec<u8>, Fault>) -> Result<Option<Vec<u8>>, Fault> {
    match command {
        Err(error) if error == Fault::said(Code::GitFailed, "") => Ok(None),
        value => value.map(Some),
    }
}

fn text_line(output: &[u8]) -> Result<&str, Fault> {
    let text = std::str::from_utf8(output).map_err(|_| Code::GitUnreadable)?;
    text.strip_suffix('\n')
        .filter(|s| !s.contains(['\n', '\r']))
        .ok_or_else(|| Code::GitUnreadable.into())
}

fn checked_ref(git: &ReadGit<'_>) -> Result<String, Fault> {
    let bytes = unavailable(git.original(&["symbolic-ref", "--quiet", "--no-recurse", "HEAD"]))?
        .ok_or(Code::CommitDetached)?;
    let reference = text_line(&bytes)?;
    if !reference.starts_with("refs/heads/")
        || unavailable(git.original(&["symbolic-ref", "--quiet", "--no-recurse", reference]))?
            .is_some()
    {
        return Err(Code::CommitDetached.into());
    }
    git.original(&["check-ref-format", reference])?;
    Ok(reference.to_owned())
}

fn setting(git: &ReadGit<'_>, name: &str) -> Result<Option<String>, Fault> {
    unavailable(git.original(&["config", "--type=bool", "--get", name]))?
        .as_deref()
        .map(text_line)
        .transpose()
        .map(|s| s.map(str::to_owned))
}

fn present(path: &Path) -> Result<bool, Fault> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

fn repository_state(
    git: &ReadGit<'_>,
    locked_by_us: bool,
) -> Result<(String, String, Execution), Fault> {
    let admin = &git.tree.admin;
    if !locked_by_us && (present(&admin.join("index.lock"))? || present(&admin.join("HEAD.lock"))?)
    {
        return Err(Code::CommitLocked.into());
    }
    for state in [
        "MERGE_HEAD",
        "rebase-apply",
        "rebase-merge",
        "CHERRY_PICK_HEAD",
        "REVERT_HEAD",
        "sequencer",
        "BISECT_START",
    ] {
        if present(&admin.join(state))? {
            return Err(Fault::with(Code::CommitOperation, state));
        }
    }
    // Use the copy when reading the index so even a split index is left untouched.
    if !git
        .run(&["ls-files", "--unmerged", "-z"], true, false)?
        .is_empty()
    {
        return Err(Code::CommitConflict.into());
    }
    let reference = checked_ref(git)?;
    let head = git.head()?.ok_or(Code::WorktreeNoCommit)?;
    let execution = execution(git)?;
    for kind in ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"] {
        let identity = git
            .original(&["var", kind])
            .map_err(|err| Fault::because(Code::CommitIdentity, err))?;
        let identity = text_line(&identity)?;
        let (person, _) = identity.rsplit_once("> ").ok_or(Code::CommitIdentity)?;
        let (name, email) = person.rsplit_once(" <").ok_or(Code::CommitIdentity)?;
        if name.trim().is_empty() || email.trim().is_empty() {
            return Err(Code::CommitIdentity.into());
        }
    }
    if !present(&git.shadow.path().join("index"))?
        || !git
            .run(&["rev-parse", "--shared-index-path"], true, false)?
            .is_empty()
        || !super::super::files_refs(|args| git.original(args))?
        || setting(git, "core.sparseCheckout")?.as_deref() == Some("true")
        || setting(git, "core.splitIndex")?.as_deref() == Some("true")
        || cfg!(windows) && setting(git, "core.filemode")?.as_deref() == Some("true")
    {
        return Err(Code::CommitIndex.into());
    }
    Ok((reference, head, execution))
}

fn execution(git: &ReadGit<'_>) -> Result<Execution, Fault> {
    let signing = if setting(git, "commit.gpgsign")?.as_deref() == Some("true") {
        #[cfg(windows)]
        native::require_unsigned(true)?;
        let format = unavailable(git.original(&["config", "--get", SIGN_FORMAT]))?;
        let format = format
            .as_deref()
            .map(text_line)
            .transpose()?
            .unwrap_or("openpgp");
        if !matches!(format, "openpgp" | "ssh" | "x509") {
            return Err(Fault::said(Code::CommitSigning, SIGN_FORMAT));
        }
        Some(format.to_owned())
    } else {
        None
    };
    let configured = unavailable(super::git(
        &git.tree.path,
        &["config", "--path", "--get", HOOKS_PATH],
        TIME,
    ))?;
    let directory = match configured.as_deref().map(text_line).transpose()? {
        Some("") => return Err(Fault::with(Code::CommitHook, HOOKS_PATH)),
        Some(path) => git.tree.path.join(path),
        None => git.tree.project.git_dir.join("hooks"),
    };
    let fsmonitor = unavailable(super::git(
        &git.tree.path,
        &["config", "--get", FSMONITOR],
        TIME,
    ))?;
    if fsmonitor
        .as_deref()
        .map(text_line)
        .transpose()?
        .is_some_and(|value| {
            !matches!(
                value.to_ascii_lowercase().as_str(),
                "" | "true" | "yes" | "on" | "1" | "false" | "no" | "off" | "0"
            )
        })
    {
        return Err(Fault::with(Code::CommitHook, FSMONITOR));
    }
    #[cfg(windows)]
    if let Some(keys) = unavailable(git.original(&[
        "config",
        "--name-only",
        "--get-regexp",
        r"^hook\..*\.command$",
    ]))? {
        let key = keys.split(|byte| *byte == b'\n').next().unwrap_or_default();
        return Err(Fault::with(Code::CommitHook, display(key)));
    }
    let (hooks, identities) = commit_hooks(&directory)?;
    let stamp = if !hooks.is_empty() || signing.is_some() {
        let config = super::git(&git.tree.path, &["config", "--null", "--list"], TIME)?;
        transaction::index_version(
            &[
                config,
                serde_json::to_vec(&identities).map_err(std::io::Error::other)?,
            ]
            .concat(),
        )
    } else {
        String::new()
    };
    Ok(Execution {
        hooks,
        signing,
        stamp,
    })
}

type HookStamp = (PathBuf, u64, u64, u32, i64, i64);
const EXTRA_HOOKS: [&str; 2] = ["post-index-change", "reference-transaction"];

#[cfg(unix)]
fn commit_hooks(directory: &Path) -> Result<(Vec<String>, Vec<HookStamp>), Fault> {
    let mut hooks = Vec::new();
    let mut identities = Vec::new();
    for name in COMMIT_HOOKS.into_iter().chain(EXTRA_HOOKS) {
        let path = directory.join(name);
        match fs::metadata(&path) {
            Ok(meta) if meta.is_file() && meta.mode() & 0o111 != 0 => {
                if !COMMIT_HOOKS.contains(&name) {
                    return Err(Fault::with(Code::CommitHook, name));
                }
                hooks.push(name.to_owned());
                identities.push((
                    path,
                    meta.dev(),
                    meta.ino(),
                    meta.mode(),
                    meta.ctime(),
                    meta.ctime_nsec(),
                ));
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) if error.raw_os_error() == Some(libc::ENOTDIR) => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok((hooks, identities))
}

#[cfg(windows)]
fn commit_hooks(directory: &Path) -> Result<(Vec<String>, Vec<HookStamp>), Fault> {
    use crate::held_folder::{self, Kind};
    use std::io::ErrorKind;
    let folder = match held_folder::open(directory) {
        Ok(folder) => folder,
        Err(error) if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {
            return Ok((Vec::new(), Vec::new()));
        }
        Err(error) => return Err(Fault::said(Code::CommitHook, error)),
    };
    let mut hooks = Vec::new();
    let mut identities = Vec::new();
    for name in COMMIT_HOOKS.into_iter().chain(EXTRA_HOOKS) {
        let before = identities.len();
        // Git for Windows ignores execute bits and also looks for the .exe suffix.
        for filename in [name.to_owned(), format!("{name}.exe")] {
            match held_folder::stat(&folder, &filename) {
                Ok(stat) if stat.kind == Kind::File && COMMIT_HOOKS.contains(&name) => {
                    identities.push((
                        directory.join(filename),
                        stat.identity.0,
                        stat.identity.1,
                        stat.mode,
                        stat.changed.0,
                        stat.changed.1,
                    ));
                }
                Ok(_) => return Err(Fault::with(Code::CommitHook, filename)),
                Err(error) if error.kind() == ErrorKind::NotFound => {}
                Err(error) => return Err(Fault::because(Code::CommitHook, error.into())),
            }
        }
        if identities.len() != before {
            hooks.push(name.to_owned());
        }
    }
    Ok((hooks, identities))
}

fn selections(files: &[Selection]) -> Result<Vec<&str>, Fault> {
    if files.is_empty() || files.len() > MAX_SELECTED {
        return Err(Fault::with(Code::CommitSelection, MAX_SELECTED));
    }
    let mut seen = HashSet::new();
    let mut names = Vec::new();
    for name in files
        .iter()
        .flat_map(|file| std::iter::once(file.path.as_str()).chain(file.previous.as_deref()))
    {
        if allowed(name.as_bytes()).is_none() || !seen.insert(name) {
            return Err(Fault::with(Code::CommitProtected, display(name.as_bytes())));
        }
        names.push(name);
    }
    Ok(names)
}

fn entries(output: &[u8], index: bool) -> Result<BTreeMap<&str, (&str, Entry)>, Fault> {
    let mut entries = BTreeMap::new();
    for record in paths(output) {
        let line = std::str::from_utf8(record).map_err(|_| Code::GitUnreadable)?;
        let (meta, name) = line.split_once('\t').ok_or(Code::GitUnreadable)?;
        let words: Vec<_> = meta.split(' ').collect();
        let (flag, mode, object) = match words.as_slice() {
            [flag, mode, object, "0"] if index => (*flag, *mode, *object),
            [mode, _kind, object] if !index => ("H", *mode, *object),
            _ => return Err(Code::CommitIndex.into()),
        };
        entries.insert(
            name,
            (
                flag,
                Entry {
                    mode: mode.to_owned(),
                    object: oid(object.as_bytes())
                        .ok_or(Code::GitUnreadable)?
                        .to_owned(),
                },
            ),
        );
    }
    Ok(entries)
}

#[derive(Default)]
struct Conversion {
    filter: bool,
    eol: bool,
    text: Option<bool>,
    crlf: Option<bool>,
    /// `text=auto`: Git decides from the content.
    auto: bool,
    /// A `text` or `eol` value that Git itself does not know.
    odd: bool,
}

impl Conversion {
    /// Whether nothing but line endings, by `core.autocrlf`, `text` or `eol`, could change
    /// this file on its way into Git.
    fn line_endings_only(&self) -> bool {
        !self.filter && !self.odd && self.crlf.is_none()
    }

    /// Whether Git leaves the line endings of a file it already holds with CRLF.
    fn keeps_held_crlf(&self) -> bool {
        self.auto || (self.text.is_none() && !self.eol)
    }

    fn transforms(&self, text: &str, autocrlf: bool) -> bool {
        let normalize = self.text.or(self.crlf);
        self.filter
            || (normalize != Some(false)
                && (self.eol || normalize == Some(true) || autocrlf)
                && text.contains('\r'))
    }
}

fn attributes(git: &ReadGit<'_>, names: &[&str]) -> Result<BTreeMap<String, Conversion>, Fault> {
    let output = git.original(
        &[
            &[
                "check-attr",
                "-z",
                "filter",
                "working-tree-encoding",
                "ident",
                "text",
                "crlf",
                "eol",
                "--",
            ][..],
            names,
        ]
        .concat(),
    )?;
    let records: Vec<_> = paths(&output).collect();
    let (fields, remainder) = records.as_chunks::<3>();
    let mut attributes: BTreeMap<_, Conversion> = BTreeMap::new();
    for &[path, name, value] in fields {
        let active = !matches!(value, b"unset" | b"unspecified");
        let path = std::str::from_utf8(path).map_err(|_| Code::GitUnreadable)?;
        let conversion = attributes.entry(path.to_owned()).or_default();
        match name {
            b"eol" => {
                conversion.eol = active;
                conversion.odd |= active && !matches!(value, b"lf" | b"crlf");
            }
            b"text" if value != b"unspecified" => {
                conversion.text = Some(active);
                conversion.auto = value == b"auto";
                conversion.odd |= !matches!(value, b"set" | b"unset" | b"auto");
            }
            b"crlf" if value != b"unspecified" => conversion.crlf = Some(active),
            b"filter" | b"working-tree-encoding" | b"ident" => conversion.filter |= active,
            _ => {}
        }
    }
    if !remainder.is_empty() {
        return Err(Code::GitUnreadable.into());
    }
    Ok(attributes)
}

type FileStamp = ((u64, u64), u32, (i64, i64));

#[cfg(unix)]
fn work_stamp(path: &Path) -> std::io::Result<Option<FileStamp>> {
    let meta = fs::symlink_metadata(path)?;
    Ok(meta.is_file().then(|| {
        (
            (meta.dev(), meta.ino()),
            meta.mode(),
            (meta.ctime(), meta.ctime_nsec()),
        )
    }))
}

#[cfg(windows)]
fn work_stamp(path: &Path) -> std::io::Result<Option<FileStamp>> {
    use crate::held_folder::{self, Kind};
    use std::io::ErrorKind::InvalidInput;
    let parent = held_folder::open(path.parent().ok_or(InvalidInput)?)?;
    let stat = held_folder::stat(&parent, path.file_name().ok_or(InvalidInput)?)?;
    Ok((stat.kind == Kind::File).then_some((stat.identity, stat.mode, stat.changed)))
}

fn work_file(
    git: &ReadGit<'_>,
    name: &str,
    old: Option<&Entry>,
    staged: Option<&Entry>,
    executable: bool,
) -> Result<(Option<Entry>, String), Fault> {
    let root = editor::Root::worktree(git.tree);
    let target = git.tree.path.join(name);
    let before = match work_stamp(&target) {
        Ok(Some(stamp)) => stamp,
        Ok(None) => return Err(Fault::with(Code::CommitSpecial, name)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            // A symlinked or otherwise blocked parent is distinct from an absent file.
            return match editor::preview_size(root, name) {
                Err(fault) if fault.code == Code::FileMissing => Ok((None, String::new())),
                Err(fault) => Err(Fault::because(Code::CommitSpecial, fault)),
                Ok(_) => Err(Fault::with(Code::CommitChanged, name)),
            };
        }
        Err(error) => return Err(error.into()),
    };
    let content = editor::read_preview(root, name, BLOB)?;
    if work_stamp(&target)? != Some(before) {
        return Err(Fault::with(Code::CommitChanged, name));
    }
    let mode = if executable {
        if before.1 & 0o100 != 0 {
            "100755"
        } else {
            "100644"
        }
    } else {
        staged.or(old).map_or("100644", |entry| entry.mode.as_str())
    };
    let object = git.run_with_input(
        &["hash-object", "--no-filters", "--stdin"],
        true,
        false,
        Some(content.as_bytes().to_vec()),
    )?;
    Ok((
        Some(Entry {
            mode: mode.into(),
            object: object_line(&object)?.into(),
        }),
        content,
    ))
}

struct Contents<'a> {
    git: &'a ReadGit<'a>,
    head: &'a BTreeMap<&'a str, (&'a str, Entry)>,
    staged: &'a BTreeMap<&'a str, (&'a str, Entry)>,
    conversions: BTreeMap<String, Conversion>,
    autocrlf: bool,
    intent_to_add: HashSet<String>,
    executable: bool,
}

struct PathContent<'a> {
    disk: Option<String>,
    old: Option<&'a Entry>,
    staged: Option<&'a Entry>,
    new: Option<Entry>,
    text: String,
}

impl Contents<'_> {
    fn at(&self, path: &str) -> Result<PathContent<'_>, Fault> {
        let old = self.head.get(path).map(|(_, entry)| entry);
        let staged = self.staged.get(path);
        if staged.is_some_and(|(flag, _)| *flag != "H") {
            return Err(Fault::with(Code::CommitHiddenIndex, path));
        }
        let staged = staged.map(|(_, entry)| entry);
        if self.intent_to_add.contains(path) {
            return Err(Fault::with(Code::CommitPartlyStaged, path));
        }
        if old
            .into_iter()
            .chain(staged)
            .any(|entry| !matches!(entry.mode.as_str(), "100644" | "100755"))
        {
            return Err(Fault::with(Code::CommitSpecial, path));
        }
        let (new, text) = work_file(self.git, path, old, staged, self.executable)
            .map_err(|fault| Fault::with(Code::CommitUnreadable, path).with_cause(fault))?;
        let Some(conversion) = self.conversions.get(path) else {
            return Err(Fault::with(Code::CommitFilter, path));
        };
        let (mut new, mut text, mut disk) = (new, text, None);
        if conversion.transforms(&text, self.autocrlf) {
            // Git for Windows sets core.autocrlf, so this is how its files usually are.
            if !cfg!(windows) || !conversion.line_endings_only() {
                return Err(Fault::with(Code::CommitFilter, path));
            }
            if let Some(entry) = &mut new {
                let known = staged.or(old).filter(|_| conversion.keeps_held_crlf());
                if let Some(recorded) = self.recorded(path, known, &entry.object, &text)? {
                    entry.object = recorded.0;
                    disk = Some(std::mem::replace(&mut text, recorded.1));
                }
            }
        }
        if staged != old && staged != new.as_ref() {
            return Err(Fault::with(Code::CommitPartlyStaged, path));
        }
        if old.is_none() && staged.is_none() && new.is_some() {
            let untracked = self.git.run(
                &[
                    "ls-files",
                    "--others",
                    "--exclude-standard",
                    "-z",
                    "--",
                    path,
                ],
                true,
                false,
            )?;
            if !paths(&untracked).any(|name| name == path.as_bytes()) {
                return Err(Fault::with(Code::CommitProtected, path));
            }
        }
        Ok(PathContent {
            disk,
            old,
            staged,
            new,
            text,
        })
    }

    /// What `git add` records for a file whose line endings may be converted, when that is
    /// not what is on disk: the object and its text. `known` is what Git already holds, where
    /// that decides the conversion.
    fn recorded(
        &self,
        path: &str,
        known: Option<&Entry>,
        plain: &str,
        text: &str,
    ) -> Result<Option<(String, String)>, Fault> {
        if let Some(entry) = known {
            let held = self.git.blob(&entry.object)?;
            if held.contains("\r\n") {
                // Git ignores those CRLF if it takes the held file for binary, and
                // `hash-object` cannot be asked. Refuse what could be taken so.
                let rest = held.replace("\r\n", "");
                if rest.contains(|c: char| c.is_ascii_control() && !matches!(c, '\t' | '\n')) {
                    return Err(Fault::with(Code::CommitFilter, path));
                }
                return Ok(None);
            }
        }
        let hash = |how: &str, bytes: &str| -> Result<String, Fault> {
            let input = Some(bytes.as_bytes().to_vec());
            // Git warns about mixed line endings, which is not a failure.
            let args = ["-c", "core.safecrlf=false", "hash-object", how, "--stdin"];
            let object = self.git.run_with_input(&args, true, false, input)?;
            Ok(object_line(&object)?.into())
        };
        let object = hash(&format!("--path={path}"), text)?;
        if object == plain {
            return Ok(None);
        }
        let converted = text.replace("\r\n", "\n");
        if hash("--no-filters", &converted)? != object {
            return Err(Fault::with(Code::CommitFilter, path));
        }
        Ok(Some((object, converted)))
    }

    fn candidate(&self, selection: Selection) -> Result<Candidate, Fault> {
        let PathContent {
            disk,
            old,
            staged,
            new,
            text,
        } = self.at(&selection.path)?;
        let (previous, from_stage) = match &selection.previous {
            Some(path) => {
                let PathContent {
                    old: previous,
                    staged: from_stage,
                    new: on_disk,
                    ..
                } = self.at(path)?;
                if previous.is_none() || on_disk.is_some() || old.is_some() || new.is_none() {
                    return Err(Fault::with(Code::CommitChanged, &selection.path));
                }
                (previous, from_stage)
            }
            None => (old, staged),
        };
        if selection.previous.is_none() && old == new.as_ref() {
            return Err(Fault::with(Code::CommitChanged, &selection.path));
        }
        let version = key(&(&selection, old, staged, &new, previous, from_stage))?;
        Ok(Candidate {
            disk,
            untracked: old.is_none() && staged.is_none(),
            selection,
            old: previous.cloned(),
            new,
            text,
            version,
        })
    }
}

fn candidates(
    git: &ReadGit<'_>,
    head: &str,
    files: Vec<Selection>,
) -> Result<Vec<Result<Candidate, Fault>>, Fault> {
    let names = selections(&files)?;
    let tracked = git.original(
        &[
            &["ls-tree", "-r", "-z", "--full-tree", head, "--"][..],
            &names,
        ]
        .concat(),
    )?;
    let index = git.run(
        &[&["ls-files", "--stage", "-v", "-z", "--"][..], &names].concat(),
        true,
        false,
    )?;
    let config = unavailable(git.original(&["config", "--get", "core.autocrlf"]))?;
    let autocrlf = config
        .as_deref()
        .map(text_line)
        .transpose()?
        .is_some_and(|value| {
            !matches!(
                value.to_ascii_lowercase().as_str(),
                "false" | "no" | "off" | "0"
            )
        });
    let staged_diff = |intent| {
        git.run(
            &[
                &[
                    "diff",
                    "--cached",
                    "--name-only",
                    "--no-renames",
                    "-z",
                    intent,
                    head,
                    "--",
                ][..],
                &names,
            ]
            .concat(),
            true,
            false,
        )
    };
    let visible = staged_diff("--ita-visible-in-index")?;
    let invisible = staged_diff("--ita-invisible-in-index")?;
    let actual: HashSet<_> = paths(&invisible).collect();
    let intent_to_add = paths(&visible)
        .filter(|path| !actual.contains(path))
        .map(|path| String::from_utf8_lossy(path).into_owned())
        .collect();
    let contents = Contents {
        git,
        head: &entries(&tracked, false)?,
        staged: &entries(&index, true)?,
        conversions: attributes(git, &names)?,
        autocrlf,
        intent_to_add,
        executable: cfg!(unix) && setting(git, "core.filemode")?.as_deref() != Some("false"),
    };
    Ok(files
        .into_iter()
        .map(|file| contents.candidate(file))
        .collect())
}

fn prepare(git: &ReadGit<'_>, files: Vec<Selection>) -> Result<Answer, Fault> {
    let (reference, head, execution) = repository_state(git, false)?;
    let candidates = candidates(git, &head, files)?;
    let mut reviewed = Vec::new();
    let mut patches = Vec::new();
    let mut remaining = MAX_REVIEW;
    for candidate in candidates {
        let candidate = candidate?;
        let old = match &candidate.old {
            Some(entry) => git.blob(&entry.object)?,
            None => String::new(),
        };
        let (patch, partial) = git.patch(&old, &candidate.text, true)?;
        if partial || patch.len() > remaining {
            return Err(Fault::with(
                Code::CommitUnreadable,
                candidate.selection.path,
            ));
        }
        remaining -= patch.len();
        patches.push(ReviewedFile {
            patch,
            old_mode: candidate.old.map(|entry| entry.mode),
            new_mode: candidate.new.map(|entry| entry.mode),
        });
        reviewed.push(ReviewedPath {
            selection: candidate.selection,
            version: candidate.version,
        });
    }
    git.tree.verify_git()?;
    Ok(Answer::Prepared {
        review: Review {
            branch_label: display(reference.trim_start_matches("refs/heads/").as_bytes()),
            branch: reference,
            head,
            files: reviewed,
            execution,
        },
        files: patches,
    })
}

fn recheck(git: &ReadGit<'_>, review: &Review, locked: bool) -> Result<Vec<Candidate>, Fault> {
    let (reference, head, execution) = repository_state(git, locked)?;
    if reference != review.branch || head != review.head {
        return Err(Code::CommitHeadChanged.into());
    }
    if execution != review.execution {
        return Err(Code::CommitSetupChanged.into());
    }
    let files = review
        .files
        .iter()
        .map(|file| file.selection.clone())
        .collect();
    let candidates = candidates(git, &head, files)?;
    let mut changed = Vec::new();
    let mut unchanged = Vec::new();
    for (candidate, checked) in candidates.into_iter().zip(&review.files) {
        match candidate {
            Ok(candidate) if candidate.version == checked.version => unchanged.push(candidate),
            _ => changed.push(checked.selection.path.as_str()),
        }
    }
    if !changed.is_empty() {
        return Err(Fault::with(Code::CommitChanged, changed.join("\n")));
    }
    Ok(unchanged)
}

pub fn dispatch(tree: &Worktree, data: &Path, action: Action) -> Result<Answer, Fault> {
    if !tree.has_git() {
        return Err(Code::FolderGitOptional.into());
    }
    #[cfg(windows)]
    if matches!(action, Action::Prepare { .. } | Action::Commit { .. }) {
        if let Action::Commit { review, .. } = &action {
            native::require_unsigned(review.execution.signing.is_some())?;
        }
        tree.verify_git()?;
        native::check_unsigned(&tree.path)?;
    }
    match &action {
        Action::Cancel { attempt } | Action::Progress { attempt } => {
            if !valid_attempt(attempt) {
                return Err(Code::CommitUnknown.into());
            }
            let folder = data.join("commit-attempts");
            let checkout = tree.checkout()?;
            return if matches!(action, Action::Cancel { .. }) {
                native::cancel(&folder, &checkout, attempt);
                Ok(Answer::Done)
            } else {
                native::progress(&folder, &checkout, attempt)
            };
        }
        _ => {}
    }
    let stored = transaction::Journal::lock(tree, data)?;
    let answer = stored.recover()?;
    if matches!(answer, Answer::Blocked { .. }) {
        return Ok(answer);
    }
    match action {
        Action::Status => {
            let state = ReadGit::open(tree).and_then(|git| repository_state(&git, false));
            match (answer, state) {
                (answer, Ok(_)) => Ok(answer),
                (Answer::Ready, Err(problem)) => Err(problem),
                (receipt, Err(problem)) => Ok(Answer::Blocked {
                    receipt: Box::new(receipt),
                    problem,
                }),
            }
        }
        Action::Prepare { files } => prepare(&ReadGit::open(tree)?, files),
        Action::Commit {
            review,
            message,
            attempt,
        } => {
            let message = message.trim();
            if message.is_empty() || message.len() > MAX_MESSAGE || message.contains('\0') {
                return Err(Code::CommitMessage.into());
            }
            if !valid_attempt(&attempt) {
                return Err(Code::CommitUnknown.into());
            }
            match &answer {
                Answer::Committed { attempt: done, .. }
                | Answer::NotCommitted { attempt: done, .. }
                    if done == &attempt =>
                {
                    Ok(answer)
                }
                _ if review.execution.native() => stored.perform_native(&review, message, attempt),
                _ => stored.perform(&review, message, attempt),
            }
        }
        Action::Cancel { .. } | Action::Progress { .. } => unreachable!(),
    }
}

fn valid_attempt(id: &str) -> bool {
    id.len() == 36
        && id
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
}

#[cfg(test)]
mod tests;
