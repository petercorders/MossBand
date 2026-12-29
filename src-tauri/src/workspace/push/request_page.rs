//! Resolve Git's effective remote locally and build a browser URL from its repository path.
use super::{local_optional, process::Job, LOCAL};
use std::{path::Path, process::Command};
use tauri::Url;

pub(in crate::workspace) fn upstream(cwd: &Path) -> Option<String> {
    let job = Job::default();
    let head = local_optional(&job, cwd, &["symbolic-ref", "--quiet", "HEAD"]).ok()??;
    let local_branch = head.strip_prefix("refs/heads/")?;
    let tracking = local_optional(
        &job,
        cwd,
        &[
            "for-each-ref",
            "--count=1",
            "--format=%(refname)%00%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)",
            "--",
            &head,
        ],
    )
    .ok()??;
    let mut parts = tracking.split('\0');
    if parts.next()? != head {
        return None;
    }
    let track = parts.next()?;
    let remote = parts.next()?;
    let branch = parts.next()?.strip_prefix("refs/heads/")?;
    if remote.is_empty() || remote == "." || remote.chars().any(char::is_control) {
        return None;
    }
    let prefix = format!("refs/remotes/{remote}/");
    if !track.starts_with(&prefix) {
        return None;
    }
    local_optional(&job, cwd, &["show-ref", "--verify", "--hash", track]).ok()??;
    // This mapping gives the locally recorded remote HEAD the same namespace as the
    // branch advertised by the server. Ambiguous or missing defaults give no link.
    let fetch = local_optional(
        &job,
        cwd,
        &["config", "--get-all", &format!("remote.{remote}.fetch")],
    )
    .ok()??;
    if fetch.strip_prefix('+').unwrap_or(&fetch) != format!("refs/heads/*:{prefix}*") {
        return None;
    }
    let default = local_optional(
        &job,
        cwd,
        &["symbolic-ref", "--quiet", &format!("{prefix}HEAD")],
    )
    .ok()??;
    let default = default.strip_prefix(&prefix)?;
    if local_branch == default {
        return None;
    }
    if local_optional(
        &job,
        cwd,
        &["config", "--get", &format!("remote.{remote}.vcs")],
    )
    .ok()?
    .is_some()
    {
        return None;
    }
    let address = super::local(&job, cwd, &["remote", "get-url", "--all", "--", remote]).ok()?;
    let address = std::str::from_utf8(address.strip_suffix(b"\n")?).ok()?;
    let config = local_optional(&job, cwd, &["config", "--get", "core.sshCommand"]).ok()?;
    let page = build(&job, address, branch, default, config.is_none())?;
    (local_optional(&job, cwd, &["symbolic-ref", "--quiet", "HEAD"]).ok()?? == head)
        .then(|| page.into())
}

pub(super) fn build(
    job: &Job,
    address: &str,
    branch: &str,
    default: &str,
    standard_ssh: bool,
) -> Option<Url> {
    page(address, branch, default, |host, user, port| {
        standard_ssh.then(|| ssh_endpoint(job, host, user, port, None))?
    })
}

fn safe_host(host: &str) -> bool {
    !host.is_empty()
        && host.split('.').all(|label| {
            !label.is_empty()
                && !label.starts_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        })
}

fn ssh_endpoint(
    job: &Job,
    host: &str,
    user: Option<&str>,
    port: Option<u16>,
    config: Option<&Path>,
) -> Option<(String, u16)> {
    // OpenSSH resolves Include, Host and HostName in their configured order. Its
    // configuration reader can also run Match exec, so prohibit forks and networking.
    let mut ssh = Command::new("/usr/bin/sandbox-exec");
    ssh.args([
        "-p",
        "(version 1)(allow default)(deny network*)(deny process-fork)",
        "/usr/bin/ssh",
        "-G",
        "-T",
        "-oCanonicalizeHostname=no",
    ]);
    if let Some(config) = config {
        ssh.arg("-F").arg(config);
    }
    if let Some(user) = user {
        ssh.args(["-l", user]);
    }
    if let Some(port) = port {
        ssh.args(["-p", &port.to_string()]);
    }
    ssh.args(["--", host]);
    let output = job.read_prepared(ssh, LOCAL).ok()?;
    if !output.status.success() {
        return None;
    }
    let text = output.readable().ok()?;
    let mut lines = std::str::from_utf8(&text).ok()?.lines();
    let host = lines
        .clone()
        .find_map(|line| line.strip_prefix("hostname "))?;
    let port = lines.find_map(|line| line.strip_prefix("port "))?;
    Some((host.to_ascii_lowercase(), port.parse().ok()?))
}

