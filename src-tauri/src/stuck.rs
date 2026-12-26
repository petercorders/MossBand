//! What a later start says when the first app holds the data folder and does not answer. It has no
//! window and must not get one, so macOS shows the message. The words are those of src/text.ts: the
//! first app leaves them in the data folder, in the language it speaks.

use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{self, Write},
    path::Path,
};

const FILE: &str = "instance.json";
/// Nobody may be there to read it, and then this start ends all the same.
#[cfg(target_os = "macos")]
const SECONDS: f64 = 120.0;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Notice {
    pub title: String,
    pub text: String,
    pub button: String,
}

impl Default for Notice {
    /// For a first app that stopped before its page ever loaded.
    fn default() -> Self {
        Self {
            title: "Mossband is not responding".into(),
            text: "Mossband is already open but does not answer, so it was not opened again. Wait a moment and try again. If it stays like this, force quit Mossband first. That ends its sessions and drops unsaved edits.".into(),
            button: "OK".into(),
        }
    }
}

pub fn keep(data: &Path, notice: &Notice) -> io::Result<()> {
    if read(data).as_ref() == Some(notice) {
        return Ok(());
    }
    let mut file = tempfile::NamedTempFile::new_in(data)?;
    file.write_all(&serde_json::to_vec(notice)?)?;
    file.persist(data.join(FILE))?;
    Ok(())
}

fn read(data: &Path) -> Option<Notice> {
    serde_json::from_slice(&fs::read(data.join(FILE)).ok()?).ok()
}

pub fn kept(data: &Path) -> Notice {
    read(data).unwrap_or_default()
}

/// Returns once the user has read it, or after a while.
#[cfg(target_os = "macos")]
pub fn show(notice: &Notice) {
    use std::{ffi::c_void, ptr::null};

    const CAUTION: usize = 2;
    const UTF8: u32 = 0x0800_0100;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFStringCreateWithBytes(
            allocator: *const c_void,
            bytes: *const u8,
            length: isize,
            encoding: u32,
            external: u8,
        ) -> *const c_void;
        fn CFRelease(object: *const c_void);
        fn CFUserNotificationDisplayAlert(
            timeout: f64,
            flags: usize,
            icon: *const c_void,
            sound: *const c_void,
            localization: *const c_void,
            header: *const c_void,
            message: *const c_void,
            default_button: *const c_void,
            alternate_button: *const c_void,
            other_button: *const c_void,
            response: *mut usize,
        ) -> i32;
    }

    // SAFETY: the bytes are valid UTF-8 of the given length. Core Foundation copies them.
    let string = |text: &str| unsafe {
        CFStringCreateWithBytes(null(), text.as_ptr(), text.len() as isize, UTF8, 0)
    };
    let words = [&notice.title, &notice.text, &notice.button].map(|text| string(text));
    let [title, text, button] = words;
    let mut response = 0;
    // SAFETY: the strings are owned here until after the call, and every object of it may be null.
    unsafe {
        CFUserNotificationDisplayAlert(
            SECONDS,
            CAUTION,
            null(),
            null(),
            null(),
            title,
            text,
            button,
            null(),
            null(),
            &mut response,
        );
        for word in words.into_iter().filter(|word| !word.is_null()) {
            CFRelease(word);
        }
    }
}

#[cfg(not(target_os = "macos"))]
pub fn show(_: &Notice) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_words_of_the_first_app_are_there_for_the_next_start() {
        let data = tempfile::tempdir().unwrap();
        assert_eq!(kept(data.path()), Notice::default());
        for title in ["하나", "two"] {
            let notice = Notice {
                title: title.into(),
                text: "…".into(),
                button: "…".into(),
            };
            keep(data.path(), &notice).unwrap();
            assert_eq!(kept(data.path()), notice);
        }
        fs::write(data.path().join(FILE), "{").unwrap();
        assert_eq!(kept(data.path()), Notice::default());
    }
}
