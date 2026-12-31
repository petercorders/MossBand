use super::{local, local_optional, process::Output, Job, State, LOCAL};
use crate::fault::{Code, Fault};
use sha2::{Digest, Sha256};
#[cfg(unix)]
use std::{fs, os::unix::fs::MetadataExt};
use std::{
    io,
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::Url;

pub(super) struct Target {
    pub name: String,
    pub branch: String,
    pub reference: String,
    pub url: String,
    pub display: String,
    pub key: String,
    pub track: String,
    pub redact: Redact,
    local: Option<LocalEndpoint>,
    read_config: Vec<(String, String)>,
    push_config: Vec<(String, String)>,
}

pub(super) enum Destination {
    Ready(Box<Target>),
    Unavailable(State),
}

pub(super) struct Config(Vec<u8>);

#[derive(PartialEq)]
struct LocalEndpoint {
    configured: PathBuf,
    canonical: PathBuf,
    inode: (u64, u64),
    #[cfg(windows)]
    created: u128,
}

impl LocalEndpoint {
    #[cfg(unix)]
    fn read(configured: PathBuf) -> io::Result<Self> {
        let canonical = configured.canonicalize()?;
        let metadata = fs::metadata(&canonical)?;
        let inode = (metadata.dev(), metadata.ino());
        Ok(Self {
            configured,
            canonical,
            inode,
        })
    }

    #[cfg(windows)]
    fn read(configured: PathBuf) -> io::Result<Self> {
        use std::{fs::OpenOptions, os::windows::fs::OpenOptionsExt};
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
        };
        let canonical = super::super::canonical(&configured)?;
        let file = crate::record_file::windows::no_link(
            OpenOptions::new()
                .access_mode(FILE_READ_ATTRIBUTES)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
                .open(&canonical)?,
        )?;
        let identity =
            super::super::Identity::of_open(&file).map_err(|_| io::ErrorKind::Unsupported)?;
        Ok(Self {
            configured,
            canonical,
            inode: (identity.device, identity.inode),
            created: identity.created.ok_or(io::ErrorKind::Unsupported)?,
        })
    }
}

impl Config {
    pub fn read(job: &Job, cwd: &Path) -> Result<Self, Fault> {
        local(job, cwd, &["config", "--null", "--list"]).map(Self)
    }

    fn entries(&self) -> impl Iterator<Item = (&str, &str)> {
        self.0.split(|byte| *byte == 0).filter_map(|entry| {
            let entry = std::str::from_utf8(entry).ok()?;
            if entry.is_empty() {
                return None;
            }
            Some(entry.split_once('\n').unwrap_or((entry, "")))
        })
    }

    pub fn stamp(&self) -> String {
        hex(&Sha256::digest(&self.0))
    }