fn page(
    address: &str,
    branch: &str,
    default: &str,
    ssh: impl FnOnce(&str, Option<&str>, Option<u16>) -> Option<(String, u16)>,
) -> Option<Url> {
    if address.len() > 8192
        || address.contains(['\\', '?', '#'])
        || address.chars().any(|c| c.is_control() || c.is_whitespace())
        || ![branch, default].iter().all(|name| {
            !name.is_empty()
                && !name.contains([':', '\\'])
                && !name.contains("..")
                && !name.chars().any(char::is_control)
                && name.split('/').all(|part| !matches!(part, "" | "."))
        })
        || branch == default
    {
        return None;
    }
    let (authority, path, is_ssh, scp) = match address.split_once("://") {
        Some((scheme @ ("https" | "ssh"), rest)) => {
            let (authority, path) = rest.split_once('/')?;
            (authority, path, scheme == "ssh", false)
        }
        None => {
            let (authority, path) = address.split_once(':')?;
            (
                authority,
                path.strip_prefix('/').unwrap_or(path),
                true,
                true,
            )
        }
        _ => return None,
    };
    let (user, host_port) = match authority.split_once('@') {
        Some((user, host)) if !user.is_empty() => (Some(user), host),
        Some(_) => return None,
        None => (None, authority),
    };
    let (host, port) = match host_port.split_once(':') {
        Some((host, port)) if !scp && port.bytes().all(|b| b.is_ascii_digit()) => {
            (host, Some(port.parse::<u16>().ok()?))
        }
        Some(_) => return None,
        None => (host_port, None),
    };
    if !safe_host(host) || port == Some(0) {
        return None;
    }
    let mut path = path
        .strip_suffix('/')
        .unwrap_or(path)
        .split('/')
        .collect::<Vec<_>>();
    let repo = path.last_mut()?;
    *repo = repo.strip_suffix(".git").unwrap_or(repo);
    if path.len() < 2
        || path.iter().any(|part| {
            matches!(*part, "" | "." | ".." | "-")
                || !part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        })
    {
        return None;
    }
    let host = if is_ssh {
        if user.is_some_and(|user| {
            user.starts_with('-')
                || !user
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        }) {
            return None;
        }
        let (host, port) = ssh(host, user, port)?;
        match (host.as_str(), port) {
            ("github.com", 22) | ("ssh.github.com", 443) => "github.com",
            ("gitlab.com", 22) | ("altssh.gitlab.com", 443) => "gitlab.com",
            _ => return None,
        }
    } else {
        if !matches!(port, None | Some(443)) {
            return None;
        }
        if host.eq_ignore_ascii_case("github.com") {
            "github.com"
        } else if host.eq_ignore_ascii_case("gitlab.com") {
            "gitlab.com"
        } else {
            return None;
        }
    };
    let mut url = Url::parse(&format!("https://{host}")).ok()?;
    url.path_segments_mut().ok()?.extend(&path);
    if host == "github.com" {
        if path.len() != 2 {
            return None;
        }
        let comparison = format!("{default}...{branch}");
        url.path_segments_mut()
            .ok()?
            .extend(["compare", &comparison]);
        url.query_pairs_mut().append_pair("quick_pull", "1");
    } else {
        url.path_segments_mut()
            .ok()?
            .extend(["-", "merge_requests", "new"]);
        url.query_pairs_mut()
            .append_pair("merge_request[source_branch]", branch);
    }
    (url.as_str().len() <= 8192).then_some(url)
}

#[cfg(test)]
mod tests;
