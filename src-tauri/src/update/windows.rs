//! Updating on Windows runs the installer of the new version over the app. That is only right for
//! an app our installer put there. The installer is not signed by Windows, so it is checked against
//! the updater key, in the very file that is started.
use super::{
    shared::{disk_error, hold_verified, install_ready},
    Failure,
};
use std::{
    ffi::OsString,
    fs,
    io::Write,
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::{Path, PathBuf},
    process::{Command, Stdio},
};
use tauri::{AppHandle, Manager};
use tauri_plugin_updater::Update;
use windows_sys::Win32::{
    Foundation::{ERROR_SUCCESS, INVALID_HANDLE_VALUE},
    System::{
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
            TH32CS_SNAPPROCESS,
        },
        Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_SZ},
        Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION},
    },
};

pub(super) fn ready(app: &AppHandle) -> Result<(), Failure> {
    let recorded = recorded_folder(&app.package_info().name).ok_or(Failure::MoveApp)?;
    let program = tauri::process::current_binary(&app.env()).map_err(|_| Failure::MoveApp)?;
    let running = program.parent().ok_or(Failure::MoveApp)?;
    same_path(&recorded, running)
        .then_some(())
        .ok_or(Failure::MoveApp)
}

/// Where the uninstall record says our installer put the app. The installer updates that folder.
fn recorded_folder(name: &str) -> Option<PathBuf> {
    let wide = |text: &str| {
        std::ffi::OsStr::new(text)
            .encode_wide()
            .chain([0])
            .collect::<Vec<u16>>()
    };
    let key = wide(&format!(
        "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{name}"
    ));
    let value = wide("InstallLocation");
    let mut text = vec![0u16; 32_768];
    let mut size = (text.len() * 2) as u32;
    // SAFETY: the names end with zero, and `size` is the size of `text` in bytes.
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            key.as_ptr(),
            value.as_ptr(),
            RRF_RT_REG_SZ,
            std::ptr::null_mut(),
            text.as_mut_ptr().cast(),
            &mut size,
        )
    };
    if status != ERROR_SUCCESS {
        return None;
    }
    text.truncate((size as usize / 2).saturating_sub(1));
    // The installer writes the folder in quotes.
    let quote = u16::from(b'"');
    let text = text.strip_prefix(&[quote]).unwrap_or(&text);
    let text = text.strip_suffix(&[quote]).unwrap_or(text);
    (!text.is_empty()).then(|| PathBuf::from(OsString::from_wide(text)))
}

fn same_path(one: &Path, other: &Path) -> bool {
    match (fs::canonicalize(one), fs::canonicalize(other)) {
        (Ok(one), Ok(other)) => one == other,
        _ => false,
    }
}

/// Whether a process other than this one runs `program`. The helpers that finish a pull or a
/// commit do, and the installer would end them half way. When the processes cannot be read, one
/// may be running.
fn runs_elsewhere(program: &Path) -> bool {
    let Some(name) = program.file_name() else {
        return true;
    };
    // SAFETY: a snapshot of the processes takes no pointers.
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snapshot == INVALID_HANDLE_VALUE {
        return true;
    }
    // SAFETY: the handle is new and owned only here.
    let snapshot = unsafe { OwnedHandle::from_raw_handle(snapshot) };
    let mut entry = PROCESSENTRY32W {
        dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    // SAFETY: the snapshot is open and `entry` says its own size.
    let mut found = unsafe { Process32FirstW(snapshot.as_raw_handle(), &mut entry) };
    if found == 0 {
        return true;
    }
    while found != 0 {
        let end = entry.szExeFile.iter().position(|&unit| unit == 0);
        let file = OsString::from_wide(&entry.szExeFile[..end.unwrap_or(entry.szExeFile.len())]);
        if entry.th32ProcessID != std::process::id()
            && file.eq_ignore_ascii_case(name)
            && runs(entry.th32ProcessID, program)
        {
            return true;
        }
        // SAFETY: as above.
        found = unsafe { Process32NextW(snapshot.as_raw_handle(), &mut entry) };
    }
    false
}

fn runs(process: u32, program: &Path) -> bool {
    // SAFETY: asking for a process takes no pointers.
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, process) };
    // Gone already, or another account's, which the installer of this account cannot end.
    if handle.is_null() {
        return false;
    }
    // SAFETY: the handle is new and owned only here.
    let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
    let mut text = vec![0u16; 32_768];
    let mut length = text.len() as u32;
    // SAFETY: `length` is the size of `text` in characters.
    let read = unsafe {
        QueryFullProcessImageNameW(handle.as_raw_handle(), 0, text.as_mut_ptr(), &mut length)
    };
    read == 0
        || same_path(
            Path::new(&OsString::from_wide(&text[..length as usize])),
            program,
        )
}

