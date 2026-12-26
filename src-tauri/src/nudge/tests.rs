use super::*;
use crate::{attention::Attention, record_file::published};

const BEGIN: u64 = 10_000;
const APPROVAL: &str = "\x1b]7501;state=blocked:app=codex:kind=permission\x07";
const QUESTION: &str = "\x1b]7501;state=blocked:app=codex:kind=question\x07";

fn wait(room: &str, number: u64, seconds: u64) -> Wait {
    Wait {
        room: room.to_owned(),
        number,
        seconds,
    }
}

fn enabled() -> Settings {
    Settings {
        alerts: true,
        ..Settings::default()
    }
}

#[test]
fn notification_preferences_use_local_defaults_and_survive_a_restart() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("notifications.json");
    let default = saved(&path).unwrap();
    assert!(default.badge && !default.alerts && default.quiet_until == 0);
    save(
        &path,
        Settings {
            badge: false,
            alerts: true,
            quiet_until: BEGIN,
        },
    )
    .unwrap();
    let restored = saved(&path).unwrap();
    assert!(!restored.badge && restored.alerts && restored.quiet_until == BEGIN);
}

#[test]
fn unavailable_notifications_are_saved_off_and_can_be_enabled_in_a_later_build() {
    use objc2_foundation::{ns_string, NSError};
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("notifications.json");
    let mut state = State::new(Some(path.clone()), Settings::default());
    state
        .store(Settings {
            alerts: true,
            badge: false,
            quiet_until: BEGIN,
        })
        .unwrap();
    // SAFETY: The fixture supplies a static domain string and no additional object.
    let refused =
        unsafe { NSError::errorWithDomain_code_userInfo(ns_string!("UNErrorDomain"), 1, None) };
    let status = mac::request_status(false, Some(&refused));
    assert_eq!(
        state.apply_authorization(status).unwrap(),
        Authorization::Unavailable
    );
    assert!(!state.settings.alerts);
    let restored = saved(&path).unwrap();
    assert!(!restored.alerts && !restored.badge && restored.quiet_until == BEGIN);
    assert_eq!(
        state.apply_authorization(Authorization::Undecided).unwrap(),
        Authorization::Unavailable
    );

    let mut later = State::new(Some(path.clone()), restored);
    assert_eq!(
        later.apply_authorization(Authorization::Undecided).unwrap(),
        Authorization::Undecided
    );
    later
        .store(Settings {
            alerts: true,
            ..restored
        })
        .unwrap();
    assert_eq!(
        later
            .apply_authorization(mac::request_status(true, None))
            .unwrap(),
        Authorization::Allowed
    );
    assert!(saved(&path).unwrap().alerts);
}

#[test]
fn a_notification_settings_timeout_preserves_the_saved_choice() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("notifications.json");
    let mut state = State::new(Some(path.clone()), Settings::default());
    state.store(enabled()).unwrap();
    let (_pending, answer) = std::sync::mpsc::channel();
    let timed_out = mac::receive_authorization(answer, Duration::ZERO);
    assert_eq!(
        state.apply_authorization(timed_out).unwrap(),
        Authorization::Unreadable
    );
    assert!(state.settings.alerts && saved(&path).unwrap().alerts);
}

#[test]
fn going_to_the_public_version_and_back_keeps_the_notification_settings() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("notifications.json");
    let old = published::Settings {
        badge: false,
        alerts: true,
        quiet_until: BEGIN,
    };
    published::store(&path, &old).unwrap();
    let unmarked = std::fs::read(&path).unwrap();
    let mut state = State::new(Some(path.clone()), saved(&path).unwrap());
    state.store(state.settings).unwrap();
    assert_eq!(
        published::backups(folder.path(), "notifications"),
        [("notifications-backup-1.json".to_owned(), unmarked)]
    );
    let marked: serde_json::Value = published::read(&path).unwrap();
    assert_eq!(marked["format"], 1);
    assert_eq!(published::read::<published::Settings>(&path).unwrap(), old);
}