    pub fn destination(&self, job: &Job, cwd: &Path, branch: &str) -> Result<Destination, Fault> {
        if std::str::from_utf8(&self.0).is_err() {
            return Ok(Destination::Unavailable(State::Unsupported));
        }
        let get = |wanted: &str| {
            self.entries()
                .filter(|(key, _)| *key == wanted)
                .map(|(_, value)| value)
                .last()
        };
        let list = |wanted: &str| {
            self.entries()
                .filter(|(key, _)| *key == wanted)
                .map(|(_, value)| value)
                .collect::<Vec<_>>()
        };
        let upstream = get(&format!("branch.{branch}.remote"));
        let remotes = self
            .entries()
            .filter_map(|(key, _)| {
                let (name, attr) = key.strip_prefix("remote.")?.rsplit_once('.')?;
                matches!(attr, "url" | "pushurl").then_some(name)
            })
            .collect::<std::collections::BTreeSet<_>>();
        let Some(name) = get(&format!("branch.{branch}.pushremote"))
            .or_else(|| get("remote.pushdefault"))
            .or(upstream)
            .or_else(|| remotes.get("origin").copied())
            .or_else(|| {
                (remotes.len() == 1)
                    .then(|| remotes.iter().next().copied())
                    .flatten()
            })
        else {
            let state = if remotes.is_empty() {
                State::NoRemote
            } else {
                State::ChooseRemote
            };
            return Ok(Destination::Unavailable(state));
        };
        let unavailable = || Ok(Destination::Unavailable(State::Unsupported));
        if !remotes.contains(name) || name.starts_with('-') {
            return unavailable();
        }

        let reference = format!("refs/heads/{branch}");
        let upstream_branches = list(&format!("branch.{branch}.merge"));
        if upstream == Some(name)
            && !upstream_branches.is_empty()
            && upstream_branches != [reference.as_str()]
        {
            return Ok(Destination::Unavailable(State::Upstream));
        }
        let track = format!("refs/remotes/{name}/{branch}");
        for name in [&reference, &track] {
            local(job, cwd, &["check-ref-format", name])?;
        }

        // The named remote lets Git pass the usual remote name and location to its hook,
        // and update its normal remote-tracking ref. Compare effective addresses after Git's
        // insteadOf/pushInsteadOf rules. A push-only address cannot safely update that ref.
        let raw = self
            .entries()
            .filter(|(key, _)| {
                (key.starts_with("remote.") && (key.ends_with(".url") || key.ends_with(".pushurl")))
                    || key.starts_with("url.")
            })
            .collect::<Vec<_>>();
        if raw.iter().any(|(key, value)| {
            key.chars().any(char::is_control) || value.chars().any(char::is_control)
        }) {
            return unavailable();
        }
        let fetch = local(job, cwd, &["remote", "get-url", "--all", "--", name])?;
        let push = local(
            job,
            cwd,
            &["remote", "get-url", "--push", "--all", "--", name],
        )?;
        let address = |bytes: Vec<u8>| String::from_utf8(bytes).map_err(|_| Code::PushUnavailable);
        let fetch = address(fetch)?;
        let push = address(push)?;
        let fetch = fetch.strip_suffix('\n').unwrap_or(&fetch);
        let push = push.strip_suffix('\n').unwrap_or(&push);
        if fetch.is_empty() || fetch != push || push.contains('\n') {
            return Ok(Destination::Unavailable(State::Addresses));
        }
        if resolvable(push).is_none() || (get("core.sshcommand").is_some() && is_ssh(push)) {
            return unavailable();
        }

        let wildcard = format!("refs/heads/*:refs/remotes/{name}/*");
        let exact = format!("{reference}:{track}");
        let specs = list(&format!("remote.{name}.fetch"));
        // Custom mappings may cause Git to update an unrelated tracking ref. Accept the
        // usual wildcard or a single exact mapping for this branch.
        if branch == "HEAD"
            || local_optional(job, cwd, &["symbolic-ref", "--quiet", &track])?.is_some()
            || (!specs.is_empty()
                && (specs.len() != 1
                    || ![wildcard.as_str(), exact.as_str()]
                        .contains(&specs[0].trim_start_matches('+'))))
        {
            return Ok(Destination::Unavailable(State::Tracking));
        }
        if get("push.gpgsign").is_some_and(|value| {
            !["false", "no", "off", "0"].contains(&value.to_ascii_lowercase().as_str())
        }) {
            return Ok(Destination::Unavailable(State::Signing));
        }
        let recurse = get("push.recursesubmodules");
        let disabled = |value: &str| {
            matches!(
                value.to_ascii_lowercase().as_str(),
                "no" | "false" | "off" | "0"
            )
        };
        let submodule_recurse = recurse.is_none()
            && get("submodule.recurse").is_some()
            && local_optional(
                job,
                cwd,
                &["config", "--type=bool", "--get", "submodule.recurse"],
            )?
            .as_deref()
                != Some("false");
        if recurse.is_some_and(|value| !disabled(value)) || submodule_recurse {
            return Ok(Destination::Unavailable(State::Recursive));
        }
        if get(&format!("remote.{name}.vcs")).is_some()
            || get(&format!("remote.{name}.uploadpack"))
                .is_some_and(|pack| pack != "git-upload-pack")
            || get(&format!("remote.{name}.receivepack"))
                .is_some_and(|pack| pack != "git-receive-pack")
        {
            return unavailable();
        }

        let mut redact = Redact::default();
        for (key, value) in raw {
            redact.add(value);
            if let Some((url, _)) = key
                .strip_prefix("url.")
                .and_then(|key| key.rsplit_once('.'))
            {
                redact.add(url);
            }
        }
        redact.add(push);
        let mut hash = Sha256::new();
        let address = display_address(push);
        let endpoint = endpoint_identity(push);
        for part in [name, &reference, &endpoint] {
            hash.update(part);
            hash.update([0]);
        }
        let is_file_url = push.starts_with("file://");
        let path = if is_file_url {
            let Ok(url) = Url::parse(push) else {
                return unavailable();
            };
            if url.query().is_some() || url.fragment().is_some() {
                return unavailable();
            }
            let Ok(path) = url.to_file_path() else {
                return unavailable();
            };
            Some(path)
        } else if !push.contains("://") && !is_ssh(push) {
            Some(cwd.join(push))
        } else {
            None
        };
        let local = match path.map(LocalEndpoint::read).transpose() {
            Ok(local) => local,
            Err(_) => return unavailable(),
        };
        let mut pinned = push.to_owned();
        if let Some(local) = &local {
            let Some(canonical) = local.canonical.to_str() else {
                return unavailable();
            };
            if canonical.chars().any(char::is_control) {
                return unavailable();
            }
            hash.update(canonical);
            hash.update(local.inode.0.to_le_bytes());
            hash.update(local.inode.1.to_le_bytes());
            #[cfg(windows)]
            hash.update(local.created.to_le_bytes());
            pinned = if is_file_url {
                let Ok(url) = Url::from_file_path(&local.canonical) else {
                    return unavailable();
                };
                url.into()
            } else {
                canonical.to_owned()
            };
        }
        if pinned != push {
            redact.addresses.push((pinned.clone(), address.clone()));
        }
        let (read_config, push_config) = pin(name, &pinned)?;
        let target = Target {
            name: name.to_owned(),
            branch: branch.to_owned(),
            reference,
            url: push.to_owned(),
            display: redact.label(&address),
            key: hex(&hash.finalize()),
            track,
            redact,
            local,
            read_config,
            push_config,
        };
        for (selectors, config) in [
            (
                &["remote", "get-url", "--all", "--", name][..],
                &target.read_config,
            ),
            (
                &["remote", "get-url", "--push", "--all", "--", name][..],
                &target.push_config,
            ),
        ] {
            let output = job.configured(cwd, selectors, LOCAL, None, false, config)?;
            if !output.status.success() || output.readable()? != format!("{pinned}\n").as_bytes() {
                if !supports_url_reset(job, cwd, name)? {
                    return Err(Code::PushGitVersion.into());
                }
                return unavailable();
            }
        }
        Ok(Destination::Ready(Box::new(target)))
    }
}

