//! The branch reference and index have separate atomic writes. A durable intent records the
//! candidate and the inode of our Git locks before publication, so a later process can finish
//! the index exchange or remove our locks without replaying the commit.

use super::*;
use std::{
    io::{self, BufRead, BufReader, Write},
    os::{
        fd::{AsRawFd, RawFd},
        unix::process::CommandExt,
    },
    process::{Child, Stdio},
    sync::mpsc,
    time::Instant,
};
use wait_timeout::ChildExt;

const STAGED: &str = "mossband-commit-index-";
const REF_TIME: Duration = Duration::from_secs(8);

#[cfg(test)]
thread_local! {
    pub(super) static AFTER_PUBLISH: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
    pub(super) static AFTER_INDEX: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
    pub(super) static BEFORE_FINAL_CHECK: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
enum Outcome {
    Preparing,
    Pending,
    Published,
    Committed,
    NotCommitted,
}

#[derive(Deserialize, Serialize)]
struct Attempt {
    id: String,
    old_head: String,
    new_head: String,
    reference: String,
    index_before: String,
    index_after: String,
    staged: String,
    lock_identity: Identity,
    outcome: Outcome,
    index_warning: bool,
}

enum Record {
    Native(native::Attempt),
    Exact(Attempt),
}

#[derive(Deserialize)]
struct RecordTag {
    #[serde(default)]
    native: bool,
    format: Option<u64>,
}

pub(super) struct Journal<'a> {
    tree: &'a Worktree,
    record: PathBuf,
    lock: File,
}

impl Drop for Journal<'_> {
    fn drop(&mut self) {
        // On an ordinary return the Git child or helper has already finished. An
        // explicit unlock also releases the flock if another thread just forked
        // and still has a copy of the close-on-exec descriptor before its exec.
        // If the app is killed, the helper keeps its inherited lock until cleanup.
        unsafe { libc::flock(self.lock.as_raw_fd(), libc::LOCK_UN) };
    }
}

pub(super) fn regular(path: &Path) -> Result<File, Fault> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    if !file.metadata()?.is_file() {
        return Err(Code::CommitIndex.into());
    }
    Ok(file)
}

