use std::path::Path;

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
