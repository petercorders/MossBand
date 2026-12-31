use std::path::Path;

#[cfg(windows)]
mod windows;

/// Whether the shell would put an item in the Recycle Bin, going by what it says before deleting it
/// (`TSF_DELETE_RECYCLE_IF_POSSIBLE`). Without that it deletes for good.
#[cfg(any(windows, test))]
fn goes_to_the_bin(flags: u32) -> bool {
    flags & 0x80 != 0
}

// The caller checks the source's identity after the call. A refusal must leave the
// folder recoverable, including when the platform reports an uncertain result.
#[cfg(all(not(test), target_os = "macos"))]
pub(super) fn send(path: &Path) {
    use objc2::rc::autoreleasepool;
    use objc2_foundation::{NSFileManager, NSString, NSURL};

    if let Some(path) = path.to_str() {
        autoreleasepool(|_| {
            let url = NSURL::fileURLWithPath_isDirectory(&NSString::from_str(path), true);
            let _ =
                NSFileManager::defaultManager().trashItemAtURL_resultingItemURL_error(&url, None);
        });
    }
}

#[cfg(all(not(test), target_os = "linux"))]
pub(super) fn send(path: &Path) {
    use gio::prelude::FileExt;

    let _ = gio::File::for_path(path).trash(gio::Cancellable::NONE);
}

#[cfg(all(not(test), windows))]
pub(super) fn send(path: &Path) {
    let _ = windows::recycle(path);
}

#[cfg(test)]
thread_local! {
    pub(in crate::workspace::removal) static TEST_TRASH: std::cell::RefCell<Option<Box<dyn FnOnce(&Path)>>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
pub(super) fn send(path: &Path) {
    if let Some(trash) = TEST_TRASH.take() {
        trash(path);
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn only_what_the_bin_takes_may_be_deleted() {
        assert!(super::goes_to_the_bin(0x80));
        assert!(super::goes_to_the_bin(0x81));
        assert!(!super::goes_to_the_bin(0));
        assert!(!super::goes_to_the_bin(!0x80));
    }
}
