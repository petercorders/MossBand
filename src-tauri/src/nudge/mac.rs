use super::{clicked, completed, current, wake, Authorization};
use block2::{DynBlock, RcBlock};
use objc2::{
    define_class, msg_send,
    rc::{autoreleasepool, Retained},
    runtime::ProtocolObject,
    ClassType, MainThreadMarker,
};
use objc2_app_kit::{
    NSApplication, NSApplicationDidBecomeActiveNotification,
    NSApplicationDidResignActiveNotification, NSWorkspace, NSWorkspaceDidWakeNotification,
};
use objc2_foundation::{
    NSActivityOptions, NSArray, NSBundle, NSError, NSNotification, NSNotificationCenter, NSObject,
    NSObjectProtocol, NSProcessInfo, NSString,
};
use objc2_user_notifications::{
    UNAuthorizationOptions, UNAuthorizationStatus, UNMutableNotificationContent,
    UNNotificationDefaultActionIdentifier, UNNotificationRequest, UNNotificationResponse,
    UNNotificationSetting, UNNotificationSettings, UNUserNotificationCenter,
    UNUserNotificationCenterDelegate,
};
use std::{
    ptr::NonNull,
    sync::{mpsc, OnceLock},
    time::{Duration, SystemTime},
};
use tauri::{AppHandle, Manager};

static APP: OnceLock<AppHandle> = OnceLock::new();
static PREFIX: OnceLock<String> = OnceLock::new();
static BUNDLED: OnceLock<bool> = OnceLock::new();

define_class!(
    // SAFETY: NSObject has no subclassing requirements, and this delegate holds no instance data.
    #[unsafe(super = NSObject)]
    struct Delegate;

    // SAFETY: The protocol has no additional requirements and the signatures match the SDK.
    unsafe impl NSObjectProtocol for Delegate {}
    unsafe impl UNUserNotificationCenterDelegate for Delegate {
        #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
        fn receive(
            &self,
            _: &UNUserNotificationCenter,
            response: &UNNotificationResponse,
            done: &DynBlock<dyn Fn()>,
        ) {
            // SAFETY: UserNotifications exports a non-null constant for the default click action.
            if &*response.actionIdentifier() == unsafe { UNNotificationDefaultActionIdentifier } {
                if let Some(app) = APP.get() {
                    let id = response.notification().request().identifier().to_string();
                    let number = PREFIX
                        .get()
                        .and_then(|prefix| id.strip_prefix(prefix))
                        .and_then(|id| id.parse().ok());
                    clicked(app, number);
                }
            }
            done.call(());
        }
    }
);

pub(super) fn install(app: &AppHandle) {
    let _ = APP.set(app.clone());
    let nanos = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let _ = PREFIX.set(format!("mossband-{}-{nanos}-", std::process::id()));

    // The notification center requires a real application bundle. Running a Cargo binary still
    // supports the independent AppKit Dock label.
    let bundle = NSBundle::mainBundle();
    let bundled =
        bundle.bundleIdentifier().is_some() && bundle.bundlePath().to_string().ends_with(".app");
    let _ = BUNDLED.set(bundled);
    if let Some(center) = center() {
        let delegate: Retained<Delegate> = unsafe { msg_send![Delegate::class(), new] };
        center.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        // UserNotifications keeps a weak reference. The delegate lives for the app's lifetime.
        std::mem::forget(delegate);
        clear(&center);
    }

    let signal = RcBlock::new(|_: NonNull<NSNotification>| wake());
    // SAFETY: The centers retain this block until removed or the process ends. It only sends a
    // Rust wake signal, including when the workspace notification arrives on a different queue.
    unsafe {
        let app_events = NSNotificationCenter::defaultCenter();
        for name in [
            NSApplicationDidBecomeActiveNotification,
            NSApplicationDidResignActiveNotification,
        ] {
            let _ = app_events.addObserverForName_object_queue_usingBlock(
                Some(name),
                None,
                None,
                &signal,
            );
        }
        let _ = NSWorkspace::sharedWorkspace()
            .notificationCenter()
            .addObserverForName_object_queue_usingBlock(
                Some(NSWorkspaceDidWakeNotification),
                None,
                None,
                &signal,
            );
    }
}

fn center() -> Option<Retained<UNUserNotificationCenter>> {
    BUNDLED
        .get()
        .copied()
        .unwrap_or(false)
        .then(UNUserNotificationCenter::currentNotificationCenter)
}

fn clear(center: &UNUserNotificationCenter) {
    center.removeAllPendingNotificationRequests();
    center.removeAllDeliveredNotifications();
}

pub(super) fn stop() {
    badge(0);
    if let Some(center) = center() {
        clear(&center);
    }
}

pub(super) fn on_main<T: Send + 'static>(
    app: &AppHandle,
    action: impl FnOnce(&AppHandle) -> T + Send + 'static,
) -> Option<T> {
    let (answer, result) = mpsc::channel();
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let _ = answer.send(action(&handle));
    })
    .ok()?;
    result.recv().ok()
}

