//! A report can only hold versions, counts, elapsed milliseconds and named error codes.
//! The window gets the bytes to show and can ask to save that same preview by number.

use crate::{
    agent, blocking, codex,
    fault::{Code, Fault},
    setup::Tool,
};
use serde::Serialize;
use std::{
    collections::BTreeMap,
    fmt,
    future::Future,
    io::{self, Write},
    path::Path,
    process::Command,
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    WorkspaceRefresh,
    ProjectRegister,
    WorktreeCreate,
    WorktreeRemove,
    TerminalStart,
    ConversationOffer,
    EditorSave,
    EditorDraft,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Measurements {
    count: u64,
    latest_ms: u64,
    longest_ms: u64,
    errors: BTreeMap<Code, u64>,
}

impl Measurements {
    fn record(&mut self, elapsed: Duration, error: Option<Code>) {
        self.count = self.count.saturating_add(1);
        self.latest_ms = elapsed.as_millis().try_into().unwrap_or(u64::MAX);
        self.longest_ms = self.longest_ms.max(self.latest_ms);
        if let Some(code) = error {
            let count = self.errors.entry(code).or_default();
            *count = count.saturating_add(1);
        }
    }
}

#[derive(Clone, Copy)]
enum Stage {
    Alpha,
    Beta,
    Rc,
}

/// Numeric versions and known prerelease tags. No text from a program survives parsing.
struct Version {
    major: u16,
    minor: u16,
    patch: Option<u16>,
    prerelease: Option<(Stage, u16)>,
}

impl Version {
    fn parse(text: &str) -> Option<Self> {
        fn number(text: &str) -> Option<u16> {
            if text.is_empty() || text.len() > 5 || !text.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            text.parse().ok()
        }

        let (core, prerelease) = match text.split_once('-') {
            Some((core, suffix)) => {
                let (stage, sequence) = suffix.split_once('.')?;
                let stage = match stage {
                    "alpha" => Stage::Alpha,
                    "beta" => Stage::Beta,
                    "rc" => Stage::Rc,
                    _ => return None,
                };
                (core, Some((stage, number(sequence)?)))
            }
            None => (text, None),
        };
        let mut parts = core.split('.');
        let major = number(parts.next()?)?;
        let minor = number(parts.next()?)?;
        let patch = match parts.next() {
            Some(patch) => Some(number(patch)?),
            None => None,
        };
        if parts.next().is_some() || (patch.is_none() && prerelease.is_some()) {
            return None;
        }
        Some(Self {
            major,
            minor,
            patch,
            prerelease,
        })
    }
}

impl fmt::Display for Version {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(out, "{}.{}", self.major, self.minor)?;
        if let Some(patch) = self.patch {
            write!(out, ".{patch}")?;
        }
        if let Some((stage, sequence)) = self.prerelease {
            let stage = match stage {
                Stage::Alpha => "alpha",
                Stage::Beta => "beta",
                Stage::Rc => "rc",
            };
            write!(out, "-{stage}.{sequence}")?;
        }
        Ok(())
    }
}

