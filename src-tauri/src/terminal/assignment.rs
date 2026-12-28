use super::review;
use crate::{
    activity::Report,
    conversation::{self, Talk, Thread},
    task::{self, Draft},
};
use std::{
    path::Path,
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

struct Check {
    thread: Thread,
    turn_ms: u64,
    seen: Instant,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_claude_receipt_is_consumed_once() {
        let draft: Draft = serde_json::from_value(serde_json::json!({
            "id":"fixture", "text":"first task", "stage":"uncertain",
            "created":0, "name":"fixture", "agent":"claude-code",
        }))
        .unwrap();
        let mut work = AssignedWork::new(&draft, None);
        assert_eq!(work.observe_claude(false, true), None);
        assert!(work.pending());
        assert_eq!(work.summary(), None);
        assert_eq!(work.observe_claude(true, true).as_deref(), Some("fixture"));
        assert_eq!(work.summary(), Some("first task"));
        assert_eq!(work.observe_claude(true, false), None);
        assert_eq!(work.summary(), None);
    }
}

pub(super) struct AssignedWork {
    id: String,
    text: Option<String>,
    summary: String,
    resumed: Option<Thread>,
    launched: u64,
    first: Option<Check>,
    receipt: Option<mpsc::Receiver<bool>>,
    visible: bool,
    ended: bool,
}

impl AssignedWork {
    pub(super) fn new(draft: &Draft, resumed: Option<Thread>) -> Self {
        let summary = draft
            .text
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty())
            .unwrap_or_default()
            .chars()
            .take(120)
            .collect();
        Self {
            id: draft.id.clone(),
            text: Some(draft.text.clone()),
            summary,
            resumed,
            launched: task::now(),
            first: None,
            receipt: None,
            visible: true,
            ended: false,
        }
    }

    pub(super) fn remember(
        &mut self,
        cwd: &Path,
        target: Option<(Talk, Instant, Option<u64>)>,
        report: Option<Report>,
    ) {
        if matches!(
            report,
            Some(Report::Done | Report::Interrupted | Report::Quiet)
        ) {
            self.ended = true;
        }
        if let Some((talk, seen, Some(turn_ms))) = target {
            if self.first.as_ref().is_some_and(|first| first.seen != seen) {
                self.ended = true;
            }
            let folder = cwd.to_str().map(conversation::number);
            if self.first.is_none()
                && !talk.side
                && Some(talk.folder) == folder
                && talk.born == folder
                && self.launched != 0
                && turn_ms > self.launched
                && self.resumed.map_or_else(
                    || {
                        talk.thread
                            .began()
                            .is_some_and(|born| born >= self.launched)
                    },
                    |resumed| talk.thread == resumed,
                )
            {
                self.first = Some(Check {
                    thread: talk.thread,
                    turn_ms,
                    seen,
                });
            }
        }
        self.visible = !self.ended && !matches!(report, Some(Report::Using(_)));
    }

    pub(super) fn observe(
        &mut self,
        cwd: &Path,
        target: Option<(Talk, Instant, Option<u64>)>,
        report: Option<Report>,
    ) -> Option<String> {
        self.remember(cwd, target, report);
        if let Some(first) = self
            .first
            .as_ref()
            .filter(|first| first.seen.elapsed() >= Duration::from_millis(350))
        {
            if let Some(text) = self.text.take() {
                let (send, receive) = mpsc::channel();
                let cwd = cwd.to_owned();
                let (thread_id, turn_ms, launched) = (first.thread, first.turn_ms, self.launched);
                // The hook can arrive before the user item is durable. Each probe is read-only.
                let worker = thread::Builder::new()
                    .name("assignment receipt".into())
                    .spawn(move || {
                        for delay in [0, 500, 1500] {
                            thread::sleep(Duration::from_millis(delay));
                            if let Some(confirmed) = review::assignment_received(
                                thread_id, &cwd, launched, turn_ms, &text,
                            ) {
                                let _ = send.send(confirmed);
                                return;
                            }
                        }
                    });
                if worker.is_ok() {
                    self.receipt = Some(receive);
                }
            }
        }
        let confirmed = self.receipt.as_ref()?.try_recv();
        match confirmed {
            Ok(true) => {
                self.receipt = None;
                Some(self.id.clone())
            }
            Ok(false) => {
                self.ended = true;
                self.visible = false;
                self.receipt = None;
                None
            }
            Err(mpsc::TryRecvError::Disconnected) => {
                self.receipt = None;
                None
            }
            Err(mpsc::TryRecvError::Empty) => None,
        }
    }

    pub(super) fn summary(&self) -> Option<&str> {
        self.visible.then_some(self.summary.as_str())
    }

    pub(super) fn observe_claude(&mut self, received: bool, active: bool) -> Option<String> {
        self.visible = received && active;
        if received {
            self.text.take().map(|_| self.id.clone())
        } else {
            None
        }
    }

    pub(super) fn pending(&self) -> bool {
        self.text.is_some()
    }
}
