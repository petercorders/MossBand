//! Dock and notification policy runs even when the webview is asleep.

mod mac;
mod policy;
#[cfg(test)]
mod tests;

use crate::{blocking, record_file, workspace, Code, Fault, Office};
#[cfg(test)]
use policy::Effects;
use policy::{target, Policy, Settings, Wait};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    fs, io,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc::{sync_channel, Receiver, SyncSender},
        Mutex, OnceLock,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager};

struct Words {
    one: String,
    many: String,
}

static UPDATE: OnceLock<SyncSender<()>> = OnceLock::new();
static REVISION: AtomicU64 = AtomicU64::new(0);

fn current(revision: u64) -> bool {
    revision == REVISION.load(Ordering::Acquire)
}

/// A PTY changing its wait number or closing wakes the observer, independent of the window.
pub fn changed() {
    REVISION.fetch_add(1, Ordering::Release);
    wake();
}

pub fn wake() {
    if let Some(update) = UPDATE.get() {
        let _ = update.try_send(());
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Authorization {
    Allowed,
    Undecided,
    Denied,
    Unavailable,
    Unreadable,
}

struct State {
    path: Option<PathBuf>,
    settings: Settings,
    policy: Policy,
    words: Option<Words>,
    badge: usize,
    /// A click may arrive while the page is still loading. The inner None opens just the forest.
    open: Option<Option<u64>>,
    /// The OS can refuse an unsigned app without recording a permission decision.
    refused: bool,
    retry_alert_after: Instant,
}

impl State {
    fn new(path: Option<PathBuf>, settings: Settings) -> Self {
        Self {
            path,
            settings,
            policy: Policy::default(),
            words: None,
            badge: 0,
            open: None,
            refused: false,
            retry_alert_after: Instant::now(),
        }
    }

    fn store(&mut self, settings: Settings) -> Result<(), Fault> {
        let path = self.path.as_deref().ok_or(Code::Storage)?;
        save(path, settings).map_err(|error| {
            if record_file::is_newer(&error) {
                Code::NotificationsNewer.into()
            } else {
                Fault::said(Code::Storage, error)
            }
        })?;
        self.settings = settings;
        Ok(())
    }

    fn apply_authorization(&mut self, reported: Authorization) -> Result<Authorization, Fault> {
        self.refused = match reported {
            Authorization::Unavailable => true,
            Authorization::Allowed | Authorization::Denied => false,
            Authorization::Unreadable => return Ok(reported),
            Authorization::Undecided => self.refused,
        };
        let status = if self.refused {
            Authorization::Unavailable
        } else {
            reported
        };
        if status == Authorization::Unavailable && self.settings.alerts {
            self.store(Settings {
                alerts: false,
                ..self.settings
            })?;
        }
        Ok(status)
    }
}

struct Snapshot {
    revision: u64,
    waits: Vec<Wait>,
    retry: bool,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn tomorrow() -> u64 {
    // SAFETY: localtime_r initializes the supplied storage. mktime interprets its fields in the
    // Mac's time zone, including the length of a day when daylight saving changes.
    unsafe {
        let time = libc::time(std::ptr::null_mut());
        let mut local = std::mem::zeroed::<libc::tm>();
        if libc::localtime_r(&time, &mut local).is_null() {
            return now() + 3600;
        }
        local.tm_mday += 1;
        local.tm_hour = 0;
        local.tm_min = 0;
        local.tm_sec = 0;
        local.tm_isdst = -1;
        u64::try_from(libc::mktime(&mut local)).unwrap_or_else(|_| now() + 3600)
    }
}

fn saved(path: &Path) -> io::Result<Settings> {
    Ok(record_file::read(path)?.content)
}

fn save(path: &Path, settings: Settings) -> io::Result<()> {
    fs::create_dir_all(path.parent().ok_or(io::ErrorKind::NotFound)?)?;
    record_file::store(path, &settings)
}

pub fn start(app: &AppHandle) {
    let path = app
        .path()
        .app_data_dir()
        .ok()
        .map(|data| data.join("notifications.json"));
    let settings = path
        .as_deref()
        .and_then(|path| saved(path).ok())
        .unwrap_or_default();
    app.manage(Mutex::new(State::new(path, settings)));
    mac::install(app);
    let (update, changes) = sync_channel(1);
    if UPDATE.set(update).is_ok() {
        let app = app.clone();
        let _ = std::thread::Builder::new()
            .name("resident notifications".into())
            .spawn(move || watch(app, changes));
    }
}

pub fn stop(app: &AppHandle) {
    if let Ok(mut state) = app.state::<Mutex<State>>().lock() {
        state.policy = Policy::default();
        state.settings = Settings {
            badge: false,
            alerts: false,
            ..state.settings
        };
        mac::stop();
    }
}

pub fn words(app: &AppHandle, [one, many]: [String; 2]) {
    if let Some(shared) = app.try_state::<Mutex<State>>() {
        if let Ok(mut state) = shared.lock() {
            state.words = Some(Words { one, many });
        }
    }
    wake();
}

fn confirmed(app: &AppHandle) -> Snapshot {
    let revision = REVISION.load(Ordering::Acquire);
    let mut result = Snapshot {
        revision,
        waits: Vec::new(),
        retry: false,
    };
    let office = app.state::<Office>();
    let Ok(mut terminals) = office.terminal() else {
        return result;
    };
    let activity = terminals.activity_by_session();
    result.retry = terminals
        .ending()
        .iter()
        .any(|one| serde_json::to_value(one).is_ok_and(|value| value["state"] == "unknown"));
    drop(terminals);

    // Reuse the terminal snapshot that feeds the forest, and confirm that the worktrees still exist.
    let mut waiting: Vec<_> = activity
        .into_iter()
        .filter_map(|(room, state)| {
            let state = serde_json::to_value(state).ok()?;
            Some(Wait {
                room,
                number: state["waiting"]["number"].as_u64()?,
                seconds: state["waiting"]["seconds"].as_u64()?,
            })
        })
        .collect();
    result.retry |= !waiting.is_empty();
    if !waiting.is_empty() {
        let wanted: HashSet<_> = waiting.iter().map(|wait| place(&wait.room)).collect();
        if let Ok(rooms) = workspace(app).and_then(|workspace| workspace.confirmed_rooms(&wanted)) {
            waiting.retain(|wait| rooms.contains(place(&wait.room)));
            result.waits = waiting;
        }
    }
    result
}

fn place(session: &str) -> &str {
    session.split_once('.').map_or(session, |(place, _)| place)
}

fn apply(app: &AppHandle, snapshot: Snapshot, can_alert: bool) -> Option<bool> {
    mac::on_main(app, move |app| {
        let front = mac::foreground(app);
        let shared = app.state::<Mutex<State>>();
        let mut state = shared.lock().ok()?;
        if !current(snapshot.revision) {
            return None;
        }
        let time = now();
        let settings = state.settings;
        let localized = state.words.is_some();
        let effects = state.policy.step(
            time,
            &snapshot.waits,
            front,
            settings,
            can_alert && localized,
        );
        if state.badge != effects.badge {
            mac::badge(effects.badge);
            state.badge = effects.badge;
        }
        for number in effects.remove {
            mac::remove(number);
        }
        if let (Some(&number), Some(words)) = (effects.alert.first(), &state.words) {
            let body = if effects.alert.len() == 1 {
                words.one.clone()
            } else {
                words
                    .many
                    .replace("{count}", &effects.alert.len().to_string())
            };
            if !mac::send(app, number, &body, snapshot.revision) {
                state.policy.complete(number, None);
            }
        }
        Some(
            !front
                && localized
                && Instant::now() >= state.retry_alert_after
                && state.policy.wants_alert(time, &snapshot.waits, settings),
        )
    })
    .flatten()
}

fn watch(app: AppHandle, changes: Receiver<()>) {
    let mut activity = None;
    let mut check_after = Instant::now();
    loop {
        let snapshot = confirmed(&app);
        let retry = snapshot.retry;
        if retry && activity.is_none() {
            activity = Some(mac::Activity::begin());
        } else if !retry {
            activity = None;
        }
        let pending = apply(&app, snapshot, false).unwrap_or(false);
        if pending && Instant::now() >= check_after {
            if mac::authorization(false) == Authorization::Allowed {
                apply(&app, confirmed(&app), true);
            } else {
                check_after = Instant::now() + Duration::from_secs(5);
            }
        }
        if retry {
            let _ = changes.recv_timeout(Duration::from_secs(1));
        } else if changes.recv().is_err() {
            break;
        }
    }
}

fn completed(app: &AppHandle, number: u64, delivered: bool) {
    let snapshot = delivered.then(|| confirmed(app));
    let shared = app.state::<Mutex<State>>();
    if let Ok(mut state) = shared.lock() {
        if !delivered {
            state.retry_alert_after = Instant::now() + Duration::from_secs(5);
        }
        let may_keep = state.settings.alerts && now() >= state.settings.quiet_until;
        let confirmed = snapshot
            .as_ref()
            .map(|seen| if may_keep { seen.waits.as_slice() } else { &[] });
        if !state.policy.complete(number, confirmed) {
            mac::remove(number);
        }
    }
    wake();
}

fn clicked(app: &AppHandle, number: Option<u64>) {
    if let Ok(mut state) = app.state::<Mutex<State>>().lock() {
        state.open = Some(number);
    }
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        crate::bring_forward(&handle);
        let _ = handle.emit_to("office", "nudge-open", ());
    });
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    badge: bool,
    alerts: bool,
    quiet_until: u64,
    authorization: Authorization,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Setting {
    Badge { on: bool },
    Alerts { on: bool },
    Hour,
    Today,
    Resume,
}

#[tauri::command]
pub async fn nudge_settings(app: AppHandle, action: Option<Setting>) -> Result<View, Fault> {
    blocking(move || {
        let shared = app.state::<Mutex<State>>();
        let ask = {
            let mut state = shared.lock().map_err(|_| Code::NoAnswer)?;
            let mut next = state.settings;
            let ask = matches!(action, Some(Setting::Alerts { on: true })) && !next.alerts;
            if let Some(action) = action {
                match action {
                    Setting::Badge { on } => next.badge = on,
                    Setting::Alerts { on } => next.alerts = on,
                    Setting::Hour => next.quiet_until = now() + 3600,
                    Setting::Today => next.quiet_until = tomorrow(),
                    Setting::Resume => next.quiet_until = next.quiet_until.min(now()),
                }
                state.store(next)?;
            }
            ask
        };
        wake();
        let authorization = mac::authorization(ask);
        let mut state = shared.lock().map_err(|_| Code::NoAnswer)?;
        let authorization = state.apply_authorization(authorization)?;
        if authorization == Authorization::Unavailable {
            wake();
        }
        Ok(View {
            badge: state.settings.badge,
            alerts: state.settings.alerts,
            quiet_until: state.settings.quiet_until,
            authorization,
        })
    })
    .await
}

#[tauri::command]
pub async fn nudge_lower(app: AppHandle, worktree_id: String, number: u64) -> Result<(), Fault> {
    blocking(move || {
        let state = app.state::<Mutex<State>>();
        // Record the displayed number even if a lookup is in flight. A newer wait for this tree
        // always wins before the next badge or delivery is decided.
        let wait = Wait {
            room: worktree_id,
            number,
            seconds: 0,
        };
        state
            .lock()
            .map_err(|_| Code::NoAnswer)?
            .policy
            .lower(now(), &wait);
        wake();
        Ok(())
    })
    .await
}

#[derive(Serialize)]
pub struct Open {
    target: Option<OpenTarget>,
}

#[derive(Serialize)]
pub struct OpenTarget {
    id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    session: Option<String>,
    number: u64,
}

#[tauri::command]
pub async fn nudge_take_open(app: AppHandle) -> Result<Option<Open>, Fault> {
    blocking(move || {
        let shared = app.state::<Mutex<State>>();
        let open = shared.lock().map_err(|_| Code::NoAnswer)?.open.take();
        Ok(open.map(|number| Open {
            target: number.and_then(|number| {
                let snapshot = confirmed(&app);
                target(&snapshot.waits, number).map(|wait| OpenTarget {
                    id: place(&wait.room).to_owned(),
                    session: wait.room.contains('.').then(|| wait.room.clone()),
                    number,
                })
            }),
        }))
    })
    .await
}