#[test]
fn newer_notification_settings_are_used_but_never_replaced() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("notifications.json");
    for (newer, readable) in [
        (r#"{"format": 2, "badge": false, "alerts": true}"#, true),
        (r#"{"format": 2, "badge": {"color": "red"}}"#, false),
    ] {
        std::fs::write(&path, newer).unwrap();
        let settings = saved(&path);
        assert_eq!(settings.is_ok(), readable);
        let settings = settings.unwrap_or_default();
        assert_eq!(settings.alerts, readable);
        let mut state = State::new(Some(path.clone()), settings);
        let refused = state
            .store(Settings {
                alerts: !readable,
                ..settings
            })
            .unwrap_err();
        assert_eq!(
            serde_json::to_value(refused.code).unwrap(),
            "notificationsNewer"
        );
        assert_eq!(state.settings.alerts, readable);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), newer);
        assert_eq!(published::names(folder.path(), "").len(), 1);
    }
}

#[test]
fn damaged_notification_settings_are_kept_before_new_ones_are_written() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("notifications.json");
    std::fs::write(&path, "{\"badge\": fal").unwrap();
    assert!(saved(&path).is_err());
    let mut state = State::new(Some(path.clone()), Settings::default());
    state.store(enabled()).unwrap();
    assert!(saved(&path).unwrap().alerts);
    let kept = published::names(folder.path(), "notifications-damaged-");
    assert_eq!(kept.len(), 1);
    let kept = folder.path().join(&kept[0]).join("notifications.json");
    assert_eq!(std::fs::read_to_string(kept).unwrap(), "{\"badge\": fal");
}

fn step(policy: &mut Policy, now: u64, waits: &[Wait], front: bool, settings: Settings) -> Effects {
    let effect = policy.step(now, waits, front, settings, true);
    if let Some(&number) = effect.alert.first() {
        assert!(policy.complete(number, Some(waits)));
    }
    effect
}

#[test]
fn a_failed_submission_uses_no_quota_and_a_late_acceptance_is_withdrawn() {
    let mut policy = Policy::default();
    let current = [wait("one", 1, 31)];
    for sec in 0..4 {
        assert_eq!(
            policy
                .step(BEGIN + sec, &current, false, enabled(), true)
                .alert,
            vec![1]
        );
        assert!(!policy.complete(1, None));
    }
    let made = policy.step(BEGIN + 4, &current, false, enabled(), true);
    assert_eq!(made.alert, vec![1]);
    assert!(policy
        .step(BEGIN + 5, &current, false, enabled(), true)
        .alert
        .is_empty());
    assert!(!policy.complete(1, Some(&[])));
    assert!(step(&mut policy, BEGIN + 7, &current, false, enabled())
        .alert
        .is_empty());
}

#[test]
fn badge_and_alerts_have_separate_defaults_and_require_background() {
    let mut policy = Policy::default();
    let waits = [wait("one", 1, 31), wait("two", 2, 30)];
    let default = step(&mut policy, BEGIN, &waits, false, Settings::default());
    assert_eq!(default.badge, 2);
    assert!(default.alert.is_empty());
    let front = step(&mut policy, BEGIN, &waits, true, enabled());
    assert_eq!(front.badge, 0);
    assert!(front.alert.is_empty());
    assert!(policy
        .step(BEGIN, &waits, false, enabled(), false)
        .alert
        .is_empty());
    let off = Settings {
        badge: false,
        ..enabled()
    };
    let back = step(&mut policy, BEGIN, &waits, false, off);
    assert_eq!(back.badge, 0);
    assert_eq!(back.alert, vec![1]);
    assert_eq!(
        step(&mut policy, BEGIN + 1, &[], false, off).remove,
        vec![1]
    );
}

#[test]
fn a_batch_chooses_the_oldest_and_one_hour_allows_four() {
    let mut policy = Policy::default();
    assert_eq!(
        step(
            &mut policy,
            BEGIN,
            &[wait("two", 2, 31), wait("one", 1, 35)],
            false,
            enabled()
        )
        .alert,
        vec![1, 2]
    );
    assert!(step(
        &mut policy,
        BEGIN + 59,
        &[wait("three", 3, 31)],
        false,
        enabled()
    )
    .alert
    .is_empty());
    assert!(step(
        &mut policy,
        BEGIN + 600,
        &[wait("three", 3, 572)],
        false,
        enabled()
    )
    .alert
    .is_empty());
    for (offset, number) in [(60, 4), (120, 5), (180, 6)] {
        assert_eq!(
            step(
                &mut policy,
                BEGIN + 600 + offset,
                &[wait("next", number, 31)],
                false,
                enabled()
            )
            .alert,
            vec![number]
        );
    }
    assert!(step(
        &mut policy,
        BEGIN + 900,
        &[wait("next", 7, 31)],
        false,
        enabled()
    )
    .alert
    .is_empty());
    assert!(step(
        &mut policy,
        BEGIN + 3599,
        &[wait("next", 8, 31)],
        false,
        enabled()
    )
    .alert
    .is_empty());
    assert_eq!(
        step(
            &mut policy,
            BEGIN + 3600,
            &[wait("next", 9, 31)],
            false,
            enabled()
        )
        .alert,
        vec![9]
    );
}