impl Target {
    pub fn local_is_current(&self) -> bool {
        self.local.as_ref().is_none_or(|reviewed| {
            LocalEndpoint::read(reviewed.configured.clone()).is_ok_and(|found| found == *reviewed)
        })
    }

    pub fn run(
        &self,
        job: &Job,
        cwd: &Path,
        args: &[&str],
        timeout: Duration,
        input: Option<Vec<u8>>,
        pushing: bool,
    ) -> Result<Output, Code> {
        if !self.local_is_current() {
            return Err(Code::PushChanged);
        }
        let config = if pushing {
            &self.push_config
        } else {
            &self.read_config
        };
        job.configured(cwd, args, timeout, input, pushing, config)
    }
}

type Overrides = Vec<(String, String)>;

pub(super) fn supports_url_reset(job: &Job, cwd: &Path, remote: &str) -> Result<bool, Code> {
    // This only reads local configuration. Git 2.46 was the first to clear
    // existing URL lists on an empty value, and Apple Git can backport that behavior.
    let expected = "mossband-probe-current";
    let mut config = Vec::new();
    for suffix in ["url", "pushurl"] {
        let key = format!("remote.{remote}.{suffix}");
        config.extend([
            (key.clone(), "mossband-probe-previous".into()),
            (key.clone(), String::new()),
            (key, expected.into()),
        ]);
    }
    for args in [
        &["remote", "get-url", "--all", "--", remote][..],
        &["remote", "get-url", "--push", "--all", "--", remote][..],
    ] {
        let output = job.configured(cwd, args, LOCAL, None, false, &config)?;
        if !output.status.success() || output.readable()? != format!("{expected}\n").as_bytes() {
            return Ok(false);
        }
    }
    Ok(true)
}

