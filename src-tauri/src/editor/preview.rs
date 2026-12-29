//! Preview files are read through the same checkout and descriptor checks as text.
//! Only the window can ask to open a web link, separately from reading any file.
mod raster;

use super::{entry_matches, file_target, open_regular, preview_entry, Root, MAX_BYTES};
use crate::fault::{Code, Fault};
use rustix::fs::OFlags;
use std::{
    io::Read,
    os::unix::fs::MetadataExt,
    process::{Command, Stdio},
};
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

/// Four little-endian bytes of decode cost, followed by the file. The window
/// budgets inline images before creating an <img>. SVG stays untrusted text
/// until the window rebuilds it from its supported subset and prices that result.
pub fn image(root: Root<'_>, path: &str) -> Result<Vec<u8>, Fault> {
    read_image(root, path, || {})
}

fn read_image(root: Root<'_>, path: &str, after_read: impl FnOnce()) -> Result<Vec<u8>, Fault> {
    let (parent, name) = file_target(root, path)?;
    let format = format(name).ok_or(Code::FileBlocked)?;
    preview_entry(&parent, name)?;
    let mut file = open_regular(&parent, name, OFlags::RDONLY)?;
    let before = file.metadata()?;
    if !before.is_file() || before.nlink() != 1 || before.dev() != parent.metadata()?.dev() {
        return Err(Code::FileBlocked.into());
    }
    if before.len() > listing_limit(name) as u64 {
        return Err(Code::FileTooLarge.into());
    }
    let mut response = vec![0; 4 + before.len() as usize];
    file.read_exact(&mut response[4..])?;
    after_read();
    // Directory descriptors can outlive the name under which they were opened.
    let (live, name) = file_target(root, path)?;
    if !entry_matches(&live, name, &before) {
        return Err(Code::FileChanged.into());
    }
    let cost = raster::cost(format, &response[4..])?;
    response[..4].copy_from_slice(&cost.to_le_bytes());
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
        || !matches!(url.scheme(), "http" | "https")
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
    Command::new("/usr/bin/open")
        .arg(url.as_str())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .ok()
        .filter(|status| status.success())
        .ok_or(Code::System)?;
    Ok(())
}

#[cfg(test)]
mod tests;
