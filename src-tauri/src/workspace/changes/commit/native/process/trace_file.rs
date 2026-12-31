use super::TRACE_LINE_LIMIT;
use std::io::{self, BufRead};

#[derive(Default)]
pub(super) struct Lines {
    pending: Vec<u8>,
    oversized: bool,
}

impl Lines {
    // EOF on a growing file can be in the middle of an event. Keep that fragment
    // for the next read, but discard oversized events through their next newline.
    pub(super) fn receive(
        &mut self,
        input: &mut impl BufRead,
        limit: usize,
        mut event: impl FnMut(&[u8]),
    ) -> io::Result<()> {
        for _ in 0..limit {
            let bytes = input.fill_buf()?;
            if bytes.is_empty() {
                break;
            }
            let newline = bytes.iter().position(|&byte| byte == b'\n');
            let count = newline.map_or(bytes.len(), |end| end + 1);
            if !self.oversized {
                if self.pending.len() + count <= TRACE_LINE_LIMIT {
                    self.pending.extend_from_slice(&bytes[..count]);
                } else {
                    self.oversized = true;
                }
            }
            input.consume(count);
            if newline.is_some() {
                if !self.oversized {
                    event(&self.pending);
                }
                self.pending.clear();
                self.oversized = false;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn reads_complete_events_when_the_trace_file_grows() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("trace");
        let mut writer = std::fs::File::create_new(&path).unwrap();
        let mut input = io::BufReader::new(std::fs::File::open(&path).unwrap());
        let mut lines = Lines::default();
        let mut seen = Vec::new();
        writer.write_all(b"{\"event\":").unwrap();
        lines
            .receive(&mut input, 100, |line| seen.push(line.to_vec()))
            .unwrap();
        assert!(seen.is_empty());
        writer.write_all(b"\"child_start\"}\n").unwrap();
        lines
            .receive(&mut input, 100, |line| seen.push(line.to_vec()))
            .unwrap();
        assert_eq!(seen, [b"{\"event\":\"child_start\"}\n".to_vec()]);
    }

    #[test]
    fn resumes_at_the_next_event_after_an_oversized_trace_line() {
        let mut bytes = vec![b'x'; TRACE_LINE_LIMIT];
        bytes.extend_from_slice(b"\nnext\n");
        let mut input = io::BufReader::new(bytes.as_slice());
        let mut lines = Lines::default();
        let mut seen = Vec::new();
        lines
            .receive(&mut input, 100, |line| seen.push(line.to_vec()))
            .unwrap();
        assert_eq!(seen, [b"next\n".to_vec()]);
    }
}
