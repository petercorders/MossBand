use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, Metadata, OpenOptions},
    io::{Read, Write},
    os::unix::{fs::MetadataExt, process::CommandExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, UNIX_EPOCH},
};
use wait_timeout::ChildExt;

const GIT: &str = "/usr/bin/git";
const CHANGED: &str = "워크트리 경로나 Git 정보가 변경되었습니다. 새로고침해 주세요.";
const MAX_OUTPUT: u64 = 8 * 1024 * 1024;

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Identity {
    device: u64,
    inode: u64,
    created: Option<u128>,
}

impl Identity {
    fn of(metadata: &Metadata) -> Self {
        Self {
            device: metadata.dev(),
            inode: metadata.ino(),
            created: metadata
                .created()
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|age| age.as_nanos()),
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Project {
    id: String,
    name: String,
    git_dir: PathBuf,
    identity: Identity,
    separate_primary: Option<PathBuf>,
}

impl Project {
    fn verify(&self) -> Result<(), String> {
        if directory(&self.git_dir)
            .is_ok_and(|(path, id)| path == self.git_dir && id == self.identity)
        {
            Ok(())
        } else {
            Err(
                "등록한 Git 저장소 경로가 이동했거나 교체되었습니다. 현재 폴더를 등록해 주세요."
                    .into(),
            )
        }
    }

    fn worktrees(&self) -> Result<Vec<Listed>, String> {
        self.verify()?;
        let output = git(
            &self.git_dir,
            &["worktree", "list", "--porcelain", "-z"],
            Duration::from_secs(5),
        )?;
        let text = std::str::from_utf8(&output)
            .map_err(|_| "Git 워크트리 목록에 지원되지 않는 파일 이름이 있습니다.")?;
        Ok(text
            .split("\0\0")
            .filter_map(|record| {
                let mut fields = record.split('\0');
                let mut path = PathBuf::from(fields.next()?.strip_prefix("worktree ")?);
                let mut branch = "분리된 HEAD".into();
                let mut available = true;
                let mut bare = false;
                for field in fields {
                    if let Some(name) = field.strip_prefix("branch refs/heads/") {
                        branch = name.into();
                    } else if field == "bare" {
                        bare = true;
                    } else if field == "prunable" || field.starts_with("prunable ") {
                        available = false;
                    }
                }
                // Git reports the separate metadata directory as the primary checkout.
                if path == self.git_dir && !bare {
                    if let Some(root) = &self.separate_primary {
                        path = root.clone();
                    }
                }
                (!bare).then_some(Listed {
                    path,
                    branch,
                    available,
                })
            })
            .collect())
    }
}

struct Listed {
    path: PathBuf,
    branch: String,
    available: bool,
}

struct GitPointer {
    path: PathBuf,
    prefix: &'static [u8],
    target: PathBuf,
}

impl GitPointer {
    fn verify(&self) -> Result<(), String> {
        let bytes = small_file(&self.path)?;
        let relative = bytes.strip_prefix(self.prefix).ok_or(CHANGED)?;
        let path = std::str::from_utf8(relative).map_err(|_| CHANGED)?;
        let path = path.strip_suffix('\n').unwrap_or(path);
        let base = self.path.parent().ok_or(CHANGED)?;
        if fs::canonicalize(base.join(path)).ok().as_ref() != Some(&self.target) {
            return Err(CHANGED.into());
        }
        Ok(())
    }
}

pub struct Worktree {
    pub id: String,
    pub path: PathBuf,
    pub branch: String,
    project: Project,
    identity: Identity,
    admin: PathBuf,
    admin_identity: Identity,
    pointers: Vec<GitPointer>,
}

impl Worktree {
    fn inspect(project: &Project, listed: Listed) -> Result<Self, String> {
        if !listed.available {
            return Err(CHANGED.into());
        }
        let (path, identity) = directory(&listed.path)?;
        let (root, common, admin) = git_paths(&path)?;
        if root != path || common != project.git_dir {
            return Err(CHANGED.into());
        }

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
        if admin != common {
            // Linked worktrees can store both absolute and relative Git pointers.
            pointers.push(GitPointer {
                path: admin.join("gitdir"),
                prefix: b"",
                target: marker,
            });
            pointers.push(GitPointer {
                path: admin.join("commondir"),
                prefix: b"",
                target: common,
            });
        }
        let id = key(&(&project.id, &path, &identity, &admin, &admin_identity))?;
        let worktree = Self {
            id,
            path,
            branch: listed.branch,
            project: project.clone(),
            identity,
            admin,
            admin_identity,
            pointers,
        };
        worktree.verify()?;
        Ok(worktree)
    }

    pub fn same_checkout(&self, other: &Self) -> bool {
        self.identity == other.identity
    }

    pub fn matches_root(&self, metadata: &Metadata) -> bool {
        Identity::of(metadata) == self.identity
    }

    pub fn verify(&self) -> Result<(), String> {
        self.project.verify()?;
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
            name: label(&self.path),
            project: self.project.name.clone(),
            branch: self.branch.clone(),
            path: self.path.clone(),
            state: crate::terminal::Status::Idle,
        }
    }
}

#[derive(Serialize)]
pub struct Room {
    pub id: String,
    pub name: String,
    pub project: String,
    pub branch: String,
    pub path: PathBuf,
    pub state: crate::terminal::Status,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub rooms: Vec<Room>,
    pub project_count: usize,
    pub warnings: Vec<String>,
}

pub struct Workspace {
    data: PathBuf,
}

impl Workspace {
    pub fn new(data: PathBuf) -> Self {
        Self { data }
    }