impl Serialize for Version {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(self)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Versions {
    mossband: Option<Version>,
    macos: Option<Version>,
    codex: Option<Version>,
    claude_code: Option<Version>,
}

fn macos_version() -> Option<Version> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let output = Command::new("/usr/sbin/sysctl")
        .args(["-n", "kern.osproductversion"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    Version::parse(std::str::from_utf8(&output.stdout).ok()?.trim())
}

fn codex_version(tool: Tool) -> (Option<Version>, Option<Code>) {
    cli_version(tool, Code::CodexMissing, |line| {
        line.strip_prefix("codex-cli ")
    })
}

fn claude_version(tool: Tool) -> (Option<Version>, Option<Code>) {
    cli_version(tool, Code::ClaudeMissing, |line| {
        line.strip_suffix(" (Claude Code)")
    })
}

fn cli_version(
    tool: Tool,
    missing: Code,
    version_text: impl FnOnce(&str) -> Option<&str>,
) -> (Option<Version>, Option<Code>) {
    match tool {
        Tool::Ready(line) => {
            let version = version_text(&line).and_then(Version::parse);
            let error = version.is_none().then_some(Code::ToolFailed);
            (version, error)
        }
        Tool::Missing => (None, Some(missing)),
        Tool::Broken(fault) => (None, Some(fault.code)),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Report {
    versions: Versions,
    codex_version_error: Option<Code>,
    claude_version_error: Option<Code>,
    operations: BTreeMap<Action, Measurements>,
}

#[derive(Serialize)]
pub struct Preview {
    id: u32,
    contents: String,
}

#[derive(Default)]
struct PreviewSlot {
    id: u32,
    contents: Option<String>,
}

impl PreviewSlot {
    fn show(&mut self, report: &Report) -> Result<Preview, Fault> {
        let mut contents = serde_json::to_string_pretty(report).map_err(|_| Code::System)?;
        contents.push('\n');
        self.id = self.id.wrapping_add(1);
        self.contents = Some(contents.clone());
        Ok(Preview {
            id: self.id,
            contents,
        })
    }

    fn selected(&self, id: u32) -> Result<&str, Fault> {
        if id != self.id {
            return Err(Code::NoAnswer.into());
        }
        self.contents
            .as_deref()
            .ok_or_else(|| Code::NoAnswer.into())
    }
}

#[derive(Default)]
pub struct Diagnostics {
    measurements: Mutex<BTreeMap<Action, Measurements>>,
    preview: Mutex<PreviewSlot>,
}

impl Diagnostics {
    pub fn record(&self, action: Action, began: Instant, error: Option<Code>) {
        if let Ok(mut measurements) = self.measurements.lock() {
            measurements
                .entry(action)
                .or_default()
                .record(began.elapsed(), error);
        }
    }

    pub async fn measure<T>(
        &self,
        action: Action,
        operation: impl Future<Output = Result<T, Fault>>,
    ) -> Result<T, Fault> {
        let began = Instant::now();
        let result = operation.await;
        self.record(action, began, result.as_ref().err().map(|fault| fault.code));
        result
    }

    fn preview(
        &self,
        versions: Versions,
        codex_version_error: Option<Code>,
        claude_version_error: Option<Code>,
    ) -> Result<Preview, Fault> {
        let operations = self
            .measurements
            .lock()
            .map_err(|_| Code::NoAnswer)?
            .clone();
        self.preview
            .try_lock()
            .map_err(|_| Code::NoAnswer)?
            .show(&Report {
                versions,
                codex_version_error,
                claude_version_error,
                operations,
            })
    }
}

#[tauri::command]
pub async fn diagnostics_preview(app: AppHandle) -> Result<Preview, Fault> {
    blocking(move || {
        let (codex, error) = codex_version(codex::readiness());
        let (claude_code, claude_error) = claude_version(agent::claude_readiness());
        let versions = Versions {
            mossband: Version::parse(&app.package_info().version.to_string()),
            macos: macos_version(),
            codex,
            claude_code,
        };
        app.state::<Diagnostics>()
            .preview(versions, error, claude_error)
    })
    .await
}

#[tauri::command]
pub async fn diagnostics_save(window: WebviewWindow, id: u32) -> Result<bool, Fault> {
    blocking(move || {
        let state: State<'_, Diagnostics> = window.state();
        // One preview and one picker at a time. A cancelled picker leaves the preview available.
        let slot = state.preview.try_lock().map_err(|_| Code::NoAnswer)?;
        let contents = slot.selected(id)?;
        let path = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_file_name("mossband-diagnostics.json")
            .add_filter("JSON", &["json"])
            .blocking_save_file();
        let Some(path) = path else { return Ok(false) };
        let path = path.into_path().map_err(|_| Code::Disk)?;
        save(&path, contents).map_err(|_| Code::Disk)?;
        Ok(true)
    })
    .await
}

fn save(path: &Path, contents: &str) -> io::Result<()> {
    let parent = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    file.write_all(contents.as_bytes())?;
    file.as_file().sync_all()?;
    file.persist(path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn versions(codex: Option<Version>) -> Versions {
        Versions {
            mossband: Version::parse("0.1.0"),
            macos: Version::parse("26.2"),
            codex,
            claude_code: None,
        }
    }

    #[test]
    fn claude_version_report_keeps_only_version_or_error_code() {
        let (version, error) = claude_version(Tool::Ready("2.1.42 (Claude Code)".into()));
        assert_eq!(serde_json::to_value(version).unwrap(), "2.1.42");
        assert_eq!(error, None);
        for line in [
            "2.1.42",
            "2.1.42 (Claude Code) extra",
            "/fixture (Claude Code)",
        ] {
            let (version, error) = claude_version(Tool::Ready(line.into()));
            assert!(version.is_none());
            assert_eq!(error, Some(Code::ToolFailed));
        }
        assert_eq!(claude_version(Tool::Missing).1, Some(Code::ClaudeMissing));
    }

    #[test]
    fn only_version_parts_get_through() {
        for input in ["0.191.0", "0.1.0-alpha.12", "0.1.0-beta.1", "0.1.0-rc.1"] {
            let (version, error) = codex_version(Tool::Ready(format!("codex-cli {input}")));
            assert_eq!(version.unwrap().to_string(), input);
            assert_eq!(error, None);
        }
        for input in [
            "0.191.0 /Users/example/비밀",
            "0.191.0-sk-secret-abcdef",
            "0.191.0+private.build",
            "0.191.0.4",
            "0.191.0-alpha.1.2",
            "0.191.0-alpha.+1",
            "0.191.0-alpha.100000",
            "0.191.안개",
        ] {
            let (version, error) = codex_version(Tool::Ready(format!("codex-cli {input}")));
            assert!(version.is_none(), "{input}");
            assert_eq!(error, Some(Code::ToolFailed));
        }
    }

    #[test]
    fn an_error_with_private_values_is_saved_as_its_code() {
        let state = Diagnostics::default();
        let fault = Fault::because(
            Code::GitFailed,
            Fault::with(
                Code::GitUnreadable,
                concat!(
                    "/fixture/home/뿌리 & 🌱/branch/private ",
                    "user",
                    "@",
                    "example.invalid sk-fixture-secret",
                ),
            ),
        );
        let (codex, error) = codex_version(Tool::Broken(Fault::said(
            Code::ToolFailed,
            "terminal output secret from user@host: command --token sk-fixture-secret",
        )));
        let began = Instant::now() - Duration::from_millis(17);
        state.record(Action::WorktreeCreate, began, Some(fault.code));
        state.record(Action::WorktreeCreate, Instant::now(), None);
        let draft = Fault::said(
            Code::DraftUnavailable,
            "could not open /fixture/home/editor-drafts/뿌리 & 🌱 with sk-fixture-draft-content",
        );
        let draft_result =
            tauri::async_runtime::block_on(state.measure(Action::EditorDraft, async {
                Err::<(), Fault>(draft.clone())
            }));
        assert_eq!(draft_result.unwrap_err(), draft);
        state.record(
            Action::ConversationOffer,
            Instant::now(),
            Some(Code::ConversationNotSaved),
        );
        let preview = state.preview(versions(codex), error, None).unwrap();
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("진단 & 🌱 report.json");
        let slot = state.preview.lock().unwrap();
        save(&path, slot.selected(preview.id).unwrap()).unwrap();
        let saved = fs::read_to_string(path).unwrap();
        assert_eq!(saved, preview.contents);
        for forbidden in [
            "/fixture/home",
            "뿌리",
            "🌱",
            "branch/private",
            "example",
            "user@host",
            "private",
            "sk-fixture-secret",
            "terminal output",
            "command",
            "--token",
            "gitUnreadable",
            "editor-drafts",
            "sk-fixture-draft-content",
        ] {
            assert!(!saved.contains(forbidden), "{forbidden}");
        }
        let report: serde_json::Value = serde_json::from_str(&saved).unwrap();
        let keys = |object: &serde_json::Value| {
            let mut keys = object
                .as_object()
                .unwrap()
                .keys()
                .cloned()
                .collect::<Vec<_>>();
            keys.sort_unstable();
            keys
        };
        assert_eq!(
            keys(&report),
            [
                "claudeVersionError",
                "codexVersionError",
                "operations",
                "versions"
            ]
        );
        assert_eq!(
            report["versions"],
            serde_json::json!({"mossband": "0.1.0", "macos": "26.2", "codex": null, "claudeCode": null})
        );
        assert_eq!(report["codexVersionError"], "toolFailed");
        let worktree = &report["operations"]["worktreeCreate"];
        assert_eq!(keys(worktree), ["count", "errors", "latestMs", "longestMs"]);
        assert_eq!(worktree["count"], 2);
        let conversation = &report["operations"]["conversationOffer"];
        assert_eq!(
            keys(conversation),
            ["count", "errors", "latestMs", "longestMs"]
        );
        assert_eq!(conversation["errors"]["conversationNotSaved"], 1);
        assert!(worktree["longestMs"].as_u64().unwrap() >= 17);
        assert_eq!(worktree["errors"], serde_json::json!({"gitFailed": 1}));
        let draft = &report["operations"]["editorDraft"];
        assert_eq!(keys(draft), ["count", "errors", "latestMs", "longestMs"]);
        assert_eq!(draft["count"], 1);
        assert_eq!(draft["errors"], serde_json::json!({"draftUnavailable": 1}));
    }

    #[test]
    fn saving_uses_the_chosen_snapshot_and_rejects_an_old_picker() {
        let state = Diagnostics::default();
        let first = state.preview(versions(None), None, None).unwrap();
        state.record(
            Action::WorkspaceRefresh,
            Instant::now(),
            Some(Code::Storage),
        );
        let selected = |id| {
            state
                .preview
                .lock()
                .unwrap()
                .selected(id)
                .map(str::to_owned)
        };
        assert_eq!(selected(first.id).unwrap(), first.contents);
        let next = state.preview(versions(None), None, None).unwrap();
        assert!(selected(first.id).is_err());
        assert_ne!(next.contents, first.contents);
        assert_eq!(selected(next.id).unwrap(), next.contents);
    }

    #[test]
    fn a_failed_write_leaves_the_destination_and_no_temporary_file() {
        let folder = tempfile::tempdir().unwrap();
        let destination = folder.path().join("existing.json");
        fs::create_dir(&destination).unwrap();
        assert!(save(&destination, "report\n").is_err());
        assert!(destination.is_dir());
        assert_eq!(folder.path().read_dir().unwrap().count(), 1);
    }
}
