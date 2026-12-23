use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::{
    io,
    os::fd::RawFd,
    path::{Path, PathBuf},
    thread,
    time::Duration,
};
use tauri::ipc::Response;

#[derive(Default)]
pub struct TerminalSlot {
    next_id: u32,
    active: Option<(u32, Pty)>,
    shutting_down: bool,
}

#[derive(Serialize)]
pub struct Opened {
    id: u32,
    cwd: PathBuf,
}

impl TerminalSlot {
    pub fn open(&mut self, cwd: PathBuf, cols: u16, rows: u16) -> Result<Opened, String> {
        if self.shutting_down {
            return Err("앱을 종료하는 중입니다.".into());
        }
        if self.active.is_some() {
            return Err("이미 열려 있는 터미널을 먼저 닫아 주세요.".into());
        }
        let pty = Pty::spawn(&cwd, grid(cols, rows)?)?;
        self.next_id = self.next_id.wrapping_add(1);
        self.active = Some((self.next_id, pty));
        Ok(Opened {
            id: self.next_id,
            cwd,
        })
    }

    pub fn read(&mut self, id: u32) -> Result<Response, String> {
        let mut packet = vec![0; 1 + 32 * 1024];
        let pty = self.get(id)?;
        let length = pty.read(&mut packet[1..]).map_err(terminal_error)?;
        if length == 0 && pty.child.try_wait().map_err(terminal_error)?.is_some() {
            self.active.take();
            packet[0] = 1;
        }
        packet.truncate(1 + length);
        Ok(Response::new(packet))
    }

    pub fn write(&mut self, id: u32, bytes: &[u8]) -> Result<usize, String> {
        if bytes.len() > 8192 {
            return Err("터미널 입력이 너무 큽니다.".into());
        }
        self.get(id)?.write(bytes).map_err(terminal_error)
    }

    pub fn resize(&mut self, id: u32, cols: u16, rows: u16) -> Result<(), String> {
        self.get(id)?
            .master
            .as_ref()
            .unwrap()
            .resize(grid(cols, rows)?)
            .map_err(terminal_error)
    }

    pub fn close(&mut self, id: u32) {
        if self
            .active
            .as_ref()
            .is_some_and(|(current, _)| *current == id)
        {
            self.active.take();
        }
    }

    pub fn shutdown(&mut self) {
        self.shutting_down = true;
        self.active.take();
    }

    fn get(&mut self, id: u32) -> Result<&mut Pty, String> {
        self.active
            .as_mut()
            .filter(|(current, _)| *current == id)
            .map(|(_, pty)| pty)
            .ok_or_else(|| "터미널이 닫혔습니다.".into())
    }
}

fn grid(cols: u16, rows: u16) -> Result<PtySize, String> {
    if !(2..=500).contains(&cols) || !(2..=300).contains(&rows) {
        return Err("터미널 크기가 지원 범위를 벗어났습니다.".into());
    }
    Ok(PtySize {
        cols,
        rows,
        pixel_width: 0,
        pixel_height: 0,
    })
}

fn terminal_error(error: impl std::fmt::Display) -> String {
    format!("터미널 오류 · {error}")
}

struct Pty {
    master: Option<Box<dyn MasterPty + Send>>,
    child: Box<dyn Child + Send + Sync>,
    fd: RawFd,
}

impl Pty {
    fn spawn(cwd: &Path, size: PtySize) -> Result<Self, String> {
        let pair = native_pty_system().openpty(size).map_err(terminal_error)?;
        let fd = pair
            .master
            .as_raw_fd()
            .ok_or("PTY 핸들을 열 수 없습니다.")?;
        // SAFETY: the owned master keeps fd open. fcntl only changes its I/O mode.
        let result = unsafe {
            let flags = libc::fcntl(fd, libc::F_GETFL);
            if flags < 0 {
                flags
            } else {
                libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK)
            }
        };
        if result < 0 {
            return Err(terminal_error(io::Error::last_os_error()));
        }