    fn projects(&self) -> Result<Vec<Project>, String> {
        match fs::read(self.data.join("projects.json")) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(storage_error),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(vec![]),
            Err(error) => Err(storage_error(error)),
        }
    }

    pub fn register(&self, selected: &Path) -> Result<(), String> {
        let (selected, _) = directory(selected)?;
        let (path, git_dir, admin) = git_paths(&selected)
            .map_err(|error| format!("Git 작업 폴더를 확인해 주세요. {error}"))?;
        if selected != path {
            return Err("Git 작업 폴더의 최상위 디렉터리를 선택해 주세요.".into());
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
        };
        let listed = project.worktrees()?;
        if let Some(main) = listed.first() {
            project.name = label(&main.path);
        }
        let entry = listed
            .into_iter()
            .find(|entry| {
                fs::canonicalize(&entry.path)
                    .as_ref()
                    .is_ok_and(|path| path == &selected)
            })
            .ok_or("선택한 폴더가 이 저장소의 Git 워크트리 목록에 없습니다.")?;
        Worktree::inspect(&project, entry)?;

        let _lock = self.lock("projects.lock")?;
        let mut projects = self.projects()?;
        if let Some(entry) = projects.iter_mut().find(|entry| entry.id == project.id) {
            if project.separate_primary.is_none()
                && entry.git_dir == project.git_dir
                && entry.separate_primary.is_some()
            {
                return Ok(());
            }
            if entry.git_dir == project.git_dir
                && entry.name == project.name
                && entry.separate_primary == project.separate_primary
            {
                return Ok(());
            }
            *entry = project;
        } else {
            projects.push(project);
        }
        let mut file = tempfile::NamedTempFile::new_in(&self.data).map_err(storage_error)?;
        let json = serde_json::to_vec_pretty(&projects).map_err(storage_error)?;
        file.write_all(&json).map_err(storage_error)?;
        file.as_file().sync_all().map_err(storage_error)?;
        file.persist(self.data.join("projects.json"))
            .map_err(storage_error)?;
        Ok(())
    }

