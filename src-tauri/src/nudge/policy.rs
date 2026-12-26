use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};

const WAIT: u64 = 30;
const MERGE: u64 = 60;
const HOUR: u64 = 3600;
const LIMIT: usize = 4;
const LOWER: u64 = 600;

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Settings {
    pub(super) badge: bool,
    pub(super) alerts: bool,
    /// Also remembers which waits began before the most recent pause ended.
    pub(super) quiet_until: u64,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            badge: true,
            alerts: false,
            quiet_until: 0,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Wait {
    pub(super) room: String,
    pub(super) number: u64,
    pub(super) seconds: u64,
}

pub(super) fn target(waits: &[Wait], number: u64) -> Option<&Wait> {
    waits.iter().find(|wait| wait.number == number)
}

#[derive(Default)]
pub(super) struct Effects {
    pub(super) badge: usize,
    /// The first number identifies the delivery and the wait opened when it is clicked.
    pub(super) alert: Vec<u64>,
    pub(super) remove: Vec<u64>,
}

#[derive(Default)]
enum Lowered {
    #[default]
    Never,
    Until(u64),
    Returned,
    ForThisWait,
}

impl Lowered {
    fn hidden(&self) -> bool {
        matches!(self, Self::Until(_) | Self::ForThisWait)
    }
}

#[derive(Default)]
struct Seen {
    number: u64,
    lowered: Lowered,
    consumed: bool,
}

struct Pending {
    at: u64,
    batch: Vec<u64>,
    keep: bool,
}

#[derive(Default)]
pub(super) struct Policy {
    /// The last number for each worktree survives a failed lookup. A new number replaces it.
    rooms: HashMap<String, Seen>,
    issued: VecDeque<u64>,
    visible: Vec<Vec<u64>>,
    pending: Option<Pending>,
}

impl Policy {
    /// A failed submission spends neither a wait nor a space in the hourly limit.
    pub(super) fn complete(&mut self, number: u64, confirmed: Option<&[Wait]>) -> bool {
        if self
            .pending
            .as_ref()
            .is_none_or(|pending| pending.batch[0] != number)
        {
            return false;
        }
        let pending = self.pending.take().expect("the matching reservation");
        let Some(waits) = confirmed else {
            return false;
        };
        self.issued.push_back(pending.at);
        for seen in self.rooms.values_mut() {
            seen.consumed |= pending.batch.contains(&seen.number);
        }
        if pending.keep
            && pending
                .batch
                .iter()
                .all(|number| target(waits, *number).is_some())
        {
            self.visible.push(pending.batch);
            return true;
        }
        false
    }

    fn see(&mut self, wait: &Wait) -> &mut Seen {
        let seen = self.rooms.entry(wait.room.clone()).or_default();
        if wait.number > seen.number {
            *seen = Seen {
                number: wait.number,
                ..Seen::default()
            };
        }
        seen
    }

    pub(super) fn lower(&mut self, now: u64, wait: &Wait) {
        let seen = self.see(wait);
        if seen.number != wait.number {
            return;
        }
        seen.lowered = match seen.lowered {
            Lowered::Never => Lowered::Until(now + LOWER),
            Lowered::Returned => Lowered::ForThisWait,
            Lowered::Until(until) if now >= until => Lowered::ForThisWait,
            _ => return,
        };
    }

    pub(super) fn candidate(now: u64, waits: &[Wait], settings: Settings) -> bool {
        settings.alerts
            && now >= settings.quiet_until
            && waits.iter().any(|wait| wait.seconds > WAIT)
    }

    pub(super) fn wants_alert(&self, now: u64, waits: &[Wait], settings: Settings) -> bool {
        self.pending.is_none()
            && Self::candidate(now, waits, settings)
            && waits.iter().any(|wait| {
                wait.seconds > WAIT
                    && !Self::during_quiet(now, wait, settings)
                    && self.rooms.get(&wait.room).is_none_or(|seen| {
                        seen.number < wait.number
                            || (seen.number == wait.number
                                && !seen.consumed
                                && !matches!(seen.lowered, Lowered::ForThisWait)
                                && !matches!(seen.lowered, Lowered::Until(until) if now < until))
                    })
            })
    }

    fn during_quiet(now: u64, wait: &Wait, settings: Settings) -> bool {
        // The PTY reports whole elapsed seconds. Include that uncertainty at the quiet boundary.
        settings.quiet_until > 0 && now.saturating_sub(wait.seconds + 1) < settings.quiet_until
    }

    pub(super) fn step(
        &mut self,
        now: u64,
        waits: &[Wait],
        front: bool,
        settings: Settings,
        can_alert: bool,
    ) -> Effects {
        let quiet = now < settings.quiet_until;
        while self
            .issued
            .front()
            .is_some_and(|time| now.saturating_sub(*time) >= HOUR)
        {
            self.issued.pop_front();
        }
        let last_sent = self.issued.back().copied();
        let limited = self.issued.len() >= LIMIT;
        let can_alert = can_alert && self.pending.is_none();
        let mut shown = Vec::new();
        let mut fresh = Vec::new();
        for wait in waits {
            let seen = self.see(wait);
            if seen.number != wait.number {
                continue;
            }
            if matches!(seen.lowered, Lowered::Until(until) if now >= until) {
                seen.lowered = Lowered::Returned;
            }
            seen.consumed |= Self::during_quiet(now, wait, settings);
            if seen.lowered.hidden() {
                continue;
            }
            shown.push(wait.number);
            if front
                || quiet
                || !settings.alerts
                || !can_alert
                || wait.seconds <= WAIT
                || seen.consumed
            {
                continue;
            }
            // Jobs that qualify in the next minute join the same interruption. Do not replay the
            // batch, including when the computer wakes after the minute is already over.
            let qualified = now.saturating_sub(wait.seconds - (WAIT + 1));
            let merged = last_sent.is_some_and(|last| {
                now.saturating_sub(last) < MERGE
                    || (qualified >= last && qualified.saturating_sub(last) < MERGE)
            });
            if limited || merged {
                seen.consumed = true;
            } else {
                fresh.push(wait);
            }
        }

        let mut effects = Effects::default();
        if settings.badge && !front && !quiet {
            effects.badge = shown.len();
        }
        let still_shown = |batch: &[u64]| {
            settings.alerts && !quiet && batch.iter().all(|number| shown.contains(number))
        };
        self.visible.retain(|batch| {
            if !still_shown(batch) {
                effects.remove.push(batch[0]);
                return false;
            }
            true
        });
        if let Some(pending) = &mut self.pending {
            if pending.keep && !still_shown(&pending.batch) {
                pending.keep = false;
                effects.remove.push(pending.batch[0]);
            }
        }
        if !fresh.is_empty() {
            fresh.sort_by_key(|wait| (std::cmp::Reverse(wait.seconds), wait.number));
            effects.alert = fresh.into_iter().map(|wait| wait.number).collect();
            self.pending = Some(Pending {
                at: now,
                batch: effects.alert.clone(),
                keep: true,
            });
        }
        effects
    }
}