fn pin(name: &str, url: &str) -> Result<(Overrides, Overrides), Fault> {
    // Git resets its URL list on an empty value and rewrites the resulting list once.
    // A private, exact rewrite freezes the destination, with the configured name still
    // passed to pre-push. Git config may otherwise change after our final local check.
    let mut random = [0u8; 16];
    random_bytes(&mut random)?;
    let alias = format!("mossband-pin::{}", hex(&random));
    let push = format!("remote.{name}.pushurl");
    let mut push_config = vec![
        (push.clone(), String::new()),
        (push, alias.clone()),
        (format!("url.{url}.insteadOf"), alias.clone()),
        // LFS prefers pushInsteadOf even for an explicit pushurl. Give the private
        // alias an exact upload rule as well, so a broader user rule cannot take it.
        (format!("url.{url}.pushInsteadOf"), alias.clone()),
        (
            format!("remote.{name}.receivepack"),
            "git-receive-pack".into(),
        ),
    ];
    if url.starts_with("https://") || url.starts_with("http://") {
        push_config.push((format!("http.{url}.followRedirects"), "false".into()));
    }
    let mut read_config = push_config.clone();
    let fetch = format!("remote.{name}.url");
    read_config.extend([
        (fetch.clone(), String::new()),
        (fetch, alias),
        (
            format!("remote.{name}.uploadpack"),
            "git-upload-pack".into(),
        ),
    ]);
    // The hook gets the normal name and effective URL as arguments. For the Git LFS
    // config lookup, pushurl and its rewrite rules travel together. LFS resolves the
    // alias before deriving the upload endpoint (lfsapi/endpoint_finder.go).
    Ok((read_config, push_config))
}

#[cfg(unix)]
fn random_bytes(bytes: &mut [u8; 16]) -> Result<(), Fault> {
    // SAFETY: the array is writable for the specified length.
    if unsafe { libc::getentropy(bytes.as_mut_ptr().cast(), bytes.len()) } != 0 {
        return Err(Code::System.into());
    }
    Ok(())
}