#[test]
fn muting_hides_outside_signals_and_leaves_old_waits_on_the_badge_afterward() {
    let mut policy = Policy::default();
    let first = wait("a", 1, 31);
    assert_eq!(
        step(
            &mut policy,
            BEGIN,
            std::slice::from_ref(&first),
            false,
            enabled()
        )
        .alert,
        vec![1]
    );
    let until = BEGIN + 3600;
    let mute = Settings {
        quiet_until: until,
        ..enabled()
    };
    let result = step(&mut policy, BEGIN + 1, &[first], false, mute);
    assert_eq!(result.badge, 0);
    assert_eq!(result.remove, vec![1]);
    // This wait was never observed while muted, as when waking from sleep.
    let old = wait("b", 2, 300);
    let result = step(
        &mut policy,
        until + 60,
        std::slice::from_ref(&old),
        false,
        mute,
    );
    assert_eq!(result.badge, 1);
    assert!(result.alert.is_empty());
    let newer = wait("c", 3, 31);
    let result = step(&mut policy, until + 70, &[old, newer], false, mute);
    assert_eq!(result.badge, 2);
    assert_eq!(result.alert, vec![3]);
}

#[test]
fn lowered_waits_return_once_and_an_older_button_cannot_lower_a_new_wait() {
    let mut policy = Policy::default();
    let first = wait("resident", 1, 8);
    step(
        &mut policy,
        BEGIN,
        std::slice::from_ref(&first),
        false,
        enabled(),
    );
    policy.lower(BEGIN, &first);
    assert_eq!(
        step(
            &mut policy,
            BEGIN + 599,
            &[wait("resident", 1, 607)],
            false,
            enabled()
        )
        .badge,
        0
    );
    assert_eq!(
        step(
            &mut policy,
            BEGIN + 600,
            &[wait("resident", 1, 608)],
            false,
            enabled()
        )
        .alert,
        vec![1]
    );
    policy.lower(BEGIN + 601, &first);
    assert_eq!(
        step(
            &mut policy,
            BEGIN + 1300,
            &[wait("resident", 1, 1308)],
            false,
            enabled()
        )
        .badge,
        0
    );
    let new = wait("resident", 2, 1);
    assert_eq!(
        step(
            &mut policy,
            BEGIN + 1301,
            std::slice::from_ref(&new),
            false,
            enabled()
        )
        .badge,
        1
    );
    policy.lower(BEGIN + 1301, &first);
    assert_eq!(
        step(&mut policy, BEGIN + 1302, &[new], false, enabled()).badge,
        1
    );
}

#[test]
fn a_notification_target_must_still_be_the_same_wait() {
    let waits = [wait("room", 8, 34)];
    assert_eq!(target(&waits, 8), Some(&waits[0]));
    assert_eq!(target(&waits, 7), None);
    assert_eq!(target(&[], 8), None);
}

#[test]
fn an_acknowledged_wait_stays_consumed_after_sleep_without_intermediate_polls() {
    let mut policy = Policy::default();
    let waits = [wait("resident", 1, 31)];
    assert_eq!(
        step(&mut policy, BEGIN, &waits, false, enabled()).alert,
        vec![1]
    );
    let same = [wait("resident", 1, 90_031)];
    let resumed = step(&mut policy, BEGIN + 90_000, &same, false, enabled());
    assert_eq!(resumed.badge, 1);
    assert!(resumed.alert.is_empty());
}