        let mut shell = CommandBuilder::new("/bin/zsh");
        shell.args(["-f", "-i"]);
        shell.cwd(cwd);
        shell.env("TERM", "xterm-256color");
        shell.env("COLORTERM", "truecolor");
        if ["LANG", "LC_ALL", "LC_CTYPE"]
            .into_iter()
            .all(|key| std::env::var_os(key).is_none())
        {
            shell.env("LANG", "en_US.UTF-8");
        }
        for (key, _) in
            std::env::vars_os().filter(|(key, _)| key.to_string_lossy().starts_with("ORCA_"))
        {
            shell.env_remove(key);
        }
        let child = pair.slave.spawn_command(shell).map_err(terminal_error)?;
        Ok(Self {
            master: Some(pair.master),
            child,
            fd,
        })
    }

    fn read(&self, bytes: &mut [u8]) -> io::Result<usize> {
        // SAFETY: master owns fd and bytes is writable for its full length.
        let length = unsafe { libc::read(self.fd, bytes.as_mut_ptr().cast(), bytes.len()) };
        match io_length(length) {
            Err(error) if error.raw_os_error() == Some(libc::EIO) => Ok(0),
            length => length,
        }
    }

    fn write(&self, bytes: &[u8]) -> io::Result<usize> {
        // SAFETY: master owns fd and bytes is readable for its full length.
        io_length(unsafe { libc::write(self.fd, bytes.as_ptr().cast(), bytes.len()) })
    }
}

fn io_length(length: isize) -> io::Result<usize> {
    if length >= 0 {
        return Ok(length as usize);
    }
    let error = io::Error::last_os_error();
    match error.kind() {
        io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted => Ok(0),
        _ => Err(error),
    }
}

impl Drop for Pty {
    fn drop(&mut self) {
        if !matches!(self.child.try_wait(), Ok(Some(_))) {
            if let Some(group) = self
                .master
                .as_ref()
                .and_then(|master| master.process_group_leader())
            {
                // SAFETY: portable-pty reports the foreground group on this controlling tty.
                unsafe {
                    libc::kill(-group, libc::SIGHUP);
                    libc::kill(-group, libc::SIGCONT);
                }
            }
            let _ = self.child.kill();
        }
        // Closing the master also hangs up the tty and releases pending I/O.
        self.master.take();
        for _ in 0..10 {
            if matches!(self.child.try_wait(), Ok(Some(_))) {
                return;
            }
            thread::sleep(Duration::from_millis(15));
        }
        if let Some(pid) = self.child.process_id() {
            // SAFETY: the child has not been reaped and still owns this PID.
            unsafe { libc::kill(pid as libc::pid_t, libc::SIGKILL) };
        }
        let _ = self.child.wait();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    fn read_until(pty: &Pty, marker: &str) -> String {
        let mut buffer = [0; 4096];
        let mut output = Vec::new();
        let deadline = Instant::now() + Duration::from_secs(4);
        while Instant::now() < deadline {
            let length = pty.read(&mut buffer).unwrap();
            output.extend_from_slice(&buffer[..length]);
            if String::from_utf8_lossy(&output).contains(marker) {
                return String::from_utf8_lossy(&output).into_owned();
            }
            thread::sleep(Duration::from_millis(10));
        }
        panic!(
            "PTY did not write expected output: {}",
            String::from_utf8_lossy(&output)
        );
    }

    #[test]
    fn shell_is_interactive_respects_cwd_and_is_reaped_on_close() {
        let pty = Pty::spawn(Path::new("/private/tmp"), grid(80, 24).unwrap()).unwrap();
        let pid = pty.child.process_id().unwrap() as libc::pid_t;
        pty.master
            .as_ref()
            .unwrap()
            .resize(grid(73, 19).unwrap())
            .unwrap();
        pty.write(b"test -t 0 && printf '\\nPWD=%s size=%s\\n' \"$(pwd)\" \"$(stty size)\"\r")
            .unwrap();
        read_until(&pty, "PWD=/private/tmp size=19 73");
        drop(pty);
        // SAFETY: signal 0 only reports whether the PID exists.
        assert_eq!(unsafe { libc::kill(pid, 0) }, -1);
        assert_eq!(io::Error::last_os_error().raw_os_error(), Some(libc::ESRCH));
    }
}
