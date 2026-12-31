//! Process-group watchdog reaper (`docs/02` §3.3).
//!
//! Holds ONLY the lifecycle pipe's read end (`--watch-fd`), sets `FD_CLOEXEC` before spawning
//! the managed service in its own process group (`setpgid(0, 0)`), and monitors pipe `EOF` and
//! child exit in parallel via non-blocking `poll` + `waitpid(WNOHANG)`.

use std::env;
use std::os::fd::RawFd;
use std::os::unix::process::CommandExt;
use std::process::{Command, exit};
use std::thread;
use std::time::{Duration, Instant};

fn set_cloexec(fd: RawFd) -> Result<(), String> {
    // SAFETY: `fd` is passed explicitly via `--watch-fd` and verified via `fcntl(F_GETFD)`.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
    if flags < 0 {
        return Err(format!(
            "invalid --watch-fd {fd}: {}",
            std::io::Error::last_os_error()
        ));
    }
    if unsafe { libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC) } < 0 {
        return Err(format!(
            "fcntl(FD_CLOEXEC) failed on {fd}: {}",
            std::io::Error::last_os_error()
        ));
    }
    Ok(())
}

fn try_reap_direct_child(pid: libc::pid_t) -> Option<i32> {
    let mut status: libc::c_int = 0;
    // SAFETY: `waitpid` with `WNOHANG` is non-blocking and safe for our direct child `pid`.
    let rc = unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) };
    if rc == pid {
        if libc::WIFEXITED(status) {
            Some(libc::WEXITSTATUS(status))
        } else if libc::WIFSIGNALED(status) {
            Some(128 + libc::WTERMSIG(status))
        } else {
            Some(1)
        }
    } else {
        None
    }
}

fn pgid_is_empty(pgid: libc::pid_t) -> bool {
    // SAFETY: `kill(-pgid, 0)` probes process group existence without sending a signal.
    let rc = unsafe { libc::kill(-pgid, 0) };
    rc == -1 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
}

fn reap_process_group(child_pid: libc::pid_t, grace: Duration) {
    // Send SIGTERM to the entire service process group (`-child_pid`).
    let _ = unsafe { libc::kill(-child_pid, libc::SIGTERM) };
    let deadline = Instant::now() + grace;
    let mut direct_reaped = false;

    while Instant::now() < deadline {
        if !direct_reaped && try_reap_direct_child(child_pid).is_some() {
            direct_reaped = true;
        }
        if direct_reaped && pgid_is_empty(child_pid) {
            return;
        }
        thread::sleep(Duration::from_millis(15));
    }

    // Escalate once with SIGKILL if any process in the group outlived the grace period.
    if !pgid_is_empty(child_pid) {
        let _ = unsafe { libc::kill(-child_pid, libc::SIGKILL) };
    }
    if !direct_reaped {
        let kill_deadline = Instant::now() + Duration::from_millis(500);
        while Instant::now() < kill_deadline {
            if try_reap_direct_child(child_pid).is_some() {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
    }
}

fn poll_watch_fd_eof(watch_fd: RawFd, timeout_ms: i32) -> bool {
    let mut pfd = libc::pollfd {
        fd: watch_fd,
        events: libc::POLLIN,
        revents: 0,
    };
    // SAFETY: `pfd` is a valid stack `pollfd` of length 1.
    let rc = unsafe { libc::poll(&mut pfd, 1, timeout_ms) };
    if rc <= 0 {
        return false;
    }
    if (pfd.revents & (libc::POLLHUP | libc::POLLERR | libc::POLLNVAL)) != 0 {
        return true;
    }
    if (pfd.revents & libc::POLLIN) != 0 {
        let mut buf = [0u8; 64];
        // SAFETY: reading into valid stack buffer from `watch_fd`.
        let n = unsafe { libc::read(watch_fd, buf.as_mut_ptr().cast(), buf.len()) };
        // Either EOF (`n == 0`) or explicit shutdown command byte triggers orderly teardown.
        return n <= 0 || buf[..n as usize].contains(&b'Q');
    }
    false
}

fn parse_args(args: &[String]) -> Result<(RawFd, Duration, Vec<String>), String> {
    let mut watch_fd: Option<RawFd> = None;
    let mut grace_ms: u64 = 1500;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--watch-fd" => {
                i += 1;
                let val = args.get(i).ok_or("missing value for --watch-fd")?;
                watch_fd = Some(val.parse::<RawFd>().map_err(|e| e.to_string())?);
            }
            "--grace-ms" => {
                i += 1;
                let val = args.get(i).ok_or("missing value for --grace-ms")?;
                grace_ms = val.parse::<u64>().map_err(|e| e.to_string())?;
            }
            "--" => {
                let cmd = args[i + 1..].to_vec();
                if cmd.is_empty() {
                    return Err("empty command after --".into());
                }
                let fd = watch_fd.ok_or("--watch-fd is required")?;
                return Ok((fd, Duration::from_millis(grace_ms), cmd));
            }
            other => return Err(format!("unexpected argument: {other}")),
        }
        i += 1;
    }
    Err("expected `-- <command> [args...]`".into())
}

fn main() {
    let raw_args: Vec<String> = env::args().skip(1).collect();
    let (watch_fd, grace, cmd_args) = match parse_args(&raw_args) {
        Ok(parsed) => parsed,
        Err(err) => {
            eprintln!("playweft-watchdog: {err}");
            exit(2);
        }
    };

    // Prevent the managed webServer and its descendants from inheriting `watch_fd`!
    if let Err(err) = set_cloexec(watch_fd) {
        eprintln!("playweft-watchdog: {err}");
        exit(2);
    }

    let mut cmd = Command::new(&cmd_args[0]);
    cmd.args(&cmd_args[1..]);
    // Put managed service into its own process group (`pgid == child_pid`) while watchdog stays outside.
    cmd.process_group(0);

    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("playweft-watchdog: failed to spawn {}: {e}", cmd_args[0]);
            exit(1);
        }
    };
    let child_pid = child.id() as libc::pid_t;
    std::mem::forget(child);

    loop {
        if let Some(code) = try_reap_direct_child(child_pid) {
            if !pgid_is_empty(child_pid) {
                reap_process_group(child_pid, Duration::from_millis(200));
            }
            exit(code);
        }
        if poll_watch_fd_eof(watch_fd, 40) {
            reap_process_group(child_pid, grace);
            exit(0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_parser_validates_watch_fd_and_command() {
        let args: Vec<String> = vec![
            "--watch-fd".into(),
            "7".into(),
            "--grace-ms".into(),
            "500".into(),
            "--".into(),
            "sleep".into(),
            "10".into(),
        ];
        let (fd, grace, cmd) = parse_args(&args).unwrap();
        assert_eq!(fd, 7);
        assert_eq!(grace, Duration::from_millis(500));
        assert_eq!(cmd, vec!["sleep", "10"]);
        assert!(parse_args(&["--watch-fd".into(), "7".into()]).is_err());
    }
}
