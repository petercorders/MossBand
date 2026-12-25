//! Quit from the Dock, a logout and AppleScript end a macOS app without closing its window, so
//! they would skip the questions the window asks. AppKit asks the application delegate first, but
//! the delegate of the window library has no answer. This adds one.

use std::{
    ffi::{c_char, c_void, CStr},
    sync::OnceLock,
};
use tauri::AppHandle;

const CANCEL: usize = 0;
const NOW: usize = 1;

static APP: OnceLock<AppHandle> = OnceLock::new();

type ShouldTerminate = extern "C" fn(*mut c_void, *mut c_void, *mut c_void) -> usize;

#[link(name = "objc")]
extern "C" {
    fn objc_getClass(name: *const c_char) -> *mut c_void;
    fn sel_registerName(name: *const c_char) -> *mut c_void;
    fn class_addMethod(
        class: *mut c_void,
        name: *mut c_void,
        method: ShouldTerminate,
        types: *const c_char,
    ) -> bool;
}

const DELEGATE: &CStr = c"TaoAppDelegateParent";

extern "C" fn should_terminate(_: *mut c_void, _: *mut c_void, _: *mut c_void) -> usize {
    match APP.get() {
        Some(app) if crate::must_ask(app) => {
            crate::request_quit(app);
            CANCEL
        }
        _ => NOW,
    }
}

pub fn guard_termination(app: &AppHandle) {
    let _ = APP.set(app.clone());
    // SAFETY: the strings are valid C strings, and the method has the signature its type encoding
    // states: NSUInteger (id, SEL, id). A method the class already has is left alone.
    let added = unsafe {
        let class = objc_getClass(DELEGATE.as_ptr());
        !class.is_null()
            && class_addMethod(
                class,
                sel_registerName(c"applicationShouldTerminate:".as_ptr()),
                should_terminate,
                c"Q@:@".as_ptr(),
            )
    };
    if !added {
        eprintln!("Mossband cannot ask before the system quits it.");
    }
}