    fn lock(&self, name: &str) -> Result<File, String> {
        fs::create_dir_all(&self.data).map_err(storage_error)?;
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.data.join(name))
            .map_err(storage_error)?;
        rustix::fs::flock(&lock, rustix::fs::FlockOperation::LockExclusive)
            .map_err(storage_error)?;
        Ok(lock)
    }

    pub fn snapshot(&self) -> Result<Snapshot, String> {
        let projects = self.projects()?;
        let mut snapshot = Snapshot {
            project_count: projects.len(),
            ..Snapshot::default()
        };
        for project in projects {
            match project.worktrees() {
                Ok(entries) => {
                    for entry in entries {
                        let name = label(&entry.path);
                        match Worktree::inspect(&project, entry) {
                            Ok(tree) => snapshot.rooms.push(tree.room()),
                            Err(error) => snapshot
                                .warnings
                                .push(format!("{} / {name} · {error}", project.name)),
                        }
                    }
                }
                Err(error) => snapshot
                    .warnings
                    .push(format!("{} · {error}", project.name)),
            }
        }
        snapshot
            .rooms
            .sort_by(|a, b| (&a.project, &a.path).cmp(&(&b.project, &b.path)));
        Ok(snapshot)
    }

    pub fn resolve(&self, id: &str) -> Result<Worktree, String> {
        if id.len() != 64 || !id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err("워크트리 식별자를 확인해 주세요.".into());
        }
        for project in self.projects()? {
            let Ok(entries) = project.worktrees() else {
                continue;
            };
            for entry in entries {
                if let Ok(tree) = Worktree::inspect(&project, entry) {
                    if tree.id == id {
                        return Ok(tree);
                    }
                }
            }
        }
        Err(CHANGED.into())
    }

    pub fn create(&self, worktree_id: &str, name: &str) -> Result<Room, String> {
        if name.is_empty()
            || name.len() > 64
            || !name.as_bytes()[0].is_ascii_alphanumeric()
            || !name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
        {
            return Err("브랜치 이름은 영문 또는 숫자로 시작하고 영문, 숫자, 점, 밑줄, 하이픈을 쓸 수 있습니다.".into());
        }
        let _lock = self.lock("worktrees.lock")?;
        let base = self.resolve(worktree_id)?;
        let parent = self.data.join("worktrees").join(&base.project.id);
        fs::create_dir_all(&parent).map_err(storage_error)?;
        let (parent, _) = directory(&parent)?;
        let path = parent.join(name);
        if !matches!(fs::symlink_metadata(&path), Err(error) if error.kind() == std::io::ErrorKind::NotFound)
        {
            return Err("같은 이름의 워크트리 경로가 이미 있습니다. 목록을 새로고침하거나 다른 이름을 써 주세요.".into());
        }
        let path_string = path.to_str().ok_or("워크트리 경로를 읽을 수 없습니다.")?;
        base.verify()?;
        git(
            &base.path,
            &[
                "-c",
                "core.hooksPath=/dev/null",
                "worktree",
                "add",
                "-b",
                name,
                "--",
                path_string,
                "HEAD",
            ],
            Duration::from_secs(30),
        )
        .map_err(|error| {
            format!("워크트리를 만들지 못했습니다. 목록을 확인한 뒤 다시 시도해 주세요. {error}")
        })?;
        let entry = base
            .project
            .worktrees()?
            .into_iter()
            .find(|entry| entry.path == path)
            .ok_or("Git 작업 뒤 새 워크트리를 확인할 수 없습니다. 목록을 새로고침해 주세요.")?;
        Ok(Worktree::inspect(&base.project, entry)?.room())
    }
}

fn storage_error(error: impl std::fmt::Display) -> String {
    format!("프로젝트 등록 정보를 읽거나 저장할 수 없습니다. {error}")
}

fn label(path: &Path) -> String {
    path.file_name()
        .unwrap_or(path.as_os_str())
        .to_string_lossy()
        .into_owned()
}

