use super::Output;
use std::{
    collections::VecDeque,
    sync::{Arc, Condvar, Mutex},
    time::Duration,
};

pub(super) const CAPACITY: usize = 16;

#[derive(Default)]
struct Queue {
    chunks: VecDeque<Vec<u8>>,
    end: Option<Output>,
    discard: bool,
    wake: bool,
    /// The producer holds, or is about to read, bytes that are not queued yet.
    taking: bool,
    /// The receiver has a chunk and has not asked for the next one.
    handed: bool,
    #[cfg(test)]
    waited: bool,
}

#[derive(Clone, Default)]
pub(crate) struct OutputControl(Arc<(Mutex<Queue>, Condvar)>);

pub(crate) struct OutputReceiver(OutputControl);
pub(crate) struct OutputSender(OutputControl);

pub(crate) fn channel() -> (OutputSender, OutputReceiver) {
    let control = OutputControl::default();
    (OutputSender(control.clone()), OutputReceiver(control))
}

impl OutputControl {
    /// Whether output is on its way: taken from the terminal and not yet dealt with.
    pub(super) fn pending(&self) -> bool {
        let queue = self.0 .0.lock().unwrap();
        queue.taking || queue.handed || !queue.chunks.is_empty()
    }

    pub(crate) fn wake(&self) {
        let (queue, changed) = &*self.0;
        queue.lock().unwrap().wake = true;
        changed.notify_all();
    }

    /// Unblocks a producer even if nobody reads the full queue during shutdown.
    pub(crate) fn discard(&self) {
        let (queue, changed) = &*self.0;
        let mut queue = queue.lock().unwrap();
        queue.discard = true;
        queue.wake = true;
        changed.notify_all();
    }
}

impl OutputSender {
    /// Said before reading, so that the bytes are never nowhere.
    #[cfg(any(unix, test))]
    pub(super) fn taking(&self, taking: bool) {
        self.0 .0 .0.lock().unwrap().taking = taking;
    }

    /// Returns false if the receiver no longer wants output.
    pub(crate) fn chunk(&self, bytes: &[u8]) -> bool {
        let (queue, changed) = &*self.0 .0;
        let mut queue = queue.lock().unwrap();
        queue.taking = true;
        let mut queue = changed
            .wait_while(queue, |queue| {
                let full = !queue.discard && queue.chunks.len() >= CAPACITY;
                #[cfg(test)]
                {
                    queue.waited |= full;
                }
                full
            })
            .unwrap();
        queue.taking = false;
        if queue.discard {
            return false;
        }
        queue.chunks.push_back(bytes.to_vec());
        changed.notify_all();
        true
    }

    pub(crate) fn finish(self, end: Output) {
        let (queue, changed) = &*self.0 .0;
        queue.lock().unwrap().end = Some(end);
        changed.notify_all();
    }
}

impl OutputReceiver {
    pub(crate) fn control(&self) -> OutputControl {
        self.0.clone()
    }

    /// None means a wake or the deadline passed. The end event follows every queued chunk.
    pub(crate) fn recv(&self, wait: Option<Duration>) -> Option<Output> {
        let (queue, changed) = &*self.0 .0;
        let ready =
            |queue: &mut Queue| queue.chunks.is_empty() && queue.end.is_none() && !queue.wake;
        let mut queue = queue.lock().unwrap();
        queue.handed = false;
        let mut queue = match wait {
            Some(wait) => changed.wait_timeout_while(queue, wait, ready).unwrap().0,
            None => changed.wait_while(queue, ready).unwrap(),
        };
        if std::mem::take(&mut queue.wake) {
            return None;
        }
        if let Some(chunk) = queue.chunks.pop_front() {
            queue.handed = true;
            changed.notify_all();
            return Some(Output::Chunk(chunk));
        }
        queue.end.take()
    }

    #[cfg(test)]
    pub(crate) fn recv_timeout(&self, time: Duration) -> Option<Output> {
        use std::time::Instant;
        let deadline = Instant::now() + time;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if let Some(event) = self.recv(Some(remaining)) {
                return Some(event);
            }
            if remaining.is_zero() {
                return None;
            }
        }
    }

    /// Whether the producer ever had to wait, how much is queued and whether it has finished.
    #[cfg(test)]
    pub(super) fn state(&self) -> (bool, usize, bool) {
        let queue = self.0 .0 .0.lock().unwrap();
        (queue.waited, queue.chunks.len(), queue.end.is_some())
    }
}

impl Drop for OutputReceiver {
    fn drop(&mut self) {
        self.0.discard();
        self.0 .0 .0.lock().unwrap().chunks.clear();
    }
}
