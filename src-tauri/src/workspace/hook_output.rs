/// Remove terminal formatting before escaping the remaining control characters.
/// An incomplete sequence stays in the text so the existing escaping can show it.
pub(super) fn strip(mut rest: &[u8]) -> String {
    let mut output = Vec::with_capacity(rest.len());
    while !rest.is_empty() {
        let (kind, width) = first(rest);
        let (prefix, body) = rest.split_at(width);
        rest = body;
        if let Some(bytes) = sequence(kind, rest) {
            rest = &rest[bytes..];
        } else {
            output.extend_from_slice(prefix);
        }
    }
    String::from_utf8_lossy(&output).into_owned()
}

// Recognize C1 controls in both the raw terminal encoding and UTF-8 without
// treating a continuation byte inside a printable Unicode character as C1.
fn first(bytes: &[u8]) -> (u8, usize) {
    let width = match bytes[0] {
        0xc2..=0xdf => 2,
        0xe0..=0xef => 3,
        0xf0..=0xf4 => 4,
        byte => return (byte, 1),
    };
    if bytes
        .get(..width)
        .is_none_or(|prefix| std::str::from_utf8(prefix).is_err())
    {
        return (bytes[0], 1);
    }
    if bytes[0] == 0xc2 && (0x80..=0x9f).contains(&bytes[1]) {
        (bytes[1], 2)
    } else {
        (bytes[0], width)
    }
}

fn sequence(kind: u8, rest: &[u8]) -> Option<usize> {
    match kind {
        0x1b => {
            let (kind, body) = rest.split_first()?;
            match kind {
                b'[' => csi(body).map(|bytes| bytes + 1),
                b']' | b'P' | b'X' | b'^' | b'_' => {
                    control_string(body, *kind == b']').map(|bytes| bytes + 1)
                }
                _ => {
                    let final_byte = rest.iter().position(|byte| !(0x20..=0x2f).contains(byte))?;
                    (0x30..=0x7e)
                        .contains(&rest[final_byte])
                        .then_some(final_byte + 1)
                }
            }
        }
        0x9b => csi(rest),
        0x9d => control_string(rest, true),
        0x90 | 0x98 | 0x9e | 0x9f => control_string(rest, false),
        _ => None,
    }
}

fn csi(body: &[u8]) -> Option<usize> {
    let mut bytes = body.iter().copied().peekable();
    while bytes.next_if(|byte| (0x30..=0x3f).contains(byte)).is_some() {}
    while bytes.next_if(|byte| (0x20..=0x2f).contains(byte)).is_some() {}
    (0x40..=0x7e)
        .contains(&bytes.next()?)
        .then_some(body.len() - bytes.len())
}

fn control_string(body: &[u8], bel: bool) -> Option<usize> {
    let mut at = 0;
    while at < body.len() {
        let (kind, width) = first(&body[at..]);
        match kind {
            0x07 if bel => return Some(at + 1),
            0x9c => return Some(at + width),
            0x1b if body.get(at + 1) == Some(&b'\\') => return Some(at + 2),
            0x00..=0x1f | 0x7f..=0x9f => return None,
            _ => at += width,
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn removes_colors_and_terminal_strings_and_keeps_other_controls_for_escaping() {
        let input = "\x1b[1;38;2;1;2;3m색\x1b[0m\n\x1b]8;;https://example.org\x1b\\label\x1b]8;;\x07\t\x07\r\u{009b}31mtext\x1b[\nnext";
        assert_eq!(strip(input.as_bytes()), "색\nlabel\t\x07\rtext\x1b[\nnext");
        let raw_colors = b"\x9b31m\xec\x83\x89\x9b0m\n\x9d8;;https://example.org\x9clabel\n";
        assert_eq!(strip(raw_colors), "색\nlabel\n");
    }
}
