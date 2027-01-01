//! curl ships with macOS and with Windows. Follow redirects explicitly, checking each Location before
//! opening a connection. Tauri processes the resulting manifest and verifies the archive.
use super::{disk_error, Failure, Progress};
use std::{
    fs,
    process::{Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::Duration,
};
use tauri::{AppHandle, Url};

const RELEASE_HOST: &str = "github.com";
const RELEASE_ROOT: &str = "/petercorders/MossBand/releases";
const LATEST: &str = "/petercorders/MossBand/releases/latest/download/latest.json";

pub(super) enum Origin {
    GitHub,
    #[cfg(feature = "update-test")]
    Loopback(Url),
}

impl Origin {
    pub(super) fn new(_app: &AppHandle) -> Result<Self, Failure> {
        #[cfg(feature = "update-test")]
        if let Some(endpoint) = option_env!("MOSSBAND_UPDATE_TEST_ENDPOINT") {
            let endpoint = Url::parse(endpoint).map_err(|_| Failure::Address)?;
            if _app.config().identifier != "io.github.petercorders.mossband.updatetest"
                || endpoint.scheme() != "http"
                || endpoint.host_str() != Some("127.0.0.1")
                || endpoint.port().is_none()
                || endpoint.path() != "/latest.json"
                || !clean_url(&endpoint)
            {
                return Err(Failure::Address);
            }
            return Ok(Self::Loopback(endpoint));
        }
        Ok(Self::GitHub)
    }

    pub(super) fn is_test(&self) -> bool {
        match self {
            Self::GitHub => false,
            #[cfg(feature = "update-test")]
            Self::Loopback(_) => true,
        }
    }

    pub(super) fn manifest(&self) -> Url {
        match self {
            Self::GitHub => {
                Url::parse(&format!("https://{RELEASE_HOST}{LATEST}")).expect("fixed GitHub URL")
            }
            #[cfg(feature = "update-test")]
            Self::Loopback(url) => url.clone(),
        }
    }

    pub(super) fn archive(&self, url: &Url, version: &str, target: &str) -> Result<(), Failure> {
        let names = archive_names(version, target)?;
        let valid = match self {
            Self::GitHub => {
                let prefix = format!("{RELEASE_ROOT}/download/v{version}/");
                github_url(url)
                    && url.host_str() == Some(RELEASE_HOST)
                    && url
                        .path()
                        .strip_prefix(&prefix)
                        .is_some_and(|file| names.iter().any(|name| name == file))
            }
            #[cfg(feature = "update-test")]
            Self::Loopback(base) => {
                clean_url(url)
                    && base.origin() == url.origin()
                    && url.path() == format!("/{}", names[0])
            }
        };
        valid.then_some(()).ok_or(Failure::Address)
    }

    fn redirect(&self, url: &Url, manifest: bool) -> bool {
        match self {
            Self::GitHub if github_url(url) => match url.host_str() {
                Some("release-assets.githubusercontent.com" | "objects.githubusercontent.com") => {
                    true
                }
                Some(RELEASE_HOST) if manifest && url.query().is_none() => url
                    .path()
                    .strip_prefix(RELEASE_ROOT)
                    .and_then(|path| path.strip_prefix("/download/v"))
                    .and_then(|path| path.strip_suffix("/latest.json"))
                    .is_some_and(|tag| {
                        !tag.is_empty()
                            && tag
                                .bytes()
                                .all(|byte| byte.is_ascii_digit() || byte == b'.')
                    }),
                _ => false,
            },
            #[cfg(feature = "update-test")]
            Self::Loopback(base) => clean_url(url) && base.origin() == url.origin(),
            _ => false,
        }
    }
}

/// The files a release may name for one system, the one for just this processor first.
fn archive_names(version: &str, target: &str) -> Result<Vec<String>, Failure> {
    let (system, arch) = target.split_once('-').ok_or(Failure::Address)?;
    let arch = match (system, arch) {
        (_, "aarch64") => "arm64",
        ("darwin", "x86_64") => "x86_64",
        ("windows", "x86_64") => "x64",
        _ => return Err(Failure::Address),
    };
    match system {
        "darwin" => Ok([arch, "universal"]
            .map(|arch| format!("Mossband-{version}-macos-{arch}.app.tar.gz"))
            .to_vec()),
        "windows" => Ok(vec![format!("Mossband-{version}-windows-{arch}-setup.exe")]),
        _ => Err(Failure::Address),
    }
}

fn clean_url(url: &Url) -> bool {
    url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
        && url.query().is_none()
}

fn github_url(url: &Url) -> bool {
    url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
        && (url.host_str() != Some(RELEASE_HOST) || clean_url(url))
}

pub(super) fn fetch(
    origin: &Origin,
    mut url: Url,
    limit: u64,
    cancelled: &AtomicBool,
    mut progress: impl FnMut(Progress),
) -> Result<Vec<u8>, Failure> {
    let manifest = url == origin.manifest();
    let directory = tempfile::tempdir().map_err(|error| disk_error(&error))?;
    let body = directory.path().join("body");
    let headers = directory.path().join("headers");
    let result = directory.path().join("result");
    for _ in 0..5 {
        if cancelled.load(Ordering::Relaxed) {
            return Err(Failure::Cancelled);
        }
        // Truncate before asking curl to start, so a redirected request begins at zero.
        for path in [&body, &headers, &result] {
            fs::File::create(path).map_err(|error| disk_error(&error))?;
        }
        let mut child = curl()
            .args([
                "--disable",
                "--silent",
                "--noproxy",
                "*",
                "--proto",
                if origin.is_test() { "=http" } else { "=https" },
                "--connect-timeout",
                "10",
                "--max-time",
                if manifest { "20" } else { "600" },
                "--max-filesize",
                &limit.to_string(),
                "--write-out",
                "%{http_code}\\n%{redirect_url}\\n",
            ])
            .arg("--dump-header")
            .arg(&headers)
            .arg("--output")
            .arg(&body)
            .arg("--url")
            .arg(url.as_str())
            .env_remove("CURL_CA_BUNDLE")
            .env_remove("SSL_CERT_FILE")
            .env_remove("SSL_CERT_DIR")
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .stdout(fs::File::create(&result).map_err(|error| disk_error(&error))?)
            .spawn()
            .map_err(|_| Failure::Network)?;
        let mut last = 0;
        let outcome = loop {
            let received = body.metadata().map_or(0, |info| info.len());
            if cancelled.load(Ordering::Relaxed) || received > limit {
                let _ = child.kill();
                let _ = child.wait();
                return Err(if received > limit {
                    Failure::Release
                } else {
                    Failure::Cancelled
                });
            }
            if !manifest && received != last {
                let total = content_length(&headers).filter(|size| *size >= received);
                progress(Progress { received, total });
                last = received;
            }
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) => thread::sleep(Duration::from_millis(100)),
                Err(_) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(Failure::Network);
                }
            }
        };
        if !outcome.success() {
            return Err(match outcome.code() {
                Some(23) => Failure::Space,
                Some(63) => Failure::Release,
                _ => Failure::Network,
            });
        }
        let info = fs::read_to_string(&result).map_err(|_| Failure::Network)?;
        let mut lines = info.lines();
        match lines.next() {
            Some("200") => {
                let data = fs::read(&body).map_err(|error| disk_error(&error))?;
                if data.len() as u64 > limit {
                    return Err(Failure::Release);
                }
                return Ok(data);
            }
            Some("204" | "404") if manifest => return Ok(Vec::new()),
            Some("301" | "302" | "303" | "307" | "308") => {
                let next = lines
                    .next()
                    .and_then(|line| Url::parse(line).ok())
                    .ok_or(Failure::Address)?;
                if !origin.redirect(&next, manifest) {
                    return Err(Failure::Address);
                }
                url = next;
            }
            _ => return Err(Failure::Network),
        }
    }
    Err(Failure::Address)
}

