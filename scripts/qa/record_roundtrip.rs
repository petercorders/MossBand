//! Steps of record_roundtrip.sh, which puts this file into the sources of the public version and of
//! this one. Both have the names used here.

use super::*;
use crate::{
    conversation::{number, Conversations, Talk, Thread},
    workspace::{Known, Workspace},
};

fn at(name: &str) -> PathBuf {
    std::env::var_os(name).unwrap().into()
}

fn thread(visit: usize) -> Thread {
    // Each begins one millisecond after the one before it.
    Thread::parse(&format!("00000000-{:04x}-7000-8000-000000000001", visit + 5)).unwrap()
}

fn registered(workspace: &Workspace) -> Vec<String> {
    let snapshot = workspace.snapshot(true).unwrap();
    assert!(snapshot.warnings.is_empty());
    assert_eq!(snapshot.rooms.len(), snapshot.projects.len());
    snapshot.projects.into_iter().map(|one| one.name).collect()
}

/// Finds what every visit before it left, whichever version made it, and leaves something itself.
#[test]
#[ignore]
fn visit() {
    let (data, repos) = (at("DATA"), at("REPOS"));
    let visit: usize = std::env::var("VISIT").unwrap().parse().unwrap();
    let workspace = Workspace::new(data.clone(), Known::default());
    let settings = data.join("notifications.json");
    let expected: Vec<_> = (0..visit).map(|one| format!("repo-{one}")).collect();
    assert_eq!(registered(&workspace), expected);
    for one in 0..visit {
        let known = Conversations::default().of(&data, &format!("tree-{one}"));
        assert_eq!(known, Ok(Some(thread(one))));
    }
    assert_eq!(saved(&settings).unwrap().quiet_until, visit as u64);

    let repo = repos.join(format!("repo-{visit}"));
    workspace.register(&repo).unwrap();
    assert_eq!(registered(&workspace).len(), visit + 1);
    let key = format!("tree-{visit}");
    let folder = number(repo.to_str().unwrap());
    let all = Conversations::default();
    all.follow(&data, key.clone(), &repo, Some(1)).heard(Talk {
        thread: thread(visit),
        folder,
        born: Some(folder),
        parent: None,
        side: false,
    });
    assert_eq!(all.of(&data, &key), Ok(Some(thread(visit))));
    let mut state = State::new(Some(settings.clone()), saved(&settings).unwrap());
    let next = Settings {
        quiet_until: visit as u64 + 1,
        ..state.settings
    };
    state.store(next).unwrap();
}

/// On a volume that cannot take a save, the list stays as it was and is still read.
#[test]
#[ignore]
fn refused() {
    let (data, repos) = (at("DATA"), at("REPOS"));
    let workspace = Workspace::new(data.clone(), Known::default());
    let names = || {
        let mut names: Vec<_> = fs::read_dir(&data)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        names.sort();
        names
    };
    let before = (fs::read(data.join("projects.json")).unwrap(), names());
    let listed = registered(&workspace);
    let error = workspace.register(&repos.join("repo-9")).unwrap_err();
    assert_eq!(error.code, Code::Storage);
    println!("{}", serde_json::to_string(&error).unwrap());
    let after = (fs::read(data.join("projects.json")).unwrap(), names());
    assert_eq!(after, before);
    assert_eq!(registered(&workspace), listed);
}
