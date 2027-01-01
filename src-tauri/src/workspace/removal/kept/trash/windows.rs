//! The Recycle Bin, through `IFileOperation`. Where the shell cannot recycle (no bin on the drive,
//! the bin turned off, too big for it) it would delete for good. It asks first, and is told no.
//!
//! `windows-sys` has no COM interfaces, so the few methods used are called through their tables.

use super::goes_to_the_bin;
use std::{
    cell::Cell, ffi::c_void, io, os::windows::ffi::OsStrExt, path::Path, ptr, thread::scope,
};
use windows_sys::core::{GUID, HRESULT, PCWSTR};

const E_ABORT: HRESULT = 0x8000_4004_u32 as HRESULT;
const E_NOINTERFACE: HRESULT = 0x8000_4002_u32 as HRESULT;

const UNKNOWN: GUID = GUID::from_u128(0x00000000_0000_0000_c000_000000000046);
const FILE_OPERATION: GUID = GUID::from_u128(0x3ad05575_8857_4850_9277_11b85bdb8e09);
const I_FILE_OPERATION: GUID = GUID::from_u128(0x947aab5f_0a5c_4c13_b4d6_4bf7836fc9f8);
const I_PROGRESS_SINK: GUID = GUID::from_u128(0x04b0f1a7_9490_44bc_96e1_4296a31252e2);
const I_SHELL_ITEM: GUID = GUID::from_u128(0x43826d1e_e718_42ee_bc55_a1e261c37bfe);

/// No window of any kind, undo, recycle, and stop at the first failure.
const FLAGS: u32 = 0x0614 | 0x0040 | 0x0008_0000 | 0x0010_0000 | 0x2000_0000;

// Places in the tables. The first three are those of every COM object.
const RELEASE: usize = 2;
const SET_OPERATION_FLAGS: usize = 5;
const DELETE_ITEM: usize = 18;
const PERFORM_OPERATIONS: usize = 21;

#[link(name = "ole32")]
extern "system" {
    fn CoInitializeEx(reserved: *const c_void, how: u32) -> HRESULT;
    fn CoUninitialize();
    fn CoCreateInstance(
        class: *const GUID,
        outer: *mut c_void,
        context: u32,
        interface: *const GUID,
        made: *mut *mut c_void,
    ) -> HRESULT;
}

#[link(name = "shell32")]
extern "system" {
    fn SHCreateItemFromParsingName(
        name: PCWSTR,
        context: *mut c_void,
        interface: *const GUID,
        made: *mut *mut c_void,
    ) -> HRESULT;
}

fn done(result: HRESULT) -> io::Result<()> {
    if result < 0 {
        return Err(io::Error::from_raw_os_error(result));
    }
    Ok(())
}

/// A COM object that is released when dropped.
struct Object(*mut c_void);

impl Object {
    /// # Safety
    /// `F` must be the type of the method at `place` of this object's interface.
    unsafe fn method<F: Copy>(&self, place: usize) -> F {
        let table = *self.0.cast::<*const *const c_void>();
        std::mem::transmute_copy(&*table.add(place))
    }
}

impl Drop for Object {
    fn drop(&mut self) {
        // SAFETY: every interface has Release there, and this holds one reference.
        unsafe {
            let release: unsafe extern "system" fn(*mut c_void) -> u32 = self.method(RELEASE);
            release(self.0);
        }
    }
}

struct Apartment;

impl Apartment {
    fn enter() -> io::Result<Self> {
        // Single threaded, as the shell needs, and without DDE.
        // SAFETY: the reserved pointer is null.
        done(unsafe { CoInitializeEx(ptr::null(), 0x2 | 0x4) })?;
        Ok(Self)
    }
}

impl Drop for Apartment {
    fn drop(&mut self) {
        // SAFETY: entered on this thread.
        unsafe { CoUninitialize() }
    }
}

/// Moves what is at `path` to the Recycle Bin. A junction goes as itself, never what it leads to.
/// `Ok(true)` when the bin would not take it, and it was left. After any other answer the caller
/// still has to look whether it is gone.
pub(super) fn recycle(path: &Path) -> io::Result<bool> {
    // A thread of its own: the caller's may already be in another kind of apartment.
    scope(|scope| {
        scope
            .spawn(|| delete(path))
            .join()
            .unwrap_or_else(|_| Err(io::Error::other("the shell call failed")))
    })
}

