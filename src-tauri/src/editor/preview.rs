//! Preview files are read through the same checkout and descriptor checks as text.
//! Only the window can ask to open a web link, separately from reading any file.
mod raster;

use super::{file_target, preview_entry, verify_read_path, Root, MAX_BYTES};
use crate::{
    fault::{Code, Fault},
    held_folder::{self, Kind},
};
use std::io::Read;
#[cfg(not(windows))]
use std::process::{Command, Stdio};
use tauri::Url;

#[derive(Clone, Copy)]
enum Format {
    Png,
    Jpeg,
    Gif,
    Webp,
    Svg,
}

fn format(name: &str) -> Option<Format> {
    match name.rsplit_once('.')?.1.to_ascii_lowercase().as_str() {
        "png" => Some(Format::Png),
        "jpg" | "jpeg" => Some(Format::Jpeg),
        "gif" => Some(Format::Gif),
        "webp" => Some(Format::Webp),
        "svg" => Some(Format::Svg),
        _ => None,
    }
}

pub(super) fn listing_limit(name: &str) -> usize {
    match format(name) {
        None | Some(Format::Svg) => MAX_BYTES,
        Some(_) => 8 * 1024 * 1024,
    }
}

/// Decode cost and original size as two little-endian words, then image data.
/// SVG stays untrusted text until the window rebuilds its static drawing.
pub fn image(root: Root<'_>, path: &str) -> Result<Vec<u8>, Fault> {
    read_image(root, path, || {})
}

fn read_image(root: Root<'_>, path: &str, after_read: impl FnOnce()) -> Result<Vec<u8>, Fault> {
    let (parent, name) = file_target(root, path)?;
    let format = format(name).ok_or(Code::FileBlocked)?;
    preview_entry(&parent, name)?;
    let mut file = held_folder::open_file(&parent, name)?;
    let before = held_folder::stat_open(&file)?;
    if before.kind != Kind::File
        || before.links != 1
        || before.identity.0 != held_folder::identity(&parent)?.0
    {
        return Err(Code::FileBlocked.into());
    }
    let limit = if matches!(format, Format::Svg) {
        256 * 1024
    } else {
        listing_limit(name)
    };
    if before.size > limit as u64 {
        return Err(Code::FileTooLarge.into());
    }
    let mut response = vec![0; 8 + before.size as usize];
    file.read_exact(&mut response[8..])?;
    after_read();
    // Directory descriptors can outlive the name under which they were opened.
    verify_read_path(root, path, &before)?;
    let cost = raster::cost(format, &response[8..])?;
    response[..4].copy_from_slice(&cost.to_le_bytes());
    response[4..8].copy_from_slice(&(before.size as u32).to_le_bytes());
    if matches!(format, Format::Png) {
        raster::strip_png_metadata(&mut response, 8);
    }
    Ok(response)
}

fn web_url(input: &str) -> Result<Url, Code> {
    if input.len() > 8192
        || input.contains('\\')
        || input.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(Code::FileBlocked);
    }
    // Avoid accepting malformed URLs that a forgiving parser would repair.
    let (scheme, rest) = input.split_once("://").ok_or(Code::FileBlocked)?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    let url = Url::parse(input).map_err(|_| Code::FileBlocked)?;
    if !scheme.eq_ignore_ascii_case(url.scheme())
        || authority.is_empty()
        || authority.contains('@')
        || !web_scheme(&url)
        || !url.has_host()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(Code::FileBlocked);
    }
    Ok(url)
}

pub fn open_web_link(input: &str) -> Result<(), Fault> {
    let url = web_url(input)?;
    open_browser(&url)
        .then_some(())
        .ok_or_else(|| Code::System.into())
}

fn web_scheme(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
}

#[cfg(not(windows))]
pub(crate) fn open_browser(url: &Url) -> bool {
    #[cfg(target_os = "macos")]
    let opener = "/usr/bin/open";
    #[cfg(target_os = "linux")]
    let opener = "/usr/bin/xdg-open";
    Command::new(opener)
        .arg(url.as_str())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

/// No command interpreter reads the address: the shell hands it to the default browser as it is.
#[cfg(windows)]
pub(crate) fn open_browser(url: &Url) -> bool {
    use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};
    // The shell would also start a program or a file, so nothing but a web address reaches it.
    if !web_scheme(url) {
        return false;
    }
    let wide = |text: &str| text.encode_utf16().chain([0]).collect::<Vec<u16>>();
    let (verb, target) = (wide("open"), wide(url.as_str()));
    // SAFETY: both strings end with a zero and outlive the call. The other pointers may be null.
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            target.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    // Anything up to 32 is an error code.
    result as usize > 32
}

#[cfg(test)]
#[test]
fn only_a_web_address_may_reach_the_shell() {
    let web = |url: &str| web_scheme(&url.parse().unwrap());
    assert!(web("http://example.com/") && web("HTTPS://example.com/"));
    for other in [
        "file:///C:/Windows/notepad.exe",
        "ms-settings:display",
        "mailto:a@b.c",
    ] {
        assert!(!web(other), "{other}");
    }
}

#[cfg(test)]
mod tests;
