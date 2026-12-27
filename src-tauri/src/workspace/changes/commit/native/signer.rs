use super::*;

const SSH_KEY_COMMAND: &str = "gpg.ssh.defaultKeyCommand";
const SSH_SIGNING_KEY: &str = "user.signingkey";

#[derive(Deserialize, Serialize)]
pub(super) struct Signer {
    format: String,
    program: String,
    ssh_key: Option<String>,
}

pub(super) fn configured(git: &ReadGit<'_>, format: Option<&str>) -> Result<Option<Signer>, Fault> {
    let Some(format) = format else {
        return Ok(None);
    };
    let name = format!("gpg.{format}.program");
    let read = |name: &str| -> Result<Option<String>, Fault> {
        let output = unavailable(git.original(&["config", "--get", name]))?;
        Ok(output
            .as_deref()
            .map(text_line)
            .transpose()?
            .map(str::to_owned))
    };
    let options = match format {
        "openpgp" => &["gpg", "gpg2"][..],
        "x509" => &["gpgsm"][..],
        "ssh" => &["ssh-keygen"][..],
        _ => return Err(Fault::said(Code::CommitSigning, SIGN_FORMAT)),
    };
    let mut program = read(&name)?;
    if format == "openpgp" {
        // Git's legacy and format-specific keys are aliases. Their final occurrence wins.
        let aliases = git.original(&[
            "config",
            "--null",
            "--get-regexp",
            r"^gpg\.(openpgp\.)?program$",
        ]);
        if let Some(output) = unavailable(aliases)? {
            program = paths(&output).last().and_then(|line| {
                std::str::from_utf8(line)
                    .ok()?
                    .split_once('\n')
                    .map(|(_, value)| value.to_owned())
            });
        }
    }
    let program = program.unwrap_or_else(|| options[0].to_owned());
    if !Path::new(&program)
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| options.contains(&name))
    {
        return Err(Fault::said(Code::CommitSigning, name));
    }
    let ssh_key = if format == "ssh" {
        let Some(key) = read(SSH_SIGNING_KEY)?.filter(|key| !key.is_empty()) else {
            let setting = if read(SSH_KEY_COMMAND)?.is_some() {
                SSH_KEY_COMMAND
            } else {
                SSH_SIGNING_KEY
            };
            return Err(Fault::said(Code::CommitSigning, setting));
        };
        Some(key)
    } else {
        None
    };
    Ok(Some(Signer {
        format: format.into(),
        program,
        ssh_key,
    }))
}

impl Signer {
    pub(super) fn wrap(
        &self,
        command: &mut Command,
        cwd: &Path,
    ) -> Result<tempfile::TempDir, Fault> {
        let folder = tempfile::Builder::new()
            .prefix("mossband-sign-")
            .tempdir()?;
        let path = folder.path().join("mossband-signer");
        let program = if self.program.contains('/') {
            cwd.join(&self.program)
        } else {
            crate::terminal::codex_paths()
                .into_iter()
                .map(|dir| dir.join(&self.program))
                .find(|path| fs::metadata(path).is_ok_and(|m| m.is_file() && m.mode() & 0o111 != 0))
                .ok_or_else(|| Fault::said(Code::CommitSigning, &self.program))?
        };
        // OpenSSH -U uses only the agent. GnuPG must neither prompt through pinentry
        // nor start an agent. Its normal configuration and unlocked keys remain in use.
        let script = match self.format.as_str() {
            "ssh" => "#!/bin/sh\nexport SSH_ASKPASS_REQUIRE=never\nexec \"$MOSSBAND_SIGNER\" -U \"$@\"\n",
            "openpgp" | "x509" => "#!/bin/sh\nunset GPG_TTY\nexec \"$MOSSBAND_SIGNER\" --no-autostart --batch --no-tty --pinentry-mode error \"$@\"\n",
            _ => return Err(Code::CommitSigning.into()),
        };
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o700)
            .open(&path)?;
        use std::io::Write;
        file.write_all(script.as_bytes())?;
        command
            .arg("-c")
            .arg(format!("gpg.format={}", self.format))
            .arg("-c")
            .arg(format!("gpg.{}.program={}", self.format, path.display()))
            .env("MOSSBAND_SIGNER", program);
        if let Some(key) = &self.ssh_key {
            command.arg("-c").arg(format!("user.signingkey={key}"));
        }
        Ok(folder)
    }
}
