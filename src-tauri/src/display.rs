//! WKWebView can leave reduced transparency out of its media queries. Read and watch the
//! AppKit preference so that the window follows it without waiting to be reopened.

#[tauri::command]
pub fn display_preferences() -> bool {
    #[cfg(target_os = "macos")]
    {
        native::reduce_transparency()
    }
    #[cfg(not(target_os = "macos"))]
    false
}

#[cfg(target_os = "macos")]
pub use native::watch;

#[cfg(target_os = "macos")]
mod native {
    use crate::appkit::{class_addMethod, objc_getClass, sel_registerName, Bool, Object, Selector};
    use std::{
        ffi::{c_char, c_void, CStr},
        ptr::null_mut,
        sync::OnceLock,
    };
    use tauri::{AppHandle, Emitter};

    static APP: OnceLock<AppHandle> = OnceLock::new();

    #[link(name = "AppKit", kind = "framework")]
    extern "C" {
        static NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification: Object;
    }

    #[link(name = "objc")]
    extern "C" {
        fn objc_msgSend();
        fn objc_allocateClassPair(parent: Object, name: *const c_char, extra: usize) -> Object;
        fn objc_registerClassPair(class: Object);
        fn objc_disposeClassPair(class: Object);
    }

    // Each of these AppKit calls has the signature id (id, SEL).
    unsafe fn object(receiver: Object, name: &CStr) -> Object {
        let send: unsafe extern "C" fn(Object, Selector) -> Object =
            std::mem::transmute(objc_msgSend as unsafe extern "C" fn());
        send(receiver, sel_registerName(name.as_ptr()))
    }

    unsafe fn workspace() -> Object {
        object(objc_getClass(c"NSWorkspace".as_ptr()), c"sharedWorkspace")
    }

    pub fn reduce_transparency() -> bool {
        // SAFETY: called on the AppKit thread. The named getter returns BOOL and takes no arguments.
        unsafe {
            let send: unsafe extern "C" fn(Object, Selector) -> Bool =
                std::mem::transmute(objc_msgSend as unsafe extern "C" fn());
            let sel = sel_registerName(c"accessibilityDisplayShouldReduceTransparency".as_ptr());
            send(workspace(), sel) as i8 != 0
        }
    }

    extern "C" fn display_changed(_: Object, _: Selector, _: Object) {
        if let Some(app) = APP.get() {
            let _ = app.run_on_main_thread(move || {
                let _ = app.emit_to("office", "display-preferences", reduce_transparency());
            });
        }
    }

    pub fn watch(app: &AppHandle) {
        if APP.set(app.clone()).is_err() {
            return;
        }
        // SAFETY: setup runs on the AppKit thread. The observer's method is void (id, SEL, id).
        // Its owned instance is kept for the application's lifetime.
        unsafe {
            let parent = objc_getClass(c"NSObject".as_ptr());
            let class = objc_allocateClassPair(parent, c"MossbandDisplayObserver".as_ptr(), 0);
            if class.is_null() {
                return;
            }
            let changed = sel_registerName(c"displayChanged:".as_ptr());
            if class_addMethod(
                class,
                changed,
                display_changed as *const c_void,
                c"v@:@".as_ptr(),
            ) as i8
                == 0
            {
                objc_disposeClassPair(class);
                return;
            }
            objc_registerClassPair(class);
            let observer = object(class, c"new");
            let center = object(workspace(), c"notificationCenter");
            let add: unsafe extern "C" fn(Object, Selector, Object, Selector, Object, Object) =
                std::mem::transmute(objc_msgSend as unsafe extern "C" fn());
            add(
                center,
                sel_registerName(c"addObserver:selector:name:object:".as_ptr()),
                observer,
                changed,
                NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification,
                null_mut(),
            );
        }
    }
}