pub(super) fn index_bytes(path: &Path) -> Result<Vec<u8>, Fault> {
    let mut bytes = Vec::new();
    regular(path)?
        .take(INDEX_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > INDEX_BYTES {
        return Err(Code::CommitIndex.into());
    }
    Ok(bytes)
}

pub(super) fn index_version(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

pub(super) fn same_file(path: &Path, identity: &Identity) -> Result<bool, Fault> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => Ok(metadata.is_file() && Identity::of(&metadata) == *identity),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

impl<'a> Journal<'a> {
    pub(super) fn lock(tree: &'a Worktree, data: &Path) -> Result<Self, Fault> {
        tree.verify_git()?;
        let folder = data.join("commit-attempts");
        fs::create_dir_all(&folder)?;
        let key = tree.checkout()?;
        let lock = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(folder.join(format!("{key}.lock")))?;
        // SAFETY: the descriptor stays open until after all reconciliation, including Git's child.
        if !lock.metadata()?.is_file()
            || unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0
        {
            return Err(Code::CommitBusy.into());
        }
        Ok(Self {
            tree,
            record: folder.join(format!("{key}.json")),
            lock,
        })
    }

    fn store(&self, attempt: &impl Serialize) -> Result<(), Fault> {
        store(&self.record, attempt)
    }

    fn load(&self) -> Result<Option<Record>, Fault> {
        if !present(&self.record)? {
            return Ok(None);
        }
        let mut bytes = Vec::new();
        regular(&self.record)?
            .take(MAX_OUTPUT + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX_OUTPUT {
            return Err(Code::CommitUnknown.into());
        }
        let tag: RecordTag = serde_json::from_slice(&bytes).map_err(|_| Code::CommitUnknown)?;
        if tag.format.is_some_and(|format| format != 1) {
            return Err(Code::CommitUnknown.into());
        }
        let record = if tag.native {
            serde_json::from_slice(&bytes).map(Record::Native)
        } else {
            // Keep the original JSON format and deserialize Identity's u128
            // directly. Serde's untagged-enum buffer does not handle that type.
            serde_json::from_slice(&bytes).map(Record::Exact)
        };
        record.map(Some).map_err(|_| Code::CommitUnknown.into())
    }

    fn validate(&self, attempt: &Attempt) -> Result<(), Fault> {
        if !attempt.staged.starts_with(STAGED)
            || attempt.staged.contains(['/', '\\'])
            || oid(attempt.old_head.as_bytes()).is_none()
            || oid(attempt.new_head.as_bytes()).is_none()
        {
            return Err(Code::CommitUnknown.into());
        }
        Ok(())
    }

    fn remove_locks(&self, attempt: &Attempt) -> Result<(), Fault> {
        self.tree.verify_git()?;
        for name in ["index.lock", attempt.staged.as_str()] {
            let path = self.tree.admin.join(name);
            if same_file(&path, &attempt.lock_identity)? {
                fs::remove_file(path)?;
            }
        }
        File::open(&self.tree.admin)?.sync_all()?;
        Ok(())
    }

    fn reconcile(&self, mut attempt: Attempt) -> Result<Answer, Fault> {
        if attempt.outcome == Outcome::Preparing {
            attempt.outcome = Outcome::NotCommitted;
            self.store(&attempt)?;
        }
        if attempt.outcome == Outcome::Pending {
            let git = ReadGit::open(self.tree)?;
            let head = git.head()?;
            if head.as_ref() == Some(&attempt.new_head) || in_reflog(&git, &attempt)? {
                // Record the successful ref write before releasing the index lock. On restart
                // Git may already have installed a newer index after our rename.
                attempt.outcome = Outcome::Published;
            } else if head.as_ref() == Some(&attempt.old_head)
                && checked_ref(&git)? == attempt.reference
            {
                attempt.outcome = Outcome::NotCommitted;
            } else {
                return Err(Code::CommitUnknown.into());
            }
            self.store(&attempt)?;
        }
        if attempt.outcome == Outcome::Published {
            let lock = self.tree.admin.join("index.lock");
            if same_file(&lock, &attempt.lock_identity)? {
                let index = self.tree.admin.join("index");
                let current = index_version(&index_bytes(&index)?);
                if current != attempt.index_after {
                    let git = ReadGit::open(self.tree)?;
                    if current == attempt.index_before
                        && git.head()?.as_ref() == Some(&attempt.new_head)
                        && index_version(&index_bytes(&lock)?) == attempt.index_after
                    {
                        fs::rename(lock, index)?;
                        File::open(&self.tree.admin)?.sync_all()?;
                        #[cfg(test)]
                        AFTER_INDEX.with(|callback| {
                            if let Some(callback) = callback.take() {
                                callback();
                            }
                        });
                    } else {
                        attempt.index_warning = true;
                    }
                }
            }
            attempt.outcome = Outcome::Committed;
            self.store(&attempt)?;
        }
        self.remove_locks(&attempt)?;
        Ok(match attempt.outcome {
            Outcome::Committed => Answer::Committed {
                commit: attempt.new_head,
                attempt: attempt.id,
                index_warning: attempt.index_warning,
                effects: None,
            },
            Outcome::NotCommitted => Answer::NotCommitted {
                attempt: attempt.id,
                problem: None,
                retained_staging: Vec::new(),
            },
            Outcome::Preparing | Outcome::Pending | Outcome::Published => {
                unreachable!("attempt reconciled above")
            }
        })
    }

    pub(super) fn recover(&self) -> Result<Answer, Fault> {
        match self.load()? {
            None => Ok(Answer::Ready),
            Some(Record::Exact(attempt)) => {
                self.validate(&attempt)?;
                self.reconcile(attempt).map_err(uncertain)
            }
            Some(Record::Native(attempt)) => {
                native::recover(self.tree, &self.record, attempt).map_err(uncertain)
            }
        }
    }

    pub(super) fn perform_native(
        &self,
        review: &Review,
        message: &str,
        id: String,
    ) -> Result<Answer, Fault> {
        native::perform(
            self.tree,
            &self.record,
            self.lock.as_raw_fd(),
            review,
            message,
            id,
        )
    }

    pub(super) fn perform(
        &self,
        review: &Review,
        message: &str,
        id: String,
    ) -> Result<Answer, Fault> {
        let tree = self.tree;
        let git = ReadGit::open(tree)?;
        let candidates = recheck(&git, review, false)?;
        let index = tree.admin.join("index");
        let source = index_bytes(&git.shadow.path().join("index"))?;
        let (commit, after) = prepare_indexes(&git, &review.head, candidates, message)?;
        let after = after.as_deref().unwrap_or(&source);

        // A hard link reserves the Git index lock without replacing a terminal's lock. Its
        // inode is already in the journal if the app exits just after making the link.
        let mut staged = tempfile::Builder::new()
            .prefix(STAGED)
            .tempfile_in(&tree.admin)?;
        staged
            .as_file()
            .set_permissions(fs::metadata(&index)?.permissions())?;
        staged.write_all(after)?;
        staged.as_file().sync_all()?;
        File::open(&tree.admin)?.sync_all()?;
        let name = staged
            .path()
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or(Code::CommitIndex)?;
        let mut attempt = Attempt {
            id,
            old_head: review.head.clone(),
            new_head: commit,
            reference: review.branch.clone(),
            index_before: index_version(&source),
            index_after: index_version(after),
            staged: name.into(),
            lock_identity: Identity::of(&staged.as_file().metadata()?),
            outcome: Outcome::Preparing,
            index_warning: false,
        };
        self.store(&attempt)?;
        let (_file, saved) = staged.keep().map_err(|error| error.error)?;
        let mut commit_sent = false;
        let publish = self.publish(&saved, &mut attempt, review, &mut commit_sent);
        #[cfg(test)]
        AFTER_PUBLISH.with(|callback| {
            if let Some(callback) = callback.take() {
                callback();
            }
        });
        if !commit_sent {
            attempt.outcome = Outcome::Preparing;
        }
        // A tool error or lost reply after "commit" can follow a successful ref write.
        // Always check HEAD before deciding what happened or offering another attempt.
        let checked = self.reconcile(attempt).map_err(uncertain)?;
        match (publish, checked) {
            (_, answer @ Answer::Committed { .. }) => Ok(answer),
            (Err(error), _) => Err(error),
            (Ok(()), answer) => Ok(answer),
        }
    }

    fn publish(
        &self,
        saved: &Path,
        attempt: &mut Attempt,
        review: &Review,
        commit_sent: &mut bool,
    ) -> Result<(), Fault> {
        self.tree.verify_git()?;
        fs::hard_link(saved, self.tree.admin.join("index.lock")).map_err(|error| {
            if error.kind() == io::ErrorKind::AlreadyExists {
                Fault::from(Code::CommitLocked)
            } else {
                error.into()
            }
        })?;
        File::open(&self.tree.admin)?.sync_all()?;
        if index_version(&index_bytes(&self.tree.admin.join("index"))?) != attempt.index_before {
            return Err(Code::CommitIndex.into());
        }
        let mut refs = RefUpdate::open(self.tree, self.lock.as_raw_fd(), &attempt.id)?;
        refs.exchange(
            &format!(
                "start\nupdate HEAD {} {}\nprepare\n",
                attempt.new_head, attempt.old_head
            ),
            &["start: ok", "prepare: ok"],
        )?;
        attempt.outcome = Outcome::Pending;
        self.store(attempt)?;
        // The real HEAD, branch ref and index are now all locked. Check the files once more
        // while these locks are held. Even a later writer can only change the working files.
        #[cfg(test)]
        BEFORE_FINAL_CHECK.with(|callback| {
            if let Some(callback) = callback.take() {
                callback();
            }
        });
        recheck(&ReadGit::open(self.tree)?, review, true)?;
        self.tree.verify_git()?;
        if index_version(&index_bytes(&self.tree.admin.join("index"))?) != attempt.index_before
            || !same_file(&self.tree.admin.join("index.lock"), &attempt.lock_identity)?
        {
            return Err(Code::CommitIndex.into());
        }
        *commit_sent = true;
        refs.exchange("commit\n", &["commit: ok"])
    }
}

pub(super) fn store(path: &Path, value: &impl Serialize) -> Result<(), Fault> {
    let folder = path.parent().ok_or(Code::CommitUnknown)?;
    let mut file = tempfile::NamedTempFile::new_in(folder)?;
    serde_json::to_writer(&mut file, value).map_err(io::Error::other)?;
    file.as_file().sync_all()?;
    file.persist(path).map_err(|error| error.error)?;
    File::open(folder)?.sync_all()?;
    Ok(())
}

pub(super) fn reflog_message(attempt: &str) -> String {
    format!("commit: Mossband ({attempt})")
}

fn in_reflog(git: &ReadGit<'_>, attempt: &Attempt) -> Result<bool, Fault> {
    let output = unavailable(git.original(&[
        "reflog",
        "show",
        "-n64",
        "--no-show-signature",
        "--format=%H%x00%gs",
        "-z",
        &attempt.reference,
    ]))?;
    let message = reflog_message(&attempt.id);
    Ok(output.as_deref().is_some_and(|output| {
        let mut fields = output.split(|byte| *byte == 0);
        while let (Some(object), Some(action)) = (fields.next(), fields.next()) {
            if object == attempt.new_head.as_bytes() && action == message.as_bytes() {
                return true;
            }
        }
        false
    }))
}

pub(super) fn uncertain(fault: Fault) -> Fault {
    if fault.code == Code::CommitUnknown {
        fault
    } else {
        Fault::because(Code::CommitUnknown, fault)
    }
}

fn selected(row: &[u8], targets: &BTreeMap<&str, Option<&Entry>>) -> bool {
    let name = row
        .splitn(2, |b| *b == b'\t')
        .nth(1)
        .and_then(|bytes| std::str::from_utf8(bytes).ok());
    name.is_some_and(|name| targets.contains_key(name))
}

fn prepare_indexes(
    git: &ReadGit<'_>,
    head: &str,
    candidates: Vec<Candidate>,
    message: &str,
) -> Result<(String, Option<Vec<u8>>), Fault> {
    let run = |args: &[&str], input| git.run_with_input(args, true, false, input);
    let targets: BTreeMap<_, _> = candidates
        .iter()
        .flat_map(|file| {
            std::iter::once((file.selection.path.as_str(), file.new.as_ref()))
                .chain(file.selection.previous.as_deref().map(|path| (path, None)))
        })
        .collect();
    for file in &candidates {
        if let Some(entry) = &file.new {
            let object = run(
                &["hash-object", "-w", "--no-filters", "--stdin"],
                Some(file.text.as_bytes().to_vec()),
            )?;
            if object_line(&object)? != entry.object {
                return Err(Code::GitUnreadable.into());
            }
        }
    }

    let stage = |entry: &str, name: &str| format!("{entry}\t{name}\0");
    let mut input = Vec::new();
    let remove = format!("0 {}", "0".repeat(head.len()));
    for (path, entry) in &targets {
        if entry.is_none() {
            input.extend(stage(&remove, path).bytes());
        }
    }
    for (path, entry) in &targets {
        if let Some(entry) = entry {
            input.extend(stage(&format!("{} {}", entry.mode, entry.object), path).bytes());
        }
    }
    let index = git.shadow.path().join("index");
    let user_index = git.shadow.path().join("user-index");
    fs::rename(&index, &user_index)?;
    run(&["read-tree", head], None)?;
    run(&["update-index", "-z", "--index-info"], Some(input.clone()))?;
    let tree = run(&["write-tree"], None)?;
    let tree = object_line(&tree)?;
    let diff = parse_diff(&run(
        &[
            "diff-tree",
            "--no-commit-id",
            "--raw",
            "--no-renames",
            "--no-abbrev",
            "-r",
            "-z",
            head,
            tree,
        ],
        None,
    )?)?;
    if diff.len() != targets.len()
        || targets.iter().any(|(path, expected)| {
            diff.get(path.as_bytes()).is_none_or(|row| match expected {
                Some(entry) => row.new_mode != entry.mode || row.new_object != entry.object,
                None => row.status() != Status::Deleted,
            })
        })
    {
        return Err(Code::CommitIndex.into());
    }

    fs::rename(user_index, &index)?;
    let list = &["ls-files", "-v", "--stage", "-z"];
    let before = run(list, None)?;
    let existing: Vec<_> = paths(&before)
        .filter(|row| selected(row, &targets))
        .collect();
    // A fully staged selection already matches the prospective HEAD. Keep the whole index file
    // in that case, including data unrelated to paths (such as its stat cache and extensions).
    run(&["update-index", "-z", "--index-info"], Some(input))?;
    let after = run(list, None)?;
    if !paths(&before)
        .filter(|row| !selected(row, &targets))
        .eq(paths(&after).filter(|row| !selected(row, &targets)))
    {
        return Err(Code::CommitIndex.into());
    }
    let updated: Vec<_> = paths(&after)
        .filter(|row| selected(row, &targets))
        .collect();
    let selected_bytes = updated
        .iter()
        .flat_map(|row| row.iter().copied().chain([0]))
        .collect::<Vec<_>>();
    let actual = entries(&selected_bytes, true)?;
    if targets
        .iter()
        .any(|(path, entry)| actual.get(path).map(|(_, value)| value) != *entry)
    {
        return Err(Code::CommitIndex.into());
    }

    let output = run_git(
        &git.tree.path,
        &[
            "--no-pager",
            "--no-optional-locks",
            "--no-replace-objects",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "core.hooksPath=/dev/null",
            "commit-tree",
            tree,
            "-p",
            head,
            "-F",
            "-",
        ],
        REF_TIME,
        Some(format!("{message}\n").into_bytes()),
        true,
        false,
        |command| {
            command
                .env("GIT_NO_LAZY_FETCH", "1")
                .env("GIT_ALLOW_PROTOCOL", "");
        },
    )?;
    let bytes = (updated != existing)
        .then(|| index_bytes(&index))
        .transpose()?;
    Ok((object_line(&output)?.to_owned(), bytes))
}

struct RefUpdate {
    child: Child,
    output: mpsc::Receiver<io::Result<String>>,
    errors: mpsc::Receiver<Vec<u8>>,
}

impl RefUpdate {
    fn open(tree: &Worktree, journal: RawFd, attempt: &str) -> Result<Self, Fault> {
        // Updating via the real HEAD reserves both the symbolic HEAD and its branch at prepare,
        // and makes Git write the checkout and branch reflogs together.
        let mut command = crate::git_binary::command();
        command
            .current_dir(&tree.path)
            .process_group(0)
            .args([
                "--no-pager",
                "--no-replace-objects",
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "core.logAllRefUpdates=true",
                "update-ref",
                "-m",
                &reflog_message(attempt),
                "--stdin",
            ])
            .env("LC_ALL", "C")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for (name, _) in
            std::env::vars_os().filter(|(name, _)| name.to_string_lossy().starts_with("GIT_"))
        {
            command.env_remove(name);
        }
        command
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_ALLOW_PROTOCOL", "");
        // SAFETY: the child performs only fcntl before exec. The flock remains live until Git
        // exits even if the app is killed just as Git publishes the branch.
        unsafe {
            command.pre_exec(move || {
                if libc::fcntl(journal, libc::F_SETFD, 0) < 0 {
                    Err(io::Error::last_os_error())
                } else {
                    Ok(())
                }
            });
        }
        let mut child = command.spawn()?;
        let (send, output) = mpsc::channel();
        let stdout = child.stdout.take().expect("piped ref output");
        thread::spawn(move || {
            for line in BufReader::new(stdout).take(4096).lines() {
                if send.send(line).is_err() {
                    break;
                }
            }
        });
        let (send, errors) = mpsc::channel();
        let stderr = child.stderr.take().expect("piped ref errors");
        thread::spawn(move || {
            let mut bytes = Vec::new();
            let _ = stderr.take(4096).read_to_end(&mut bytes);
            let _ = send.send(bytes);
        });
        Ok(Self {
            child,
            output,
            errors,
        })
    }

    fn exchange(&mut self, command: &str, answers: &[&str]) -> Result<(), Fault> {
        let mut stdin = self.child.stdin.as_ref().expect("piped ref input");
        let sent = stdin.write_all(command.as_bytes());
        let deadline = Instant::now() + REF_TIME;
        if sent.is_ok() {
            for answer in answers {
                match self
                    .output
                    .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                {
                    Ok(Ok(line)) if &line == answer => continue,
                    Err(mpsc::RecvTimeoutError::Timeout) => return Err(Code::GitTimeout.into()),
                    _ => return Err(self.failure()),
                }
            }
            return Ok(());
        }
        Err(self.failure())
    }

    fn failure(&self) -> Fault {
        let bytes = self
            .errors
            .recv_timeout(Duration::from_millis(100))
            .unwrap_or_default();
        Fault::said(Code::GitFailed, String::from_utf8_lossy(&bytes).trim())
    }
}

impl Drop for RefUpdate {
    fn drop(&mut self) {
        // EOF aborts a prepared transaction and lets Git remove its own ref locks.
        self.child.stdin.take();
        if !matches!(self.child.wait_timeout(Duration::from_secs(2)), Ok(Some(_))) {
            // SAFETY: the child is the leader of a private process group and has not been reaped.
            unsafe { libc::kill(-(self.child.id() as libc::pid_t), libc::SIGKILL) };
            let _ = self.child.wait();
        }
    }
}