fn key(value: &impl Serialize) -> Result<String, String> {
    let bytes = serde_json::to_vec(value).map_err(|_| "워크트리 경로를 읽을 수 없습니다.")?;
    Ok(Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

fn directory(path: &Path) -> Result<(PathBuf, Identity), String> {
    if !path.is_absolute() {
        return Err("절대 경로의 로컬 폴더를 선택해 주세요.".into());
    }
    let canonical = fs::canonicalize(path).map_err(|_| CHANGED)?;
    let metadata = fs::metadata(&canonical).map_err(|_| CHANGED)?;
    if !metadata.is_dir()
        || canonical
            .to_str()
            .is_none_or(|path| path.contains(['\r', '\n']))
    {
        return Err("이 폴더 경로는 지원되지 않습니다.".into());
    }
    Ok((canonical, Identity::of(&metadata)))
}

fn small_file(path: &Path) -> Result<Vec<u8>, String> {
    let metadata = fs::symlink_metadata(path).map_err(|_| CHANGED)?;
    if !metadata.is_file() || metadata.len() > 8192 {
        return Err(CHANGED.into());
    }
    let mut bytes = Vec::new();
    // A replacement fifo or symlink cannot block a terminal read.
    use std::os::unix::fs::OpenOptionsExt;
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| CHANGED)?
        .take(8193)
        .read_to_end(&mut bytes)
        .map_err(|_| CHANGED)?;
    if bytes.len() > 8192 {
        return Err(CHANGED.into());
    }
    Ok(bytes)
}

fn parse_path(bytes: &[u8]) -> Result<PathBuf, String> {
    let text = std::str::from_utf8(bytes).map_err(|_| CHANGED)?;
    let path = PathBuf::from(text.strip_suffix('\n').unwrap_or(text));
    if !path.is_absolute() {
        return Err(CHANGED.into());
    }
    Ok(path)
}

fn git_paths(path: &Path) -> Result<(PathBuf, PathBuf, PathBuf), String> {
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

fn git(cwd: &Path, args: &[&str], timeout: Duration) -> Result<Vec<u8>, String> {
    let mut command = Command::new(GIT);
    command
        .current_dir(cwd)
        .process_group(0)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (key, _) in std::env::vars_os().filter(|(key, _)| {
        key.to_string_lossy().starts_with("GIT_") && key != "GIT_TERMINAL_PROMPT"
    }) {
        command.env_remove(key);
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("Git을 실행할 수 없습니다. {error}"))?;
    let read = |source: Box<dyn Read + Send>| {
        let (send, receive) = std::sync::mpsc::sync_channel(1);
        thread::spawn(move || {
            let mut bytes = Vec::new();
            let result = source.take(MAX_OUTPUT + 1).read_to_end(&mut bytes);
            let _ = send.send(result.map(|_| bytes));
        });
        receive
    };
    let output = read(Box::new(child.stdout.take().expect("piped Git stdout")));
    let error = read(Box::new(child.stderr.take().expect("piped Git stderr")));
    let deadline = std::time::Instant::now() + timeout;
    let status = match child.wait_timeout(timeout) {
        Ok(Some(status)) => status,
        _ => {
            // SAFETY: this child is leader of a new process group and hasn't been reaped.
            unsafe { libc::kill(-(child.id() as libc::pid_t), libc::SIGKILL) };
            let _ = child.kill();
            let _ = child.wait();
            return Err("Git 작업의 결과를 확인할 시간이 초과되었습니다.".into());
        }
    };
    let receive = |receiver: std::sync::mpsc::Receiver<std::io::Result<Vec<u8>>>| {
        receiver
            .recv_timeout(deadline.saturating_duration_since(std::time::Instant::now()))
            .ok()
            .and_then(Result::ok)
            .ok_or("Git 결과를 읽을 수 없습니다.")
    };
    if !status.success() {
        let bytes = receive(error)?;
        return Err(String::from_utf8_lossy(&bytes[..bytes.len().min(4096)])
            .trim()
            .to_owned());
    }
    let bytes = receive(output)?;
    if bytes.len() as u64 > MAX_OUTPUT {
        return Err("Git 워크트리 목록이 너무 큽니다.".into());
    }
    Ok(bytes)
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::editor;
    use std::sync::Barrier;

    pub struct Fixture {
        pub dir: tempfile::TempDir,
        pub repo: PathBuf,
        pub data: PathBuf,
    }

    impl Fixture {
        pub fn new(commit: bool) -> Self {
            let dir = tempfile::tempdir().unwrap();
            let repo = dir.path().join("sample checkout");
            fs::create_dir(&repo).unwrap();
            let repo = repo.canonicalize().unwrap();
            let data = repo.parent().unwrap().join("app data");
            fixture_git(&repo, &["init", "-q", "-b", "main", "--template="]);
            if commit {
                Self::commit(&repo);
            }
            Self { dir, repo, data }
        }

        pub fn commit(repo: &Path) {
            fs::write(repo.join("readme.txt"), "original\n").unwrap();
            fixture_git(repo, &["add", "--", "readme.txt"]);
            fixture_git(repo, &["commit", "-qm", "fixture", "--no-gpg-sign"]);
        }

        pub fn workspace(&self) -> Workspace {
            Workspace::new(self.data.clone())
        }

        pub fn register(&self) -> Room {
            let workspace = self.workspace();
            workspace.register(&self.repo).unwrap();
            workspace.snapshot().unwrap().rooms.remove(0)
        }
    }

    fn fixture_git(cwd: &Path, args: &[&str]) {
        let result = Command::new(GIT)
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

    #[test]
    fn registers_valid_git_projects_and_restores_existing_linked_worktrees() {
        let f = Fixture::new(true);
        let sibling = f.repo.with_file_name("existing linked");
        fixture_git(
            &f.repo,
            &[
                "worktree",
                "add",
                "--detach",
                "--relative-paths",
                "--",
                sibling.to_str().unwrap(),
                "HEAD",
            ],
        );
        let workspace = f.workspace();
        assert!(workspace.register(f.repo.parent().unwrap()).is_err());
        assert_eq!(workspace.snapshot().unwrap().project_count, 0);
        workspace.register(&sibling).unwrap();
        workspace.register(&f.repo).unwrap();
        let restored = f.workspace().snapshot().unwrap();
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
        assert_eq!(linked.branch, "분리된 HEAD");
        assert!(matches!(linked.state, crate::terminal::Status::Idle));
        assert_eq!(f.workspace().resolve(&linked.id).unwrap().path, sibling);
        assert!(workspace.resolve(sibling.to_str().unwrap()).is_err());
        assert!(workspace.resolve(&"a".repeat(64)).is_err());
    }

    #[test]
    fn registers_a_primary_checkout_with_separate_git_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("checkout");
        let admin = dir.path().join("separate metadata");
        fs::create_dir(&root).unwrap();
        let root = root.canonicalize().unwrap();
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
        let workspace = Workspace::new(dir.path().join("app"));
        workspace.register(&root).unwrap();
        let base = workspace.snapshot().unwrap().rooms.remove(0);
        assert_eq!(base.path, root);
        let second = workspace.create(&base.id, "feature").unwrap();
        workspace.register(&second.path).unwrap();
        let snapshot = workspace.snapshot().unwrap();
        assert_eq!(snapshot.project_count, 1);
        assert_eq!(snapshot.rooms.len(), 2);
        assert!(snapshot.warnings.is_empty());
        assert!(workspace.resolve(&base.id).is_ok());
    }

    #[test]
    fn worktree_creation_checks_base_failure_retry_and_simultaneous_requests() {
        let f = Fixture::new(false);
        let main = f.register();
        let workspace = f.workspace();
        assert!(workspace.create(&main.id, "--force").is_err());
        assert!(workspace.create(&main.id, "feature").is_err());
        assert_eq!(workspace.snapshot().unwrap().rooms.len(), 1);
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
        assert_eq!(created.branch, "feature");
        assert_eq!(
            fs::read_to_string(created.path.join("readme.txt")).unwrap(),
            "original\n"
        );
        assert_eq!(workspace.snapshot().unwrap().rooms.len(), 2);
        let another = workspace.create(&created.id, "second").unwrap();
        assert!(workspace.resolve(&another.id).is_ok());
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
            .save(root, "readme.txt", &saved.version, "draft")
            .unwrap_err();
        assert_eq!(serde_json::to_value(error).unwrap()["code"], "worktree");
        assert_eq!(
            fs::read_to_string(tree.path.join("readme.txt")).unwrap(),
            "replacement\n"
        );
        assert_eq!(
            fs::read_to_string(moved.join("readme.txt")).unwrap(),
            "original
"
        );

        let refreshed = workspace.snapshot().unwrap();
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
        let snapshot = workspace.snapshot().unwrap();
        assert_eq!(snapshot.project_count, 1);
        assert_eq!(snapshot.warnings.len(), 1);
        assert!(snapshot.rooms.is_empty());
        assert!(workspace.resolve(&main.id).is_err());
        workspace.register(&f.repo).unwrap();
        assert_ne!(workspace.snapshot().unwrap().rooms[0].id, main.id);
    }
}