fn delete(path: &Path) -> io::Result<bool> {
    let name: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    // Dropped last to first: the objects before the apartment, the sink after the operation.
    let _apartment = Apartment::enter()?;
    let sink = Sink {
        table: &TABLE,
        refused: Cell::new(false),
    };
    let mut item = ptr::null_mut();
    // SAFETY: the name ends in zero, and the other pointers are to what they say.
    done(unsafe {
        SHCreateItemFromParsingName(name.as_ptr(), ptr::null_mut(), &I_SHELL_ITEM, &mut item)
    })?;
    let item = Object(item);
    let mut operation = ptr::null_mut();
    // SAFETY: as above. 0x17 is every context.
    done(unsafe {
        CoCreateInstance(
            &FILE_OPERATION,
            ptr::null_mut(),
            0x17,
            &I_FILE_OPERATION,
            &mut operation,
        )
    })?;
    let operation = Object(operation);
    // SAFETY: the types are those of these methods of IFileOperation, and the sink outlives it.
    let performed = unsafe {
        let flags: unsafe extern "system" fn(*mut c_void, u32) -> HRESULT =
            operation.method(SET_OPERATION_FLAGS);
        done(flags(operation.0, FLAGS))?;
        let delete_item: unsafe extern "system" fn(
            *mut c_void,
            *mut c_void,
            *const c_void,
        ) -> HRESULT = operation.method(DELETE_ITEM);
        done(delete_item(
            operation.0,
            item.0,
            ptr::from_ref(&sink).cast(),
        ))?;
        let perform: unsafe extern "system" fn(*mut c_void) -> HRESULT =
            operation.method(PERFORM_OPERATIONS);
        done(perform(operation.0))
    };
    if sink.refused.get() {
        return Ok(true);
    }
    performed.map(|()| false)
}

/// An `IFileOperationProgressSink` that lives on the stack of `delete`.
#[repr(C)]
#[allow(dead_code)] // Read by the shell.
struct Sink {
    table: &'static Table,
    refused: Cell<bool>,
}

type This = *const Sink;
type Item = *mut c_void;

#[repr(C)]
#[allow(dead_code)] // Read by the shell.
struct Table {
    query_interface: unsafe extern "system" fn(This, *const GUID, *mut This) -> HRESULT,
    add_ref: unsafe extern "system" fn(This) -> u32,
    release: unsafe extern "system" fn(This) -> u32,
    start: unsafe extern "system" fn(This) -> HRESULT,
    finish: unsafe extern "system" fn(This, HRESULT) -> HRESULT,
    pre_rename: unsafe extern "system" fn(This, u32, Item, PCWSTR) -> HRESULT,
    post_rename: unsafe extern "system" fn(This, u32, Item, PCWSTR, HRESULT, Item) -> HRESULT,
    pre_move: unsafe extern "system" fn(This, u32, Item, Item, PCWSTR) -> HRESULT,
    post_move: unsafe extern "system" fn(This, u32, Item, Item, PCWSTR, HRESULT, Item) -> HRESULT,
    pre_copy: unsafe extern "system" fn(This, u32, Item, Item, PCWSTR) -> HRESULT,
    post_copy: unsafe extern "system" fn(This, u32, Item, Item, PCWSTR, HRESULT, Item) -> HRESULT,
    pre_delete: unsafe extern "system" fn(This, u32, Item) -> HRESULT,
    post_delete: unsafe extern "system" fn(This, u32, Item, HRESULT, Item) -> HRESULT,
    pre_new: unsafe extern "system" fn(This, u32, Item, PCWSTR) -> HRESULT,
    post_new:
        unsafe extern "system" fn(This, u32, Item, PCWSTR, PCWSTR, u32, HRESULT, Item) -> HRESULT,
    update: unsafe extern "system" fn(This, u32, u32) -> HRESULT,
    reset: unsafe extern "system" fn(This) -> HRESULT,
    pause: unsafe extern "system" fn(This) -> HRESULT,
    resume: unsafe extern "system" fn(This) -> HRESULT,
}

static TABLE: Table = Table {
    query_interface,
    add_ref: counted,
    release: counted,
    start: nothing,
    finish,
    pre_rename,
    post_rename,
    pre_move,
    post_move: post_transfer,
    pre_copy: pre_move,
    post_copy: post_transfer,
    pre_delete,
    post_delete,
    pre_new: pre_rename,
    post_new,
    update,
    reset: nothing,
    pause: nothing,
    resume: nothing,
};