#[cfg(windows)]
fn random_bytes(bytes: &mut [u8; 16]) -> Result<(), Fault> {
    #[link(name = "bcrypt")]
    unsafe extern "system" {
        fn BCryptGenRandom(
            algorithm: *mut std::ffi::c_void,
            buffer: *mut u8,
            size: u32,
            flags: u32,
        ) -> i32;
    }
    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 2;
    // SAFETY: this mode takes a null algorithm and fills the writable array.
    let status = unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            bytes.as_mut_ptr(),
            16,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status != 0 {
        return Err(Code::System.into());
    }
    Ok(())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn split_scp(address: &str) -> Option<(&str, &str)> {
    if address.contains("://") {
        return None;
    }
    #[cfg(windows)]
    if matches!(address.as_bytes(), [drive, b':', ..] if drive.is_ascii_alphabetic()) {
        return None;
    }
    let colon = if let Some((at, _)) = address.split_once("]:") {
        at.len() + 1
    } else {
        address.find(':')?
    };
    let host = &address[..colon];
    (!host.is_empty() && !host.contains('/') && !host.starts_with('-'))
        .then_some((host, &address[colon + 1..]))
}

fn is_ssh(address: &str) -> bool {
    address.starts_with("ssh://") || split_scp(address).is_some()
}

fn resolvable(address: &str) -> Option<()> {
    if address.contains("::") && !address.contains("://") && split_scp(address).is_none() {
        return None;
    }
    if !address.contains("://") {
        return Some(());
    }
    let url = Url::parse(address).ok()?;
    matches!(url.scheme(), "file" | "git" | "ssh" | "http" | "https").then_some(())
}

fn display_address(address: &str) -> String {
    if address.contains("://") {
        return Url::parse(address).map_or_else(
            |_| "…".into(),
            |mut url| {
                let _ = url.set_password(None);
                let _ = url.set_username("");
                url.set_query(None);
                url.set_fragment(None);
                url.into()
            },
        );
    }
    if let Some((host, path)) = split_scp(address) {
        let host = host.rsplit_once('@').map_or(host, |(_, host)| host);
        return format!("{host}:{path}");
    }
    address.to_owned()
}

fn endpoint_identity(address: &str) -> String {
    // HTTP login changes don't move the repository. The query can affect routing, and
    // a different SSH user can have a different relative repository path.
    if address.starts_with("http://") || address.starts_with("https://") {
        if let Ok(mut url) = Url::parse(address) {
            let _ = url.set_password(None);
            let _ = url.set_username("");
            url.set_fragment(None);
            return url.into();
        }
    }
    address.to_owned()
}

#[derive(Default)]
pub(in crate::workspace) struct Redact {
    addresses: Vec<(String, String)>,
    secrets: Vec<String>,
    logins: Vec<String>,
}

impl Redact {
    fn add(&mut self, address: &str) {
        let display = display_address(address);
        if address != display {
            self.addresses.push((address.to_owned(), display));
        }
        if address.contains("://") {
            // Parse the original userinfo as well. URL's parser can escape characters
            // that Git or an external program prints verbatim.
            if let Some((_, body)) = address.split_once("://") {
                let authority = body.split(['/', '?', '#']).next().unwrap_or("");
                if let Some((userinfo, _)) = authority.rsplit_once('@').filter(|_| !is_ssh(address))
                {
                    if let Some((login, password)) = userinfo.split_once(':') {
                        self.logins.extend(decoded_values(login));
                        self.secret(password);
                    } else {
                        // A username may also be a token. Keep matching owner names in
                        // labels, and hide standalone URL usernames in diagnostic output.
                        self.logins.extend(decoded_values(userinfo));
                        if userinfo.starts_with("github_pat_")
                            || userinfo.starts_with("ghp_")
                            || userinfo.starts_with("glpat-")
                        {
                            self.secret(userinfo);
                        }
                    }
                }
            }
            if let Ok(url) = Url::parse(address) {
                if let Some(query) = url.query() {
                    self.secret(query);
                    for pair in query.split('&') {
                        self.secret(pair.split_once('=').map_or(pair, |(_, value)| value));
                    }
                }
                for (_, value) in url.query_pairs() {
                    self.secret(&value);
                }
                if let Some(fragment) = url.fragment() {
                    self.secret(fragment);
                }
            }
        }
    }

    fn secret(&mut self, value: &str) {
        self.secrets.extend(decoded_values(value));
    }

    pub fn label(&self, text: &str) -> String {
        self.redact(text, self.secrets.iter().collect())
    }

    pub fn text(&self, text: &str) -> String {
        self.redact(text, self.secrets.iter().chain(&self.logins).collect())
    }

    fn redact(&self, text: &str, mut secrets: Vec<&String>) -> String {
        let mut text = text.to_owned();
        for (raw, display) in &self.addresses {
            text = text.replace(raw, display);
        }
        // Hide any URL printed by Git, for example a redirect URL built by the server.
        let text = text
            .split_inclusive(char::is_whitespace)
            .map(|word| {
                word.find("://").map_or_else(
                    || word.to_owned(),
                    |scheme| {
                        let start = word[..scheme]
                            .char_indices()
                            .rfind(|(_, ch)| !ch.is_ascii_alphabetic())
                            .map_or(0, |(index, ch)| index + ch.len_utf8());
                        let end = word
                            .trim_end_matches(|ch: char| {
                                ch.is_whitespace() || matches!(ch, '\'' | '"' | ')' | '>' | ',')
                            })
                            .len();
                        // A second URL would be parsed as part of the first one's path,
                        // retaining its userinfo. Hide the ambiguous token as a whole.
                        if end < scheme + 3 || word[scheme + 3..].contains("://") {
                            return format!("…{}", &word[end..]);
                        }
                        format!(
                            "{}{}{}",
                            &word[..start],
                            display_address(&word[start..end]),
                            &word[end..]
                        )
                    },
                )
            })
            .collect::<String>();
        secrets.sort_unstable_by_key(|secret| std::cmp::Reverse(secret.len()));
        let mut text = text;
        for secret in secrets {
            text = text.replace(secret, "…");
        }
        printable(&text)
    }
}

fn decoded_values(value: &str) -> Vec<String> {
    if value.is_empty() {
        return Vec::new();
    }
    let mut values = vec![value.to_owned()];
    let mut bytes = value.as_bytes().iter().copied();
    let mut decoded = Vec::new();
    while let Some(byte) = bytes.next() {
        if byte == b'%' {
            let digits = [
                bytes.next().unwrap_or_default(),
                bytes.next().unwrap_or_default(),
            ];
            let Some(byte) = std::str::from_utf8(&digits)
                .ok()
                .and_then(|digits| u8::from_str_radix(digits, 16).ok())
            else {
                return values;
            };
            decoded.push(byte);
        } else {
            decoded.push(byte);
        }
    }
    if let Ok(decoded) = String::from_utf8(decoded) {
        if decoded != value {
            values.push(decoded);
        }
    }
    values
}

pub(super) fn printable(text: &str) -> String {
    text.chars().flat_map(|ch| {
        if (ch.is_control() && ch != '\n' && ch != '\t')
            || matches!(ch, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        {
            ch.escape_unicode().collect::<Vec<_>>()
        } else {
            vec![ch]
        }
    }).collect()
}
