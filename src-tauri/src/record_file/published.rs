//! How commit 9363521 reads and writes the records. It was the public version when formats got
//! numbers. The types and the code are those of workspace.rs, conversation.rs, record_file.rs and
//! nudge.rs there. They stay as they are: a user can go back to that version at any time.

use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{self, Write},
    path::{Path, PathBuf},
};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Identity {
    device: u64,
    inode: u64,
    created: Option<u128>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Project {
    id: String,
    pub name: String,
    git_dir: PathBuf,
    identity: Identity,
    separate_primary: Option<PathBuf>,
}

pub type Known = BTreeMap<String, serde_json::Value>;

#[derive(Clone, Copy, Debug, PartialEq, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub badge: bool,
    pub alerts: bool,
    pub quiet_until: u64,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            badge: true,
            alerts: false,
            quiet_until: 0,
        }
    }
}

pub fn read<T: DeserializeOwned>(path: &Path) -> io::Result<T> {
    serde_json::from_slice(&fs::read(path)?)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
}

pub fn store(path: &Path, record: &impl Serialize) -> io::Result<()> {
    let data = path.parent().unwrap();
    let mut file = tempfile::NamedTempFile::new_in(data)?;
    file.write_all(&serde_json::to_vec_pretty(record)?)?;
    file.as_file().sync_all()?;
    file.persist(path)?;
    // No public version ran on Windows, where a folder cannot be opened like this.
    if cfg!(unix) {
        File::open(data)?.sync_all()?;
    }
    Ok(())
}

/// The backups of a record by name, oldest first, with what is in them.
pub fn backups(data: &Path, stem: &str) -> Vec<(String, Vec<u8>)> {
    let mut found: Vec<_> = names(data, &format!("{stem}-backup-"))
        .into_iter()
        .map(|name| (name.clone(), fs::read(data.join(name)).unwrap()))
        .collect();
    found.sort();
    found
}

/// What is in the data folder under names that begin so.
pub fn names(data: &Path, prefix: &str) -> Vec<String> {
    fs::read_dir(data)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .filter(|name| name.starts_with(prefix))
        .collect()
}
