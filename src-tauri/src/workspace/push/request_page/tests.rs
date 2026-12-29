use super::*;
use crate::workspace::tests::fixture_git;

fn literal_ssh(host: &str, _: Option<&str>, port: Option<u16>) -> Option<(String, u16)> {
    Some((host.to_ascii_lowercase(), port.unwrap_or(22)))
}

#[test]
fn request_page_uses_only_host_repository_and_encoded_branches() {
    let github = "https://github.com/owner/repo/compare/trunk...feature%2Fa%23b?quick_pull=1";
    let gitlab = "https://gitlab.com/group/nested/repo/-/merge_requests/new?merge_request%5Bsource_branch%5D=feature%2Fa%23b";
    let cases = [
        ("https://github.com/owner/repo.git", Some(github)),
        (
            "https://login:secret@GitHub.COM:443/owner/repo.git/",
            Some(github),
        ),
        ("git@github.com:owner/repo.git", Some(github)),
        ("ssh://git@github.com:22/owner/repo", Some(github)),
        ("ssh://git@ssh.github.com:443/owner/repo", Some(github)),
        ("https://gitlab.com/group/nested/repo.git", Some(gitlab)),
        ("git@gitlab.com:group/nested/repo.git", Some(gitlab)),
        (
            "ssh://git@altssh.gitlab.com:443/group/nested/repo",
            Some(gitlab),
        ),
        ("https://gitlab.com:443/group/nested/repo", Some(gitlab)),
        ("http://github.com/owner/repo", None),
        ("https://github.com:444/owner/repo", None),
        ("ssh://git@github.com:443/owner/repo", None),
        ("ssh://git@github.com:65536/owner/repo", None),
        ("git@github.com:22/owner/repo", None),
        ("https://github.com.example.test/owner/repo", None),
        ("https://github.com@other.test/owner/repo", None),
        ("https://fake@github.com@other.test/owner/repo", None),
        ("https://github.com./owner/repo", None),
        ("https://%67ithub.com/owner/repo", None),
        ("https://githuｂ.com/owner/repo", None),
        ("https://github.com\\@other.test/owner/repo", None),
        ("https://github.com/owner/../another/repo", None),
        ("https://github.com/owner/%2e%2e", None),
        ("https://github.com//owner/repo", None),
        ("https://github.com/owner/repo/extra", None),
        ("https://gitlab.com/group/-/settings", None),
        ("https://gitlab.com/group/nested%2Frepo", None),
        ("https://gitlab.com/group/repo?token=secret", None),
        ("https://github.com/owner/repo#secret", None),
        ("https://github.com/owner/repo\n", None),
        ("ssh://git%40foo@github.com/owner/repo", None),
        ("ssh://-oProxyCommand@github.com/owner/repo", None),
        ("git@-oProxyCommand:owner/repo", None),
        ("ext::https://github.com/owner/repo", None),
        ("/git/github.com/owner/repo", None),
    ];
    for (remote, expected) in cases {
        assert_eq!(
            page(remote, "feature/a#b", "trunk", literal_ssh)
                .as_ref()
                .map(Url::as_str),
            expected,
            "{remote}"
        );
    }
}

#[test]
fn request_page_treats_branch_characters_as_data() {
    let cases = [
        ("feature/a", "feature%2Fa", "feature%2Fa"),
        ("name space", "name%20space", "name+space"),
        ("q?#%", "q%3F%23%25", "q%3F%23%25"),
        ("%2F", "%252F", "%252F"),
        ("é", "%C3%A9", "%C3%A9"),
        ("-option", "-option", "-option"),
        ("with&x=1", "with&x=1", "with%26x%3D1"),
    ];
    for (branch, path, query) in cases {
        for (remote, expected) in [
            (
                "https://github.com/owner/repo",
                format!("https://github.com/owner/repo/compare/base%2Fhere...{path}?quick_pull=1"),
            ),
            (
                "https://gitlab.com/group/repo",
                format!("https://gitlab.com/group/repo/-/merge_requests/new?merge_request%5Bsource_branch%5D={query}"),
            ),
        ] {
            assert_eq!(
                page(remote, branch, "base/here", literal_ssh).unwrap().as_str(),
                expected
            );
        }
    }
    for branch in ["", "trunk", "a...b", "owner:branch", "a//b", "a\nb", "a\\b"] {
        assert!(page(
            "https://github.com/owner/repo",
            branch,
            "trunk",
            literal_ssh
        )
        .is_none());
    }
}

