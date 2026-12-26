use std::ffi::{c_char, c_void};

pub type Object = *mut c_void;
pub type Selector = *mut c_void;

#[cfg(target_arch = "aarch64")]
pub type Bool = bool;
#[cfg(not(target_arch = "aarch64"))]
pub type Bool = i8;

#[link(name = "objc")]
extern "C" {
    pub fn objc_getClass(name: *const c_char) -> Object;
    pub fn sel_registerName(name: *const c_char) -> Selector;
    pub fn class_addMethod(
        class: Object,
        name: Selector,
        implementation: *const c_void,
        encoding: *const c_char,
    ) -> Bool;
}