pub(super) fn foreground(app: &AppHandle) -> bool {
    let native = NSApplication::sharedApplication(MainThreadMarker::new().expect("AppKit thread"));
    native.isActive()
        && app.get_webview_window("office").is_some_and(|window| {
            window.is_visible().unwrap_or(true) && !window.is_minimized().unwrap_or(false)
        })
}

pub(super) fn badge(count: usize) {
    let native = NSApplication::sharedApplication(MainThreadMarker::new().expect("AppKit thread"));
    let label = (count > 0).then(|| NSString::from_str(&count.to_string()));
    native.dockTile().setBadgeLabel(label.as_deref());
}

fn status(settings: &UNNotificationSettings) -> Authorization {
    match settings.authorizationStatus() {
        UNAuthorizationStatus::NotDetermined => Authorization::Undecided,
        UNAuthorizationStatus::Authorized
            if settings.alertSetting() == UNNotificationSetting::Enabled
                || settings.notificationCenterSetting() == UNNotificationSetting::Enabled =>
        {
            Authorization::Allowed
        }
        UNAuthorizationStatus::Authorized | UNAuthorizationStatus::Denied => Authorization::Denied,
        _ => Authorization::Unavailable,
    }
}

pub(super) fn receive_authorization(
    answer: mpsc::Receiver<Authorization>,
    timeout: Duration,
) -> Authorization {
    answer
        .recv_timeout(timeout)
        .unwrap_or(Authorization::Unreadable)
}

pub(super) fn request_status(granted: bool, error: Option<&NSError>) -> Authorization {
    match error {
        // UserNotifications reports UNErrorCodeNotificationsNotAllowed for an unsigned app.
        Some(error)
            if error.code() == 1
                && *error.domain() == *objc2_foundation::ns_string!("UNErrorDomain") =>
        {
            Authorization::Unavailable
        }
        Some(_) => Authorization::Unreadable,
        None if granted => Authorization::Allowed,
        None => Authorization::Denied,
    }
}

pub(super) fn authorization(requested: bool) -> Authorization {
    autoreleasepool(|_| {
        let Some(center) = center() else {
            return Authorization::Unavailable;
        };
        let (reply, heard) = mpsc::channel();
        center.getNotificationSettingsWithCompletionHandler(&RcBlock::new(
            move |value: NonNull<UNNotificationSettings>| {
                // SAFETY: The notification settings object is valid for the lifetime of the block call.
                let _ = reply.send(status(unsafe { value.as_ref() }));
            },
        ));
        let read = receive_authorization(heard, Duration::from_secs(2));
        if !requested || read != Authorization::Undecided {
            return read;
        }
        let (reply, heard) = mpsc::channel();
        center.requestAuthorizationWithOptions_completionHandler(
            UNAuthorizationOptions::Alert,
            &RcBlock::new(move |granted: objc2::runtime::Bool, error: *mut NSError| {
                // SAFETY: When present, the NSError is valid until the block returns.
                let _ = reply.send(request_status(granted.as_bool(), unsafe { error.as_ref() }));
            }),
        );
        receive_authorization(heard, Duration::from_secs(120))
    })
}

fn identifier(number: u64) -> Retained<NSString> {
    let prefix = PREFIX.get().expect("notification prefix");
    NSString::from_str(&format!("{prefix}{number}"))
}

pub(super) fn remove(number: u64) {
    autoreleasepool(|_| {
        if let Some(center) = center() {
            let ids = NSArray::from_retained_slice(&[identifier(number)]);
            center.removePendingNotificationRequestsWithIdentifiers(&ids);
            center.removeDeliveredNotificationsWithIdentifiers(&ids);
        }
    });
}

pub(super) fn send(app: &AppHandle, number: u64, body: &str, revision: u64) -> bool {
    if let Some(center) = center() {
        let content = UNMutableNotificationContent::new();
        content.setBody(&NSString::from_str(body));
        // The default interruption level is active. With no sound or badge in the payload,
        // the alert respects Focus and leaves the independent Dock label alone.
        let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
            &identifier(number),
            &content,
            None,
        );
        let app = app.clone();
        let done = RcBlock::new(move |error: *mut NSError| {
            let delivered = error.is_null();
            let app = app.clone();
            tauri::async_runtime::spawn_blocking(move || completed(&app, number, delivered));
        });
        if !current(revision) {
            return false;
        }
        center.addNotificationRequest_withCompletionHandler(&request, Some(&done));
        return true;
    }
    false
}

pub(super) struct Activity(Retained<ProtocolObject<dyn NSObjectProtocol>>);

impl Activity {
    pub(super) fn begin() -> Self {
        autoreleasepool(|_| {
            Self(
                NSProcessInfo::processInfo().beginActivityWithOptions_reason(
                    NSActivityOptions::UserInitiatedAllowingIdleSystemSleep,
                    &NSString::from_str("Waiting for a resident reply"),
                ),
            )
        })
    }
}

impl Drop for Activity {
    fn drop(&mut self) {
        // SAFETY: beginActivity created this exact token. The observer ends it once.
        autoreleasepool(|_| unsafe { NSProcessInfo::processInfo().endActivity(&self.0) });
    }
}
