use serde::de::DeserializeOwned;
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read},
    os::unix::fs::OpenOptionsExt,
    path::Path,
};

pub fn read<T: Default + DeserializeOwned>(path: &Path) -> io::Result<T> {
    const LIMIT: u64 = 16 * 1024 * 1024;
    let file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
    {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(T::default()),
        Err(error) => return Err(error),
    };
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.len() > LIMIT {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid record file",
        ));
    }
    let mut bytes = Vec::new();
    file.take(LIMIT + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > LIMIT {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "record file reached its size limit",
        ));
    }
    serde_json::from_slice(&bytes)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
}

/// Keep the exact record under a private name before allowing a new file to replace it.
pub fn preserve(data: &Path, name: &str, prefix: &str) -> io::Result<()> {
    let original = data.join(name);
    if !fs::symlink_metadata(&original)?.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "record is not a regular file",
        ));
    }
    let saved = tempfile::Builder::new().prefix(prefix).tempdir_in(data)?;
    fs::hard_link(original, saved.path().join(name))?;
    File::open(saved.path())?.sync_all()?;
    File::open(data)?.sync_all()?;
    let _ = saved.keep();
    Ok(())
}