#[test]
fn mixed_reconnects_hide_resume_sleep_failed_reads_and_lowering_do_not_duplicate() {
    let mut policy = Policy::default();
    let mut sent = std::collections::HashSet::new();
    for trial in 0..100 {
        let a = 2 * trial + 1;
        let b = a + 1;
        let now = BEGIN + trial * 10_000;
        let first = wait("resident", a, 0);
        let second = wait("resident", b, 0);
        step(
            &mut policy,
            now,
            std::slice::from_ref(&first),
            trial % 2 == 0,
            enabled(),
        );
        policy.lower(now, &first);
        let waiting = wait("resident", b, 61);
        step(&mut policy, now + 1, &[second], false, enabled());
        policy.lower(now + 1, &first);
        let result = step(
            &mut policy,
            now + 62,
            std::slice::from_ref(&waiting),
            false,
            enabled(),
        );
        assert_eq!(result.alert, vec![b], "trial {trial}");
        assert!(sent.insert(b));
        assert!(step(
            &mut policy,
            now + 63,
            std::slice::from_ref(&waiting),
            true,
            enabled()
        )
        .alert
        .is_empty());
        // The reader temporarily returns no confirmed waits.
        assert_eq!(step(&mut policy, now + 64, &[], false, enabled()).badge, 0);
        let recovered = step(
            &mut policy,
            now + 65,
            std::slice::from_ref(&waiting),
            false,
            enabled(),
        );
        assert_eq!(recovered.badge, 1);
        assert!(recovered.alert.is_empty());
        // The window or connection restarts and the wall clock jumps as it would after sleep.
        policy.lower(now + 66, &waiting);
        let awake = step(
            &mut policy,
            now + 6900,
            &[wait("resident", b, 6899)],
            false,
            enabled(),
        );
        assert_eq!(awake.badge, 1);
        assert!(awake.alert.is_empty());
        assert!(step(&mut policy, now + 6901, &[], false, enabled())
            .alert
            .is_empty());
    }
    assert_eq!(sent.len(), 100);
}

#[test]
fn false_positive_and_latency_samples_use_the_pty_parser_and_an_injected_clock() {
    let unrelated = [
        "answer yes? made-up text",
        "\x1b]7501;state=done:app=codex\x07",
        "\x1b]7501;state=clear:app=codex\x07",
        "\x1b]7501;state=error:app=codex\x07",
        "\x1b]7501;state=blocked:app=codex:kind=auth\x07",
        "\x1b]7501;state=blocked:app=codex:kind=permission:id=review\x07",
    ];
    let mut policy = Policy::default();
    let from = |attention: &Attention, seconds: u64| {
        attention
            .waiting()
            .map(|value| wait("resident", value.number(), seconds))
            .into_iter()
            .collect::<Vec<_>>()
    };
    for index in 0..500 {
        let mut attention = Attention::new();
        attention.read(unrelated[index % unrelated.len()].as_bytes());
        let effect = step(&mut policy, BEGIN, &from(&attention, 31), false, enabled());
        assert_eq!(effect.badge, 0, "false positive at sample {index}");
        assert!(effect.alert.is_empty());
    }
    let mut lags = Vec::new();
    for index in 0..300 {
        // Each latency sample is independent of merge and rate limits, tested separately.
        let start = BEGIN + index * 3600;
        let mut attention = Attention::new();
        attention.read(if index % 2 == 0 { APPROVAL } else { QUESTION }.as_bytes());
        let seen = from(&attention, 0);
        assert_eq!(step(&mut policy, start, &seen, false, enabled()).badge, 1);
        assert!(step(
            &mut policy,
            start + 30,
            &from(&attention, 30),
            false,
            enabled()
        )
        .alert
        .is_empty());
        let scheduled = 31 + index % 2;
        let effect = step(
            &mut policy,
            start + scheduled,
            &from(&attention, scheduled),
            false,
            enabled(),
        );
        assert_eq!(effect.alert, vec![seen[0].number]);
        lags.push(scheduled - 30);
        let ended = match index % 3 {
            0 => "\x1b]7501;state=working:app=codex\x07",
            1 => "\x1b]7501;state=idle:app=codex\x07",
            _ => "\x1bc",
        };
        attention.read(ended.as_bytes());
        let effect = step(
            &mut policy,
            start + 33,
            &from(&attention, 33),
            false,
            enabled(),
        );
        assert_eq!(effect.badge, 0);
        assert_eq!(effect.remove, vec![seen[0].number]);
    }
    lags.sort_unstable();
    let p95 = lags[(lags.len() * 95 / 100) - 1];
    println!("500 non-waits, 300 confirmed and cleared; simulated scheduling p95 {p95}s");
    assert!(p95 <= 5);
}
