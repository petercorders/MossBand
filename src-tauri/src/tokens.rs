//! Which record file holds the conversation of a session, as its own hooks name it. Only usage
//! numbers are read from it.

use crate::conversation::{self, beginning, open_rollout, Thread};
use serde::Deserialize;
use std::{
    collections::{hash_map::DefaultHasher, VecDeque},
    fs::File,
    hash::{Hash, Hasher},
    io::{self, BufRead, BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, PoisonError},
};

/// The longest line held in memory. A longer one is parsed from the file as it is read.
const LINE: u64 = 1024 * 1024;
/// How many of the last messages are told apart. The lines of one message stand close together.
const RECENT: usize = 64;

/// Whether the file is the record of this Claude Code conversation, which names it.
pub(crate) fn claude_record(record: &Path, conversation: &str) -> bool {
    record.is_absolute()
        && record.file_name().and_then(|name| name.to_str())
            == Some(format!("{conversation}.jsonl").as_str())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Tool {
    Codex,
    ClaudeCode,
}

/// One session's conversation. The hook listener writes it and whoever asks reads it.
#[derive(Clone)]
pub(crate) struct Meter {
    tool: Tool,
    held: Arc<Mutex<Option<Held>>>,
}

#[derive(Clone)]
struct Held {
    conversation: String,
    record: PathBuf,
    reading: Arc<Mutex<Reading>>,
}

/// Where the last reading stopped and what it had counted. No text of the record.
#[derive(Default)]
struct Reading {
    /// Just after the last whole line that was read.
    at: u64,
    /// Numbers that change when what was already read is no longer there.
    mark: u64,
    /// New input, cache writes and output.
    new: u64,
    cached: u64,
    /// The number of each recent message id, with what was counted for it.
    recent: VecDeque<(u64, u64, u64)>,
}

impl Meter {
    pub fn new(tool: Tool) -> Self {
        Self {
            tool,
            held: Arc::default(),
        }
    }

    /// The session is in `conversation` now. The record of another one is forgotten, and a
    /// file that is not this conversation's is not taken.
    pub fn follow(&self, conversation: &str, record: Option<&str>) {
        let mut held = self.held.lock().unwrap_or_else(PoisonError::into_inner);
        let record = record.map(Path::new).filter(|record| match self.tool {
            // The hook has already compared the id on the first line of the file.
            Tool::Codex => record.is_absolute(),
            Tool::ClaudeCode => claude_record(record, conversation),
        });
        let same = held.as_ref().is_some_and(|one| {
            one.conversation == conversation && record.is_none_or(|record| one.record == record)
        });
        if !same {
            *held = record.map(|record| Held {
                conversation: conversation.to_owned(),
                record: record.to_owned(),
                reading: Arc::default(),
            });
        }
    }

    #[cfg(test)]
    pub fn record(&self) -> Option<PathBuf> {
        let held = self.held.lock().unwrap_or_else(PoisonError::into_inner);
        held.as_ref().map(|one| one.record.clone())
    }

    pub fn forget(&self) {
        *self.held.lock().unwrap_or_else(PoisonError::into_inner) = None;
    }

    /// The tokens the conversation has used, as far as its record says. Reads what was added
    /// since the last call. The hook listener does not wait for this.
    pub fn used(&self) -> Option<u64> {
        let held = self
            .held
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()?;
        let mut reading = held.reading.lock().unwrap_or_else(PoisonError::into_inner);
        reading
            .go_on(self.tool, &held.conversation, &held.record)
            .ok()?;
        // A tenth of what was read from the cache.
        Some(reading.new.saturating_add(reading.cached / 10))
    }
}

/// Only these fields of a line are parsed; serde skips everything else.
#[derive(Deserialize)]
struct Line {
    r#type: String,
    #[serde(default, rename = "isSidechain")]
    sidechain: bool,
    /// Claude Code.
    message: Option<Message>,
    /// Codex.
    payload: Option<Payload>,
}

#[derive(Deserialize)]
struct Message {
    id: Option<String>,
    usage: Option<ClaudeUsage>,
}

#[derive(Deserialize)]
struct ClaudeUsage {
    #[serde(default)]
    input_tokens: u64,
    #[serde(default)]
    cache_creation_input_tokens: Option<u64>,
    #[serde(default)]
    cache_read_input_tokens: Option<u64>,
    #[serde(default)]
    output_tokens: u64,
}

#[derive(Deserialize)]
struct Payload {
    r#type: Option<String>,
    info: Option<Info>,
}

#[derive(Deserialize)]
struct Info {
    total_token_usage: CodexUsage,
}

/// `cached_input_tokens` is a part of `input_tokens`, and so are cache writes.
#[derive(Deserialize)]
struct CodexUsage {
    input_tokens: u64,
    #[serde(default)]
    cached_input_tokens: u64,
    output_tokens: u64,
}

impl Reading {
    fn go_on(&mut self, tool: Tool, conversation: &str, record: &Path) -> io::Result<()> {
        let open = || open_rollout(record).ok_or_else(|| io::Error::from(io::ErrorKind::NotFound));
        let mut file = open()?;
        let metadata = file.metadata()?;
        if !metadata.is_file() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let length = metadata.len();
        if self.at > 0 && (self.at > length || mark(&mut file, self.at)? != self.mark) {
            *self = Self::default();
        }
        // A file read from its start has to say again whose it is.
        if self.at == 0
            && tool == Tool::Codex
            && beginning(record).and_then(|one| Thread::parse(&one.id))
                != Thread::parse(conversation)
        {
            return Err(io::ErrorKind::InvalidData.into());
        }
        file.seek(SeekFrom::Start(self.at))?;
        let mut lines = BufReader::with_capacity(64 * 1024, (&file).take(length - self.at));
        let mut line = Vec::new();
        loop {
            line.clear();
            let mut size = (&mut lines).take(LINE).read_until(b'\n', &mut line)? as u64;
            let long = !line.ends_with(b"\n") && size == LINE;
            while long && !line.ends_with(b"\n") {
                line.clear();
                let more = (&mut lines).take(LINE).read_until(b'\n', &mut line)?;
                if more == 0 {
                    break;
                }
                size += more as u64;
            }
            // The rest of the last line has not been written yet.
            if !line.ends_with(b"\n") {
                break;
            }
            let parsed = if long {
                let mut again = open()?;
                again.seek(SeekFrom::Start(self.at))?;
                serde_json::from_reader(BufReader::new(again.take(size)))
            } else {
                serde_json::from_slice(&line)
            };
            if let Ok(parsed) = parsed {
                self.count(tool, parsed);
            }
            self.at += size;
        }
        self.mark = mark(&mut file, self.at)?;
        Ok(())
    }

    fn count(&mut self, tool: Tool, line: Line) {
        match tool {
            // A running total: the last one counts.
            Tool::Codex => {
                let usage = line
                    .payload
                    .filter(|one| {
                        line.r#type == "event_msg" && one.r#type.as_deref() == Some("token_count")
                    })
                    .and_then(|one| one.info)
                    .map(|info| info.total_token_usage);
                if let Some(usage) = usage {
                    self.cached = usage.cached_input_tokens;
                    self.new = usage
                        .input_tokens
                        .saturating_sub(usage.cached_input_tokens)
                        .saturating_add(usage.output_tokens);
                }
            }
            Tool::ClaudeCode => {
                if line.r#type != "assistant" || line.sidechain {
                    return;
                }
                let Some(Message {
                    id,
                    usage: Some(usage),
                }) = line.message
                else {
                    return;
                };
                let new = usage
                    .input_tokens
                    .saturating_add(usage.cache_creation_input_tokens.unwrap_or(0))
                    .saturating_add(usage.output_tokens);
                let cached = usage.cache_read_input_tokens.unwrap_or(0);
                // One message stands on several lines. Its last line counts: an earlier one
                // may hold output that was still growing.
                if let Some(id) = id.as_deref().map(conversation::number) {
                    if let Some(at) = self.recent.iter().position(|one| one.0 == id) {
                        if let Some((_, new, cached)) = self.recent.remove(at) {
                            self.new = self.new.saturating_sub(new);
                            self.cached = self.cached.saturating_sub(cached);
                        }
                    } else if self.recent.len() == RECENT {
                        self.recent.pop_front();
                    }
                    self.recent.push_back((id, new, cached));
                }
                self.new = self.new.saturating_add(new);
                self.cached = self.cached.saturating_add(cached);
            }
        }
    }
}

/// A number for the start of the file and for the bytes just before `at`.
fn mark(file: &mut File, at: u64) -> io::Result<u64> {
    let mut hasher = DefaultHasher::new();
    let mut bytes = [0; 4096];
    for (from, length) in [(0, at.min(4096)), (at - at.min(256), at.min(256))] {
        let bytes = &mut bytes[..length as usize];
        file.seek(SeekFrom::Start(from))?;
        file.read_exact(bytes)?;
        bytes.hash(&mut hasher);
    }
    Ok(hasher.finish())
}

#[cfg(test)]
mod tests;
