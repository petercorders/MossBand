use std::path::PathBuf;

pub fn path() -> Option<PathBuf> {
    let path = PathBuf::from("/usr/bin/git");
    path.is_file().then_some(path)
}