#[cfg(unix)]
fn curl() -> Command {
    Command::new("/usr/bin/curl")
}

/// The curl of Windows itself, never one found on the search path.
#[cfg(windows)]
fn curl() -> Command {
    use std::os::windows::{ffi::OsStringExt, process::CommandExt};
    use windows_sys::Win32::System::{
        SystemInformation::GetSystemDirectoryW, Threading::CREATE_NO_WINDOW,
    };
    let mut folder = [0u16; 260];
    // SAFETY: the buffer and its length belong together.
    let length = unsafe { GetSystemDirectoryW(folder.as_mut_ptr(), folder.len() as u32) };
    let folder = std::ffi::OsString::from_wide(&folder[..(length as usize).min(folder.len())]);
    let mut command = Command::new(std::path::PathBuf::from(folder).join("curl.exe"));
    // A console program would show a window of its own.
    command.creation_flags(CREATE_NO_WINDOW);
    command
}

fn content_length(file: &std::path::Path) -> Option<u64> {
    fs::read_to_string(file)
        .ok()?
        .lines()
        .rev()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            if name.eq_ignore_ascii_case("content-length") {
                value.trim().parse().ok()
            } else {
                None
            }
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unexpected_archive_addresses() {
        let origin = Origin::GitHub;
        let asset =
            format!("{RELEASE_ROOT}/download/v1.2.3/Mossband-1.2.3-macos-universal.app.tar.gz");
        let check = |base: &str, path: &str| {
            origin.archive(
                &Url::parse(&format!("{base}{path}")).unwrap(),
                "1.2.3",
                "darwin-aarch64",
            )
        };
        assert_eq!(check("https://github.com", &asset), Ok(()));
        assert_eq!(check("http://github.com", &asset), Err(Failure::Address));
        assert_eq!(
            check("https://github.com.evil.example", &asset),
            Err(Failure::Address)
        );
        assert_eq!(
            check("https://github.com:8443", &asset),
            Err(Failure::Address)
        );
        assert_eq!(
            check("https://github.com", &asset.replace("v1.2.3", "v1.2.2")),
            Err(Failure::Address)
        );
        assert_eq!(
            check(
                "https://github.com",
                &asset.replace("petercorders", "other")
            ),
            Err(Failure::Address)
        );
        assert_eq!(
            check("https://github.com", &format!("{asset}?changed=1")),
            Err(Failure::Address)
        );
    }

    #[test]
    fn each_system_takes_only_its_own_installer() {
        let check = |file: &str, target| {
            let url = format!("https://github.com{RELEASE_ROOT}/download/v1.2.3/{file}");
            Origin::GitHub.archive(&Url::parse(&url).unwrap(), "1.2.3", target)
        };
        let x64 = "Mossband-1.2.3-windows-x64-setup.exe";
        let arm64 = "Mossband-1.2.3-windows-arm64-setup.exe";
        assert_eq!(check(x64, "windows-x86_64"), Ok(()));
        assert_eq!(check(arm64, "windows-aarch64"), Ok(()));
        assert_eq!(check(arm64, "windows-x86_64"), Err(Failure::Address));
        assert_eq!(check(x64, "darwin-x86_64"), Err(Failure::Address));
        let mac = "Mossband-1.2.3-macos-universal.app.tar.gz";
        assert_eq!(check(mac, "windows-x86_64"), Err(Failure::Address));
    }

    #[test]
    fn redirects_stay_on_release_hosts() {
        let check = |url, manifest| Origin::GitHub.redirect(&Url::parse(url).unwrap(), manifest);
        assert!(check(
            "https://github.com/petercorders/MossBand/releases/download/v1.2.3/latest.json",
            true
        ));
        assert!(!check(
            "https://github.com/petercorders/MossBand/releases/download/v1.2.3/latest.json",
            false
        ));
        assert!(check(
            "https://release-assets.githubusercontent.com/blob?temporary=1",
            false
        ));
        assert!(!check(
            "http://release-assets.githubusercontent.com/blob",
            false
        ));
        assert!(!check(
            "https://release-assets.githubusercontent.com.evil.example/blob",
            false
        ));
        let mut credentialed =
            Url::parse("https://release-assets.githubusercontent.com/blob").unwrap();
        credentialed.set_username("fixture").unwrap();
        assert!(!Origin::GitHub.redirect(&credentialed, false));
        assert!(!check("https://api.github.com/other", true));
    }
}