/// `/P` shows progress without questions. `/UPDATE` keeps shortcuts and data. Only `/R` starts
/// the app again.
fn installer_arguments(relaunch: bool) -> &'static [&'static str] {
    if relaunch {
        &["/P", "/UPDATE", "/R"]
    } else {
        &["/P", "/UPDATE"]
    }
}

/// Starts the installer of the downloaded version. `before_start` ends the sessions; it runs once
/// the installer is on disk and checked, so that only starting it can fail afterwards. The caller
/// leaves at once: the installer closes an app that is still running.
///
/// Called only after the existing quit approval has stopped new sessions from starting.
pub fn install(
    app: &AppHandle,
    relaunch: bool,
    before_start: impl FnOnce(),
) -> Result<(), Failure> {
    install_ready(app, |update, bytes| {
        ready(app)?;
        let (folder, file) = save(app, update, bytes)?;
        let held = hold_verified(&file, update)?;
        let program = tauri::process::current_binary(&app.env()).map_err(|_| Failure::MoveApp)?;
        if runs_elsewhere(&program) {
            return Err(Failure::Busy);
        }
        before_start();
        Command::new(&file)
            .args(installer_arguments(relaunch))
            .current_dir(folder.path())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| Failure::Install)?;
        // The installer runs from this folder after the app has gone. The next update removes it.
        let _ = folder.keep();
        std::mem::forget(held);
        Ok(())
    })
}

/// A new folder of this account, with nothing in it that the installer could load.
fn save(
    app: &AppHandle,
    update: &Update,
    bytes: &[u8],
) -> Result<(tempfile::TempDir, PathBuf), Failure> {
    let parent = app
        .path()
        .app_local_data_dir()
        .map_err(|_| Failure::Install)?
        .join("update-installer");
    // What earlier updates left. One that still runs cannot be removed and stays.
    let _ = fs::remove_dir_all(&parent);
    fs::create_dir_all(&parent).map_err(|error| disk_error(&error))?;
    let folder = tempfile::tempdir_in(&parent).map_err(|error| disk_error(&error))?;
    let file = folder
        .path()
        .join(format!("Mossband-{}-setup.exe", update.version));
    fs::File::create_new(&file)
        .and_then(|mut saved| {
            saved.write_all(bytes)?;
            saved.sync_all()
        })
        .map_err(|error| disk_error(&error))?;
    Ok((folder, file))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sees_a_running_copy_of_this_program_only() {
        let installed = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let shell = std::env::var_os("ComSpec").unwrap();
        let program = installed.path().join("Mossband.exe");
        let namesake = elsewhere.path().join("Mossband.exe");
        fs::copy(&shell, &program).unwrap();
        fs::copy(&shell, &namesake).unwrap();
        assert!(!runs_elsewhere(&program));
        // It waits for commands until its input closes.
        let mut child = Command::new(&program)
            .args(["/d", "/q"])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        assert!(runs_elsewhere(&program));
        assert!(!runs_elsewhere(&namesake));
        child.kill().unwrap();
        child.wait().unwrap();
        assert!(!runs_elsewhere(&program));
    }

    #[test]
    fn starts_again_only_when_asked() {
        assert!(installer_arguments(true).contains(&"/R"));
        assert!(!installer_arguments(false).contains(&"/R"));
        assert!(installer_arguments(false).contains(&"/UPDATE"));
    }

    #[test]
    fn only_the_recorded_folder_is_updated() {
        let directory = tempfile::tempdir().unwrap();
        let installed = directory.path().join("Installed");
        let copy = directory.path().join("Copy");
        fs::create_dir(&installed).unwrap();
        fs::create_dir(&copy).unwrap();
        assert!(same_path(&installed, &installed));
        assert!(!same_path(&installed, &copy));
        assert!(!same_path(&directory.path().join("Missing"), &installed));
        assert_eq!(
            recorded_folder("Mossband test that was never installed"),
            None
        );
    }
}