unsafe extern "system" fn query_interface(
    this: This,
    wanted: *const GUID,
    found: *mut This,
) -> HRESULT {
    let is = |id: GUID| {
        let wanted = &*wanted;
        (wanted.data1, wanted.data2, wanted.data3, wanted.data4)
            == (id.data1, id.data2, id.data3, id.data4)
    };
    if is(UNKNOWN) || is(I_PROGRESS_SINK) {
        *found = this;
        return 0;
    }
    *found = ptr::null();
    E_NOINTERFACE
}

/// Not counted: it is on the stack of the one call that uses it.
unsafe extern "system" fn counted(_: This) -> u32 {
    1
}

unsafe extern "system" fn pre_delete(this: This, flags: u32, _: Item) -> HRESULT {
    if goes_to_the_bin(flags) {
        return 0;
    }
    (*this).refused.set(true);
    E_ABORT
}

unsafe extern "system" fn nothing(_: This) -> HRESULT {
    0
}
unsafe extern "system" fn finish(_: This, _: HRESULT) -> HRESULT {
    0
}
unsafe extern "system" fn pre_rename(_: This, _: u32, _: Item, _: PCWSTR) -> HRESULT {
    0
}
unsafe extern "system" fn post_rename(
    _: This,
    _: u32,
    _: Item,
    _: PCWSTR,
    _: HRESULT,
    _: Item,
) -> HRESULT {
    0
}
unsafe extern "system" fn pre_move(_: This, _: u32, _: Item, _: Item, _: PCWSTR) -> HRESULT {
    0
}
unsafe extern "system" fn post_transfer(
    _: This,
    _: u32,
    _: Item,
    _: Item,
    _: PCWSTR,
    _: HRESULT,
    _: Item,
) -> HRESULT {
    0
}
unsafe extern "system" fn post_delete(_: This, _: u32, _: Item, _: HRESULT, _: Item) -> HRESULT {
    0
}
unsafe extern "system" fn post_new(
    _: This,
    _: u32,
    _: Item,
    _: PCWSTR,
    _: PCWSTR,
    _: u32,
    _: HRESULT,
    _: Item,
) -> HRESULT {
    0
}
unsafe extern "system" fn update(_: This, _: u32, _: u32) -> HRESULT {
    0
}

/// These really use the Recycle Bin of the machine that runs them.
#[cfg(test)]
mod tests {
    use super::recycle;
    use std::{
        fs::{self, OpenOptions},
        os::windows::fs::OpenOptionsExt,
        path::{Path, PathBuf},
        process::Command,
    };

    fn folder_with_a_file(parent: &Path, name: &str) -> PathBuf {
        let folder = parent.join(name);
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("file"), "kept").unwrap();
        folder
    }

    #[test]
    fn a_junction_is_recycled_without_what_it_leads_to() {
        let scratch = tempfile::tempdir().unwrap();
        let outside = folder_with_a_file(scratch.path(), "outside");
        let tree = folder_with_a_file(scratch.path(), "tree");
        let made = Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .arg(tree.join("link"))
            .arg(&outside)
            .status()
            .unwrap();
        assert!(made.success());

        assert!(!recycle(&tree).unwrap());

        assert!(!tree.exists());
        assert_eq!(fs::read_to_string(outside.join("file")).unwrap(), "kept");
    }

    #[test]
    fn a_folder_the_bin_cannot_take_is_left() {
        let scratch = tempfile::tempdir().unwrap();
        let tree = folder_with_a_file(scratch.path(), "tree");
        // A network path has no Recycle Bin, also when it leads to this machine.
        let local = tree.to_str().unwrap();
        let shared = PathBuf::from(format!(r"\\localhost\{}${}", &local[..1], &local[2..]));
        assert!(shared.is_dir(), "no administrative share to test with");

        assert!(recycle(&shared).unwrap());

        assert_eq!(fs::read_to_string(tree.join("file")).unwrap(), "kept");
    }

    #[test]
    fn a_folder_with_an_open_file_is_left() {
        let scratch = tempfile::tempdir().unwrap();
        let tree = folder_with_a_file(scratch.path(), "tree");
        let held = OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(tree.join("file"))
            .unwrap();

        // Whether it answers with an error or not, nothing may be gone.
        let _ = recycle(&tree);

        drop(held);
        assert_eq!(fs::read_to_string(tree.join("file")).unwrap(), "kept");
    }
}
