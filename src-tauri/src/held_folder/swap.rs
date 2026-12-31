//! Windows has no step that swaps two names, so there the swap is three renames, none of which
//! replaces anything. This is also built for the tests of the other systems.

use super::{rename_new, DISPLACED};
use std::{ffi::OsStr, fs::File, io};

#[cfg(test)]
type AfterStep = Box<dyn FnMut(u8) -> io::Result<()>>;

#[cfg(test)]
thread_local! {
    /// Runs after the first and the second rename of this thread's swaps. An error stops the swap
    /// there and then, as the end of the process would.
    pub static AFTER_STEP: std::cell::RefCell<Option<AfterStep>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
fn after_step(step: u8) -> io::Result<()> {
    AFTER_STEP.with_borrow_mut(|after| after.as_mut().map_or(Ok(()), |after| after(step)))
}

pub fn in_steps(
    stage: &File,
    staged: &OsStr,
    parent: &File,
    name: &OsStr,
) -> Result<(), crate::fault::Fault> {
    // Fails with nothing changed when another program does not let go of the file.
    rename_new(parent, name, stage, DISPLACED)?;
    #[cfg(test)]
    after_step(1)?;
    if let Err(error) = rename_new(stage, staged, parent, name) {
        // What has the name now belongs to somebody else and stays. Otherwise the old file
        // goes back, and where even that fails, `settle_swap` tries again later.
        if error.kind() != io::ErrorKind::AlreadyExists {
            let _ = rename_new(stage, DISPLACED, parent, name);
        }
        return Err(error.into());
    }
    #[cfg(test)]
    after_step(2)?;
    rename_new(stage, DISPLACED, stage, staged)?;
    Ok(())
}
