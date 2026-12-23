use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::{
    collections::{BTreeSet, HashMap},
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};
use wait_timeout::ChildExt;

const SYSTEM_ORCA: &str = "/Applications/Orca.app/Contents/Resources/bin/orca";
const MAX_JSON: u64 = 16 * 1024 * 1024;
const QUERY_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Deserialize)]
struct Reply<T> {
    ok: bool,
    result: Option<T>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorktreeList {
    worktrees: Vec<Worktree>,
    truncated: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Worktree {
    worktree_id: String,
    host_id: String,
    identity: Option<Identity>,
    path: PathBuf,
    display_name: String,
    repo: Option<String>,
    is_archived: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Identity {
    key: String,
    execution_host_id: String,
}

impl Worktree {
    fn key(&self) -> &str {
        self.identity
            .as_ref()
            .map_or(&self.worktree_id, |id| &id.key)
    }

    fn is_local(&self) -> bool {
        self.host_id == "local"
            && !self.is_archived
            && self.path.is_absolute()
            && self
                .identity
                .as_ref()
                .is_none_or(|id| id.execution_host_id == "local")
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentList {
    agents: Vec<Agent>,
    truncated: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Agent {
    orca_session_id: Option<String>,
    pane_key: Option<String>,
    worktree_id: String,
    host_id: String,
    title: Option<String>,
    agent: String,
    state: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    rooms: Vec<Room>,
    partial: bool,
}

#[derive(Serialize)]
struct Room {
    id: String,
    name: String,
    project: Option<String>,
    desks: Vec<Desk>,
}

#[derive(Serialize)]
struct Desk {
    id: String,
    title: String,
    agent: String,
    state: DeskState,
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
enum DeskState {
    Working,
    Waiting,
    Blocked,
    Done,
    Unknown,
}

fn cli_path() -> Result<PathBuf, String> {
    let user_install = std::env::var_os("HOME")
        .map(|home| PathBuf::from(home).join("Applications/Orca.app/Contents/Resources/bin/orca"));
    [Some(PathBuf::from(SYSTEM_ORCA)), user_install]
        .into_iter()
        .flatten()
        .find(|path| path.is_file())
        .ok_or_else(|| {
            "설치된 Orca를 찾을 수 없습니다. 응용 프로그램에서 Orca를 실행해 주세요.".into()
        })
}

fn query<T: DeserializeOwned>(cli: &Path, args: &[&str]) -> Result<T, String> {
    let operation = args.join(" ");
    let deadline = Instant::now() + QUERY_TIMEOUT;
    let mut child = Command::new(cli)
        .args(args)
        .args(["--environment", "local", "--json"])
        .env_remove("ORCA_PAIRING_CODE")
        .current_dir("/")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|error| format!("Orca {operation} 실행 실패 · {error}"))?;
    let stdout = child.stdout.take().expect("piped Orca stdout");
    let (send, receive) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let mut bytes = Vec::new();
        let result = stdout.take(MAX_JSON + 1).read_to_end(&mut bytes);
        let _ = send.send(result.map(|_| bytes));
    });

    let status = match child.wait_timeout(deadline.saturating_duration_since(Instant::now())) {
        Ok(Some(status)) => status,
        outcome => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(match outcome {
                Err(error) => format!("Orca {operation} 실행을 확인할 수 없습니다. · {error}"),
                _ => format!("Orca {operation} 응답 시간이 초과되었습니다."),
            });
        }
    };
    if !status.success() {
        return Err(format!(
            "Orca {operation} 호출에 실패했습니다. Orca가 실행 중인지 확인해 주세요."
        ));
    }
    let bytes = receive
        .recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .ok()
        .and_then(Result::ok)
        .filter(|bytes| bytes.len() as u64 <= MAX_JSON)
        .ok_or_else(|| format!("Orca {operation} 응답을 읽을 수 없습니다."))?;
    let reply: Reply<T> = serde_json::from_slice(&bytes)
        .map_err(|_| format!("Orca {operation} 응답 형식을 읽을 수 없습니다."))?;
    reply
        .result
        .filter(|_| reply.ok)
        .ok_or_else(|| format!("Orca {operation} 응답에 결과가 없습니다."))
}

fn worktrees(cli: &Path) -> Result<WorktreeList, String> {
    query(cli, &["worktree", "ps", "--limit", "1000"])
}

fn assemble(worktrees: WorktreeList, agents: AgentList) -> Snapshot {
    let mut groups = HashMap::<String, Vec<Desk>>::new();
    let mut seen = BTreeSet::new();
    for agent in agents.agents {
        if agent.host_id != "local" {
            continue;
        }
        let Some(id) = agent
            .orca_session_id
            .map(|id| format!("session:{id}"))
            .or_else(|| agent.pane_key.map(|key| format!("pane:{key}")))
        else {
            continue;
        };
        if !seen.insert(id.clone()) {
            continue;
        }
        let state = match agent.state.as_str() {
            "working" => DeskState::Working,
            "waiting" => DeskState::Waiting,
            "blocked" => DeskState::Blocked,
            "done" => DeskState::Done,
            _ => DeskState::Unknown,
        };
        groups.entry(agent.worktree_id).or_default().push(Desk {
            id,
            title: agent
                .title
                .filter(|title| !title.trim().is_empty())
                .unwrap_or_else(|| agent.agent.clone()),
            agent: agent.agent,
            state,
        });
    }
    let mut rooms = Vec::new();
    for worktree in worktrees.worktrees.into_iter().filter(Worktree::is_local) {
        let Some(mut desks) = groups.remove(&worktree.worktree_id) else {
            continue;
        };
        desks.sort_by(|a, b| a.id.cmp(&b.id));
        rooms.push(Room {
            id: worktree.key().to_owned(),
            name: worktree.display_name,
            project: worktree.repo,
            desks,
        });
    }
    rooms.sort_by(|a, b| (&a.project, &a.name, &a.id).cmp(&(&b.project, &b.name, &b.id)));
    Snapshot {
        rooms,
        partial: agents.truncated || worktrees.truncated,
    }
}

pub fn snapshot() -> Result<Snapshot, String> {
    let cli = cli_path()?;
    let agents = query(&cli, &["agent", "list"])?;
    let worktrees = worktrees(&cli)?;
    Ok(assemble(worktrees, agents))
}

fn resolve_directory(worktrees: WorktreeList, key: &str) -> Result<PathBuf, String> {
    let worktree = worktrees
        .worktrees
        .into_iter()
        .find(|worktree| worktree.is_local() && worktree.key() == key)
        .ok_or("Orca에서 이 로컬 워크트리를 찾을 수 없습니다.")?;
    std::fs::canonicalize(worktree.path)
        .ok()
        .filter(|path| path.is_dir())
        .ok_or_else(|| "워크트리 디렉터리가 제거되었거나 접근할 수 없습니다.".into())
}

pub fn directory(key: &str) -> Result<PathBuf, String> {
    resolve_directory(worktrees(&cli_path()?)?, key)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn trees() -> WorktreeList {
        serde_json::from_value(serde_json::json!({
            "truncated": false,
            "worktrees": [
                {"worktreeId":"local-id","hostId":"local","identity":{"key":"current-instance","executionHostId":"local"},"path":"/private/tmp","displayName":"MVP","repo":"office","isArchived":false},
                {"worktreeId":"folder:local","hostId":"local","path":"/private/tmp","displayName":"Folder","isArchived":false},
                {"worktreeId":"remote-id","hostId":"remote","path":"/private/tmp","displayName":"Remote","isArchived":false},
                {"worktreeId":"archived-id","hostId":"local","path":"/private/tmp","displayName":"Archived","isArchived":true},
                {"worktreeId":"relative-id","hostId":"local","path":".","displayName":"Relative","isArchived":false}
            ]
        })).unwrap()
    }

    #[test]
    fn joins_only_current_local_worktrees_and_keeps_session_state() {
        let agents: AgentList = serde_json::from_value(serde_json::json!({
            "truncated": true,
            "agents": [
                {"orcaSessionId":"a","worktreeId":"local-id","hostId":"local","agent":"codex","state":"waiting","title":"Desk A","lastAssistantMessage":"private"},
                {"orcaSessionId":"a","worktreeId":"local-id","hostId":"local","agent":"codex","state":"waiting"},
                {"paneKey":"b","worktreeId":"folder:local","hostId":"local","agent":"claude","state":"working","title":""},
                {"orcaSessionId":"c","worktreeId":"remote-id","hostId":"remote","agent":"codex","state":"done"},
                {"orcaSessionId":"d","worktreeId":"archived-id","hostId":"local","agent":"codex","state":"done"},
                {"orcaSessionId":"e","worktreeId":"absent-id","hostId":"local","agent":"codex","state":"done"},
                {"orcaSessionId":"f","worktreeId":"relative-id","hostId":"local","agent":"codex","state":"done"},
                {"orcaSessionId":"g","worktreeId":"local-id","hostId":"remote","agent":"codex","state":"done"}
            ]
        })).unwrap();
        let value = serde_json::to_value(assemble(trees(), agents)).unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "partial": true,
                "rooms": [
                    {"id":"folder:local","name":"Folder","project":null,"desks":[{"id":"pane:b","title":"claude","agent":"claude","state":"working"}]},
                    {"id":"current-instance","name":"MVP","project":"office","desks":[{"id":"session:a","title":"Desk A","agent":"codex","state":"waiting"}]}
                ]
            })
        );
    }

    #[test]
    fn opening_requires_a_current_local_worktree_key() {
        assert_eq!(
            resolve_directory(trees(), "current-instance").unwrap(),
            Path::new("/private/tmp")
        );
        for key in [
            "local-id",
            "/private/tmp",
            "remote-id",
            "archived-id",
            "relative-id",
            "removed",
        ] {
            assert!(resolve_directory(trees(), key).is_err(), "{key}");
        }
    }
}