#[cfg(target_os = "macos")]
#[test]
fn request_page_resolves_openssh_aliases_and_uses_the_effective_port() {
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("ssh_config");
    std::fs::write(
        &config,
        "Host forest_work\n  HostName ssh.github.com\n  Port 443\n  User git\n\
         Host github.com\n  HostName git.example.test\n",
    )
    .unwrap();
    let resolve = |host: &str, user: Option<&str>, port| {
        ssh_endpoint(&Job::default(), host, user, port, Some(&config))
    };
    assert_eq!(
        page("git@forest_work:group/repo.git", "topic", "trunk", resolve)
            .unwrap()
            .host_str(),
        Some("github.com")
    );
    assert!(page("ssh://forest_work:22/group/repo", "topic", "trunk", resolve).is_none());
    assert!(page("git@github.com:group/repo.git", "topic", "trunk", resolve).is_none());
}

#[cfg(target_os = "macos")]
#[test]
fn ssh_config_lookup_cannot_launch_a_match_command() {
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("ssh_config");
    let marker = dir.path().join("command-ran");
    std::fs::write(
        &config,
        format!(
            r#"Match exec "/usr/bin/touch {}"
  HostName gitlab.com
"#,
            marker.display()
        ),
    )
    .unwrap();
    assert!(ssh_endpoint(&Job::default(), "github.com", None, None, Some(&config)).is_none());
    assert!(!marker.exists());
}

#[test]
fn request_page_follows_git_upstream_and_its_fetch_rewrite() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path();
    let git = |args: &[&str]| fixture_git(repo, args);
    git(&["init", "-b", "trunk"]);
    git(&["commit", "--allow-empty", "-m", "first"]);
    git(&["remote", "add", "origin", "https://github.com/parent/repo"]);
    git(&["remote", "add", "fork", "forge:fork/repo.git"]);
    git(&["config", "url.https://github.com/.insteadOf", "forge:"]);
    git(&[
        "remote",
        "set-url",
        "--push",
        "fork",
        "https://gitlab.com/other/repo",
    ]);
    git(&["config", "remote.pushDefault", "origin"]);
    git(&["update-ref", "refs/remotes/fork/trunk", "HEAD"]);
    git(&[
        "symbolic-ref",
        "refs/remotes/fork/HEAD",
        "refs/remotes/fork/trunk",
    ]);
    git(&["branch", "--set-upstream-to=fork/trunk", "trunk"]);
    assert!(upstream(repo).is_none(), "the remote default branch");
    git(&["switch", "-c", "local"]);
    assert!(upstream(repo).is_none(), "no upstream");
    git(&["update-ref", "refs/remotes/fork/-é/%#review", "HEAD"]);
    git(&["branch", "--set-upstream-to=fork/-é/%#review"]);
    assert_eq!(
        upstream(repo).as_deref(),
        Some("https://github.com/fork/repo/compare/trunk...-%C3%A9%2F%25%23review?quick_pull=1")
    );
    git(&[
        "remote",
        "set-url",
        "--add",
        "fork",
        "https://github.com/other/repo",
    ]);
    assert!(upstream(repo).is_none(), "ambiguous fetch URLs");
    git(&[
        "remote",
        "set-url",
        "--delete",
        "fork",
        "https://github.com/other/repo",
    ]);
    git(&["symbolic-ref", "--delete", "refs/remotes/fork/HEAD"]);
    assert!(upstream(repo).is_none(), "the remote default is unknown");
    git(&["switch", "--detach"]);
    assert!(upstream(repo).is_none(), "detached");
}
