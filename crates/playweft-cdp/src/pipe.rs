//! FD3/FD4 `--remote-debugging-pipe` Chromium process transport (`docs/02` §3.1).

use crate::framing::{EnvelopeClass, FramingError, NulFrameSplitter, classify_envelope};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::env;
use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use tokio::sync::{Notify, mpsc, oneshot};

#[derive(Debug, Clone)]
pub enum CdpError {
    BrowserNotFound(String),
    SpawnFailed(String),
    ConnectionClosed,
    CommandTimeout { method: String, timeout_ms: u64 },
    ProtocolError { code: i64, message: String },
    Framing(FramingError),
    InvalidInput(String),
}

impl fmt::Display for CdpError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::BrowserNotFound(msg) => write!(f, "chromium_headless_shell not found: {msg}"),
            Self::SpawnFailed(msg) => write!(f, "failed to spawn browser process: {msg}"),
            Self::ConnectionClosed => write!(f, "CDP pipe connection closed"),
            Self::CommandTimeout { method, timeout_ms } => {
                write!(f, "CDP command {method} timed out after {timeout_ms}ms")
            }
            Self::ProtocolError { code, message } => {
                write!(f, "CDP protocol error ({code}): {message}")
            }
            Self::Framing(err) => write!(f, "{err}"),
            Self::InvalidInput(msg) => write!(f, "{msg}"),
        }
    }
}

impl std::error::Error for CdpError {}

#[derive(Debug, Clone)]
pub struct CdpEvent {
    pub browser_epoch: u64,
    pub session_id: Option<String>,
    pub method: String,
    pub params: Value,
}

const PLAYWRIGHT_BROWSER_VERSION: &str = "1.66.1";

fn resolved_playwright_browser_pkg() -> String {
    match env::var("PLAYWEFT_PLAYWRIGHT_VERSION") {
        Ok(ver) if !ver.trim().is_empty() => format!("playwright@{}", ver.trim()),
        _ => format!("playwright@{PLAYWRIGHT_BROWSER_VERSION}"),
    }
}

fn default_browsers_cache_dir() -> Option<PathBuf> {
    if let Ok(custom) = env::var("PLAYWRIGHT_BROWSERS_PATH")
        && !custom.is_empty()
        && custom != "0"
    {
        return Some(PathBuf::from(custom));
    }
    let home = env::var_os("HOME").map(PathBuf::from)?;
    if cfg!(target_os = "macos") {
        Some(home.join("Library/Caches/ms-playwright"))
    } else {
        Some(home.join(".cache/ms-playwright"))
    }
}

fn scan_headless_shell_in_dir(cache_dir: &Path) -> Option<PathBuf> {
    let entries = fs::read_dir(cache_dir).ok()?;
    let mut revs: Vec<(u64, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if let Some(rev_str) = name_str.strip_prefix("chromium_headless_shell-")
            && let Ok(rev) = rev_str.parse::<u64>()
        {
            revs.push((rev, entry.path()));
        }
    }
    revs.sort_by_key(|b| std::cmp::Reverse(b.0));

    let candidates = [
        "chrome-headless-shell-mac-arm64/chrome-headless-shell",
        "chrome-headless-shell-mac-x64/chrome-headless-shell",
        "chrome-headless-shell-linux64/chrome-headless-shell",
        "chrome-headless-shell-linux-arm64/chrome-headless-shell",
        "chrome-linux/headless_shell",
        "chrome-mac/headless_shell",
    ];

    for (_rev, dir) in revs {
        for rel in candidates {
            let bin = dir.join(rel);
            if bin.is_file() {
                return Some(bin);
            }
        }
    }
    None
}

/// Resolves the `chromium_headless_shell` executable, acquiring an exclusive `flock`
/// to auto-install into the Playwright cache when missing and downloads are permitted.
pub fn resolve_headless_shell_binary() -> Result<PathBuf, CdpError> {
    if let Ok(explicit) = env::var("PLAYWEFT_CHROMIUM_EXECUTABLE")
        && !explicit.is_empty()
    {
        let path = PathBuf::from(&explicit);
        if path.is_file() {
            return Ok(path);
        }
        return Err(CdpError::BrowserNotFound(format!(
            "PLAYWEFT_CHROMIUM_EXECUTABLE does not exist: {explicit}"
        )));
    }

    let cache_dir = default_browsers_cache_dir().ok_or_else(|| {
        CdpError::BrowserNotFound("cannot determine PLAYWRIGHT_BROWSERS_PATH or HOME".into())
    })?;

    if let Some(found) = scan_headless_shell_in_dir(&cache_dir) {
        return Ok(found);
    }

    if env::var("PLAYWEFT_SKIP_BROWSER_DOWNLOAD").ok().as_deref() == Some("1") {
        return Err(CdpError::BrowserNotFound(format!(
            "no chromium_headless_shell-* in {} and PLAYWEFT_SKIP_BROWSER_DOWNLOAD=1",
            cache_dir.display()
        )));
    }

    fs::create_dir_all(&cache_dir)
        .map_err(|e| CdpError::BrowserNotFound(format!("failed to create cache dir: {e}")))?;
    let lock_path = cache_dir.join(".playweft-browser-install.lock");
    let lock_file = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .open(&lock_path)
        .map_err(|e| CdpError::BrowserNotFound(format!("failed to open lock file: {e}")))?;

    // SAFETY: `lock_file` is a valid open file descriptor; `LOCK_EX` serializes concurrent installs.
    let flock_rc = unsafe { libc::flock(lock_file.as_raw_fd(), libc::LOCK_EX) };
    if flock_rc != 0 {
        return Err(CdpError::BrowserNotFound(format!(
            "flock failed: {}",
            std::io::Error::last_os_error()
        )));
    }

    // Re-check after acquiring lock in case a sibling process completed installation.
    if let Some(found) = scan_headless_shell_in_dir(&cache_dir) {
        let _ = unsafe { libc::flock(lock_file.as_raw_fd(), libc::LOCK_UN) };
        return Ok(found);
    }

    let pw_pkg = resolved_playwright_browser_pkg();
    let status = Command::new("bunx")
        .args([pw_pkg.as_str(), "install", "chromium-headless-shell"])
        .env("PLAYWRIGHT_BROWSERS_PATH", &cache_dir)
        .status();
    let _ = unsafe { libc::flock(lock_file.as_raw_fd(), libc::LOCK_UN) };

    match status {
        Ok(st) if st.success() => scan_headless_shell_in_dir(&cache_dir).ok_or_else(|| {
            CdpError::BrowserNotFound(format!(
                "browser download exited 0 but binary missing in {}",
                cache_dir.display()
            ))
        }),
        Ok(st) => Err(CdpError::BrowserNotFound(format!(
            "automatic browser download exited with status {st}"
        ))),
        Err(e) => Err(CdpError::BrowserNotFound(format!(
            "failed to invoke bunx playwright install: {e}"
        ))),
    }
}

fn create_cloexec_pipe() -> std::io::Result<(OwnedFd, OwnedFd)> {
    let mut fds = [0 as RawFd; 2];
    // SAFETY: `fds` points to 2 valid `c_int` slots.
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: `libc::pipe` succeeded and returned two fresh owned descriptors.
    let read_fd = unsafe { OwnedFd::from_raw_fd(fds[0]) };
    let write_fd = unsafe { OwnedFd::from_raw_fd(fds[1]) };
    set_cloexec(read_fd.as_raw_fd())?;
    set_cloexec(write_fd.as_raw_fd())?;
    Ok((read_fd, write_fd))
}

fn set_cloexec(fd: RawFd) -> std::io::Result<()> {
    // SAFETY: `fd` is a valid open descriptor owned by this process.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
    if flags < 0 {
        return Err(std::io::Error::last_os_error());
    }
    if unsafe { libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC) } < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

/// Maximum serialized CDP frame size: 256 MiB application upload ceiling + 1 MiB CDP JSON envelope & NUL overhead (`docs/02` §2.2 & `R7-P2-03`).
const MAX_SINGLE_COMMAND_BYTES: usize = 256 * 1024 * 1024 + 1024 * 1024;
const MAX_WRITER_QUEUED_BYTES: usize = 128 * 1024 * 1024;

/// Zero-allocation byte counter used to determine exact serialized CDP frame size BEFORE acquiring
/// `WriterBytePermit` so contended callers never retain large `Vec<u8>` buffers outside the budget (`R7-P1-05`).
struct CountingWriter(usize);

impl Write for CountingWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0 = self.0.saturating_add(buf.len());
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

struct WriterByteBudget {
    queued: Mutex<usize>,
    notify: Notify,
}

impl WriterByteBudget {
    fn new() -> Self {
        Self {
            queued: Mutex::new(0),
            notify: Notify::new(),
        }
    }

    async fn acquire(
        self: &Arc<Self>,
        frame_bytes: usize,
        closed_flag: &AtomicBool,
        method: &str,
        deadline: Option<(Duration, Instant)>,
    ) -> Result<WriterBytePermit, CdpError> {
        if frame_bytes > MAX_SINGLE_COMMAND_BYTES {
            return Err(CdpError::InvalidInput(format!(
                "CDP command size ({frame_bytes} B) exceeds single-command ceiling ({MAX_SINGLE_COMMAND_BYTES} B)"
            )));
        }
        loop {
            // Check absolute deadline BEFORE granting capacity even on the uncontended fast path (`R7-P2-01`)!
            if let Some((dur, dl)) = deadline
                && Instant::now() >= dl
            {
                return Err(CdpError::CommandTimeout {
                    method: method.to_string(),
                    timeout_ms: dur.as_millis() as u64,
                });
            }
            let notified = self.notify.notified();
            {
                let mut q = self.queued.lock();
                if closed_flag.load(Ordering::Acquire) {
                    return Err(CdpError::ConnectionClosed);
                }
                // Exclusive large-frame pass-through (`R6-P1-01`): when the writer queue is empty,
                // any single valid command up to `MAX_SINGLE_COMMAND_BYTES` is admitted immediately;
                // otherwise wait with deadline-aware backpressure until queued + frame_bytes <= 128 MiB.
                if *q == 0 || q.saturating_add(frame_bytes) <= MAX_WRITER_QUEUED_BYTES {
                    *q = q.saturating_add(frame_bytes);
                    return Ok(WriterBytePermit {
                        bytes: frame_bytes,
                        budget: Arc::clone(self),
                    });
                }
            }
            if let Some((dur, dl)) = deadline {
                let Some(rem) = dl.checked_duration_since(Instant::now()) else {
                    return Err(CdpError::CommandTimeout {
                        method: method.to_string(),
                        timeout_ms: dur.as_millis() as u64,
                    });
                };
                if tokio::time::timeout(rem, notified).await.is_err() {
                    return Err(CdpError::CommandTimeout {
                        method: method.to_string(),
                        timeout_ms: dur.as_millis() as u64,
                    });
                }
            } else {
                notified.await;
            }
        }
    }

    #[cfg(test)]
    fn current_queued(&self) -> usize {
        *self.queued.lock()
    }
}

struct WriterBytePermit {
    bytes: usize,
    budget: Arc<WriterByteBudget>,
}

impl Drop for WriterBytePermit {
    fn drop(&mut self) {
        {
            let mut q = self.budget.queued.lock();
            *q = q.saturating_sub(self.bytes);
        }
        self.budget.notify.notify_waiters();
    }
}

enum WriterMsg {
    Frame(Vec<u8>, WriterBytePermit),
    Shutdown,
}

struct InFlightMap {
    closed: bool,
    pending: HashMap<u64, oneshot::Sender<Result<Value, CdpError>>>,
}

/// Low-level FD3/FD4 NUL-framed CDP pipe transport with atomic EOF failure settlement.
pub struct CdpPipeTransport {
    next_id: AtomicU64,
    browser_epoch: Arc<AtomicU64>,
    closed_flag: Arc<AtomicBool>,
    in_flight: Arc<Mutex<InFlightMap>>,
    write_tx: Mutex<Option<mpsc::Sender<WriterMsg>>>,
    writer_budget: Arc<WriterByteBudget>,
    child_pid_atomic: AtomicU32,
    child: Mutex<Option<Child>>,
    writer_thread: Mutex<Option<JoinHandle<()>>>,
    reader_thread: Mutex<Option<JoinHandle<()>>>,
}

impl CdpPipeTransport {
    /// Spawns `executable` (typically `chromium_headless_shell`) with FD 3 mapped to child stdin pipe
    /// and FD 4 mapped to child stdout pipe.
    pub fn spawn(
        executable: &Path,
        extra_args: &[String],
        browser_epoch: Arc<AtomicU64>,
        event_tx: mpsc::UnboundedSender<CdpEvent>,
    ) -> Result<Arc<Self>, CdpError> {
        let (child_read_fd, parent_write_fd) =
            create_cloexec_pipe().map_err(|e| CdpError::SpawnFailed(e.to_string()))?;
        let (parent_read_fd, child_write_fd) =
            create_cloexec_pipe().map_err(|e| CdpError::SpawnFailed(e.to_string()))?;

        let raw_child_read = child_read_fd.as_raw_fd();
        let raw_child_write = child_write_fd.as_raw_fd();

        let mut cmd = Command::new(executable);
        cmd.args(extra_args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0);

        // SAFETY: `pre_exec` runs in the forked child before `exec` and invokes only
        // async-signal-safe POSIX descriptor syscalls (`dup`, `dup2`, `fcntl`, `close`),
        // handling the `raw_child_write == 3` collision explicitly before `dup2(..., 3)`.
        unsafe {
            cmd.pre_exec(move || {
                let mut safe_write = raw_child_write;
                if safe_write == 3 {
                    safe_write = libc::dup(safe_write);
                    if safe_write < 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                }

                if raw_child_read != 3 {
                    if libc::dup2(raw_child_read, 3) < 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                } else {
                    let fl = libc::fcntl(3, libc::F_GETFD);
                    if fl < 0 || libc::fcntl(3, libc::F_SETFD, fl & !libc::FD_CLOEXEC) < 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                }

                if safe_write != 4 {
                    if libc::dup2(safe_write, 4) < 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                } else {
                    let fl = libc::fcntl(4, libc::F_GETFD);
                    if fl < 0 || libc::fcntl(4, libc::F_SETFD, fl & !libc::FD_CLOEXEC) < 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                }

                if raw_child_read > 4 {
                    libc::close(raw_child_read);
                }
                if raw_child_write > 4 {
                    libc::close(raw_child_write);
                }
                if safe_write > 4 && safe_write != raw_child_write {
                    libc::close(safe_write);
                }
                Ok(())
            });
        }

        let child = cmd
            .spawn()
            .map_err(|e| CdpError::SpawnFailed(format!("{}: {e}", executable.display())))?;
        let spawned_pid = child.id();

        // Drop child-side pipe ends in parent immediately so EOF is observed accurately when child exits.
        drop(child_read_fd);
        drop(child_write_fd);

        let epoch_now = browser_epoch.load(Ordering::SeqCst);
        let closed_flag = Arc::new(AtomicBool::new(false));
        let in_flight = Arc::new(Mutex::new(InFlightMap {
            closed: false,
            pending: HashMap::new(),
        }));

        let (write_tx, mut write_rx) = mpsc::channel::<WriterMsg>(2048);
        let writer_budget = Arc::new(WriterByteBudget::new());

        let writer_in_flight = Arc::clone(&in_flight);
        let writer_closed = Arc::clone(&closed_flag);
        let writer_epoch = Arc::clone(&browser_epoch);
        let writer_budget_w = Arc::clone(&writer_budget);
        let mut write_file = File::from(parent_write_fd);
        let writer_handle = thread::Builder::new()
            .name("playweft-cdp-fd3-writer".into())
            .spawn(move || {
                while let Some(msg) = write_rx.blocking_recv() {
                    if writer_closed.load(Ordering::Acquire) {
                        break;
                    }
                    let (payload, _permit) = match msg {
                        WriterMsg::Frame(bytes, permit) => (bytes, permit),
                        WriterMsg::Shutdown => break,
                    };
                    if write_all_eintr(&mut write_file, &payload).is_err() {
                        settle_all_closed(
                            &writer_in_flight,
                            &writer_closed,
                            &writer_epoch,
                            &writer_budget_w,
                        );
                        break;
                    }
                }
            })
            .map_err(|e| CdpError::SpawnFailed(format!("writer thread spawn: {e}")))?;

        let reader_in_flight = Arc::clone(&in_flight);
        let reader_closed = Arc::clone(&closed_flag);
        let reader_epoch = Arc::clone(&browser_epoch);
        let writer_budget_r = Arc::clone(&writer_budget);
        let mut read_file = File::from(parent_read_fd);
        let reader_handle = thread::Builder::new()
            .name("playweft-cdp-fd4-reader".into())
            .spawn(move || {
                let mut splitter = NulFrameSplitter::with_default_limit();
                let mut chunk = vec![0u8; 64 * 1024];
                let mut frames = Vec::new();
                loop {
                    match read_file.read(&mut chunk) {
                        Ok(0) => {
                            settle_all_closed(
                                &reader_in_flight,
                                &reader_closed,
                                &reader_epoch,
                                &writer_budget_r,
                            );
                            break;
                        }
                        Ok(n) => {
                            frames.clear();
                            if splitter.push_chunk(&chunk[..n], &mut frames).is_err() {
                                settle_all_closed(
                                    &reader_in_flight,
                                    &reader_closed,
                                    &reader_epoch,
                                    &writer_budget_r,
                                );
                                break;
                            }
                            for frame in frames.drain(..) {
                                if classify_envelope(&frame) == EnvelopeClass::SkipNoise {
                                    continue;
                                }
                                let Ok(val) = serde_json::from_slice::<Value>(&frame) else {
                                    continue;
                                };
                                if let Some(id) = val.get("id").and_then(Value::as_u64) {
                                    let tx = {
                                        let mut guard = reader_in_flight.lock();
                                        guard.pending.remove(&id)
                                    };
                                    if let Some(tx) = tx {
                                        if let Some(err_obj) = val.get("error") {
                                            let code = err_obj
                                                .get("code")
                                                .and_then(Value::as_i64)
                                                .unwrap_or(-32000);
                                            let message = err_obj
                                                .get("message")
                                                .and_then(Value::as_str)
                                                .unwrap_or("unknown CDP error")
                                                .to_string();
                                            let _ = tx.send(Err(CdpError::ProtocolError {
                                                code,
                                                message,
                                            }));
                                        } else {
                                            let result =
                                                val.get("result").cloned().unwrap_or(Value::Null);
                                            let _ = tx.send(Ok(result));
                                        }
                                    }
                                } else if let Some(method) =
                                    val.get("method").and_then(Value::as_str)
                                {
                                    let session_id = val
                                        .get("sessionId")
                                        .and_then(Value::as_str)
                                        .map(ToOwned::to_owned);
                                    let params =
                                        val.get("params").cloned().unwrap_or_else(|| json!({}));
                                    let _ = event_tx.send(CdpEvent {
                                        browser_epoch: epoch_now,
                                        session_id,
                                        method: method.to_string(),
                                        params,
                                    });
                                }
                            }
                        }
                        Err(ref e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                        Err(_) => {
                            settle_all_closed(
                                &reader_in_flight,
                                &reader_closed,
                                &reader_epoch,
                                &writer_budget_r,
                            );
                            break;
                        }
                    }
                }
            })
            .map_err(|e| CdpError::SpawnFailed(format!("reader thread spawn: {e}")))?;

        Ok(Arc::new(Self {
            next_id: AtomicU64::new(1),
            browser_epoch,
            closed_flag,
            in_flight,
            write_tx: Mutex::new(Some(write_tx)),
            writer_budget,
            child_pid_atomic: AtomicU32::new(spawned_pid),
            child: Mutex::new(Some(child)),
            writer_thread: Mutex::new(Some(writer_handle)),
            reader_thread: Mutex::new(Some(reader_handle)),
        }))
    }

    pub fn default_chromium_args(renderer_limit: usize) -> Vec<String> {
        let mut args = vec![
            "--headless".to_string(),
            "--remote-debugging-pipe".to_string(),
            "--window-size=1280,720".to_string(),
            "--disable-gpu".to_string(),
            "--in-process-gpu".to_string(),
            "--num-raster-threads=1".to_string(),
            "--enable-features=NetworkServiceInProcess2,NetworkServiceInProcess".to_string(),
            "--disable-dev-shm-usage".to_string(),
            "--disable-background-networking".to_string(),
            "--disable-background-timer-throttling".to_string(),
            "--disable-backgrounding-occluded-windows".to_string(),
            "--disable-breakpad".to_string(),
            "--disable-client-side-phishing-detection".to_string(),
            "--disable-component-update".to_string(),
            "--disable-default-apps".to_string(),
            "--disable-extensions".to_string(),
            "--disable-features=Translate,BackForwardCache,AcceptCHFrame,MediaRouter,OptimizationHints,IsolateOrigins,site-per-process,SpareRendererForSitePerProcess,AudioServiceOutOfProcess".to_string(),
            "--disable-site-isolation-trials".to_string(),
            "--disable-software-rasterizer".to_string(),
            "--disable-accelerated-2d-canvas".to_string(),
            "--disable-gpu-compositing".to_string(),
            "--disable-gl-drawing-for-tests".to_string(),
            "--disable-webgl".to_string(),
            "--disable-3d-apis".to_string(),
            "--disable-speech-api".to_string(),
            "--process-per-site".to_string(),
            "--disable-hang-monitor".to_string(),
            "--disable-ipc-flooding-protection".to_string(),
            "--disable-popup-blocking".to_string(),
            "--disable-prompt-on-repost".to_string(),
            "--disable-renderer-backgrounding".to_string(),
            "--disable-frame-rate-limit".to_string(),
            "--disable-gpu-vsync".to_string(),
            "--disable-sync".to_string(),
            "--force-color-profile=srgb".to_string(),
            "--hide-scrollbars".to_string(),
            "--metrics-recording-only".to_string(),
            "--mute-audio".to_string(),
            "--no-first-run".to_string(),
            "--password-store=basic".to_string(),
            "--use-mock-keychain".to_string(),
            "--disk-cache-size=1".to_string(),
            "--media-cache-size=1".to_string(),
            "--aggressive-cache-discard".to_string(),
            "--skia-font-cache-limit-mb=1".to_string(),
            "--skia-resource-cache-limit-mb=2".to_string(),
            "--js-flags=--max-semi-space-size=1,--memory-saver-mode,--optimize-for-size,--expose-gc".to_string(),
            format!(
                "--renderer-process-limit={}",
                if renderer_limit <= 3 { 1 } else { 2 }
            ),
        ];
        if cfg!(target_os = "linux") {
            args.push("--no-sandbox".to_string());
            args.push("--disable-setuid-sandbox".to_string());
        }
        args
    }

    pub fn is_closed(&self) -> bool {
        self.closed_flag.load(Ordering::Acquire)
    }

    pub fn child_pid(&self) -> Option<u32> {
        let p = self.child_pid_atomic.load(Ordering::Acquire);
        (p != 0).then_some(p)
    }

    pub async fn send_command(
        &self,
        session_id: Option<&str>,
        method: &str,
        params: Value,
        timeout: Option<Duration>,
    ) -> Result<Value, CdpError> {
        let deadline = timeout.map(|dur| (dur, Instant::now() + dur));
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let msg = if let Some(sid) = session_id {
            json!({
                "id": id,
                "sessionId": sid,
                "method": method,
                "params": params,
            })
        } else {
            json!({
                "id": id,
                "method": method,
                "params": params,
            })
        };
        // Zero-allocation exact frame sizing BEFORE acquiring `WriterBytePermit` (`R7-P1-05`)
        // so contended commands never retain large serialized `Vec<u8>` buffers outside the budget!
        let mut counter = CountingWriter(0);
        serde_json::to_writer(&mut counter, &msg)
            .map_err(|e| CdpError::InvalidInput(e.to_string()))?;
        let frame_bytes = counter.0.saturating_add(1);
        let byte_permit = self
            .writer_budget
            .acquire(frame_bytes, &self.closed_flag, method, deadline)
            .await?;

        // Allocate exact `frame_bytes` (`JSON + NUL`) AFTER permit acquisition so writing the NUL
        // delimiter never triggers an unbudgeted 2x `Vec` reallocation (`R8-P1-01`).
        let mut encoded = Vec::with_capacity(frame_bytes);
        serde_json::to_writer(&mut encoded, &msg)
            .map_err(|e| CdpError::InvalidInput(e.to_string()))?;
        encoded.push(0);
        debug_assert_eq!(encoded.len(), frame_bytes);
        debug_assert_eq!(encoded.capacity(), frame_bytes);

        if let Some((orig_dur, dl)) = deadline
            && Instant::now() >= dl
        {
            return Err(CdpError::CommandTimeout {
                method: method.to_string(),
                timeout_ms: orig_dur.as_millis() as u64,
            });
        }

        let (tx, rx) = oneshot::channel();
        {
            let mut guard = self.in_flight.lock();
            if guard.closed {
                return Err(CdpError::ConnectionClosed);
            }
            guard.pending.insert(id, tx);
        }

        // Clone async sender without holding `write_tx` mutex across `.await` (`P1-04`),
        // and drop `sender` immediately BEFORE `rx.await` so awaiting tasks never keep `write_rx` open!
        let send_outcome = {
            let sender = { self.write_tx.lock().clone() };
            let Some(sender) = sender else {
                self.in_flight.lock().pending.remove(&id);
                return Err(CdpError::ConnectionClosed);
            };

            match deadline {
                Some((orig_dur, dl)) => {
                    let rem = dl.saturating_duration_since(Instant::now());
                    match tokio::time::timeout(
                        rem,
                        sender.send(WriterMsg::Frame(encoded, byte_permit)),
                    )
                    .await
                    {
                        Ok(Ok(())) => Ok(()),
                        Ok(Err(_)) => Err(CdpError::ConnectionClosed),
                        Err(_) => Err(CdpError::CommandTimeout {
                            method: method.to_string(),
                            timeout_ms: orig_dur.as_millis() as u64,
                        }),
                    }
                }
                None => sender
                    .send(WriterMsg::Frame(encoded, byte_permit))
                    .await
                    .map_err(|_| CdpError::ConnectionClosed),
            }
        };

        if let Err(err) = send_outcome {
            self.in_flight.lock().pending.remove(&id);
            return Err(err);
        }

        match deadline {
            Some((orig_dur, dl)) => {
                let rem = dl.saturating_duration_since(Instant::now());
                match tokio::time::timeout(rem, rx).await {
                    Ok(Ok(res)) => res,
                    Ok(Err(_)) => Err(CdpError::ConnectionClosed),
                    Err(_) => {
                        self.in_flight.lock().pending.remove(&id);
                        Err(CdpError::CommandTimeout {
                            method: method.to_string(),
                            timeout_ms: orig_dur.as_millis() as u64,
                        })
                    }
                }
            }
            None => match rx.await {
                Ok(res) => res,
                Err(_) => Err(CdpError::ConnectionClosed),
            },
        }
    }

    pub fn shutdown(&self) {
        let taken_tx = { self.write_tx.lock().take() };
        settle_all_closed(
            &self.in_flight,
            &self.closed_flag,
            &self.browser_epoch,
            &self.writer_budget,
        );
        if let Some(tx) = taken_tx {
            let _ = tx.try_send(WriterMsg::Shutdown);
            drop(tx);
        }

        let pid = self.child_pid_atomic.swap(0, Ordering::AcqRel);
        if pid > 1 {
            // Stateless headless shell (`--disk-cache-size=1`): terminate the browser process group immediately.
            unsafe {
                let _ = libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
            }
        }

        let child_opt = { self.child.lock().take() };
        if let Some(mut child) = child_opt {
            let _ = child.kill();
            let _ = child.wait();
        }
        if pid > 1 {
            unsafe {
                let _ = libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
            }
        }
        if let Some(h) = { self.writer_thread.lock().take() } {
            let _ = h.join();
        }
        if let Some(h) = { self.reader_thread.lock().take() } {
            let _ = h.join();
        }
    }
}

impl Drop for CdpPipeTransport {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn write_all_eintr(file: &mut File, mut buf: &[u8]) -> std::io::Result<()> {
    while !buf.is_empty() {
        match file.write(buf) {
            Ok(0) => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::WriteZero,
                    "write zero on CDP pipe",
                ));
            }
            Ok(n) => buf = &buf[n..],
            Err(ref e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

fn settle_all_closed(
    in_flight: &Mutex<InFlightMap>,
    closed_flag: &AtomicBool,
    browser_epoch: &AtomicU64,
    writer_budget: &WriterByteBudget,
) {
    let drained: Vec<oneshot::Sender<Result<Value, CdpError>>> = {
        let mut guard = in_flight.lock();
        if guard.closed {
            return;
        }
        guard.closed = true;
        closed_flag.store(true, Ordering::Release);
        browser_epoch.fetch_add(1, Ordering::SeqCst);
        guard.pending.drain().map(|(_k, v)| v).collect()
    };
    // Wake every command awaiting writer byte-budget admission on ANY terminal transport failure (`R7-P1-04`).
    writer_budget.notify.notify_waiters();
    for tx in drained {
        let _ = tx.send(Err(CdpError::ConnectionClosed));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn pipe_eof_atomically_settles_all_in_flight_commands_and_increments_epoch() {
        // Spawn `/bin/sh -c "exit 0"` so FD 4 closes immediately with EOF.
        let epoch = Arc::new(AtomicU64::new(1));
        let (ev_tx, _ev_rx) = mpsc::unbounded_channel();
        let transport = CdpPipeTransport::spawn(
            Path::new("/bin/sh"),
            &["-c".into(), "sleep 0.05; exit 0".into()],
            Arc::clone(&epoch),
            ev_tx,
        )
        .expect("spawn sh");

        let err = transport
            .send_command(
                None,
                "Browser.getVersion",
                json!({}),
                Some(Duration::from_secs(2)),
            )
            .await
            .unwrap_err();
        assert!(matches!(err, CdpError::ConnectionClosed));
        assert!(transport.is_closed());
        assert_eq!(epoch.load(Ordering::SeqCst), 2);
        transport.shutdown();
    }

    #[tokio::test]
    async fn real_chromium_headless_shell_responds_over_fd3_fd4_pipe() {
        let bin = match resolve_headless_shell_binary() {
            Ok(b) => b,
            Err(_) if std::env::var_os("PLAYWEFT_ALLOW_NO_BROWSER").is_some() => return,
            Err(e) => panic!(
                "chromium_headless_shell required for real browser test (set PLAYWEFT_ALLOW_NO_BROWSER=1 to skip): {e}"
            ),
        };
        let epoch = Arc::new(AtomicU64::new(1));
        let (ev_tx, _ev_rx) = mpsc::unbounded_channel();
        let args = CdpPipeTransport::default_chromium_args(2);
        let transport =
            CdpPipeTransport::spawn(&bin, &args, Arc::clone(&epoch), ev_tx).expect("spawn chrome");

        let ver = transport
            .send_command(
                None,
                "Browser.getVersion",
                json!({}),
                Some(Duration::from_secs(5)),
            )
            .await
            .expect("Browser.getVersion");
        let product = ver.get("product").and_then(Value::as_str).unwrap_or("");
        assert!(!product.is_empty(), "expected non-empty product, got {ver}");
        transport.shutdown();
    }

    #[tokio::test]
    async fn writer_byte_budget_allows_exclusive_large_frame_and_waits_for_backpressure() {
        // R6-P1-01: Single valid commands > 128 MiB (up to 256 MiB) pass through exclusively
        // when the writer queue is empty, concurrent commands wait with deadline-aware backpressure,
        // and permits reclaim byte capacity deterministically on drop.
        let budget = Arc::new(WriterByteBudget::new());
        let closed = Arc::new(AtomicBool::new(false));
        let large_140m = 140 * 1024 * 1024;
        let small_10m = 10 * 1024 * 1024;

        // 1. Oversized (> 256 MiB) is rejected as InvalidInput immediately
        let over_err = budget
            .acquire(
                MAX_SINGLE_COMMAND_BYTES + 1,
                &closed,
                "Runtime.evaluate",
                Some((
                    Duration::from_secs(1),
                    Instant::now() + Duration::from_secs(1),
                )),
            )
            .await
            .err()
            .expect("oversized frame must fail");
        assert!(matches!(over_err, CdpError::InvalidInput(_)));

        // 2. Exclusive 140 MiB command succeeds when queue is empty
        let large_permit = budget
            .acquire(
                large_140m,
                &closed,
                "Runtime.evaluate",
                Some((
                    Duration::from_secs(1),
                    Instant::now() + Duration::from_secs(1),
                )),
            )
            .await
            .expect("140 MiB command must pass when queue is empty");
        assert_eq!(budget.current_queued(), large_140m);

        // 3. Concurrent 10 MiB command waits under backpressure and times out cleanly if deadline expires
        let timeout_err = budget
            .acquire(
                small_10m,
                &closed,
                "Page.navigate",
                Some((
                    Duration::from_millis(40),
                    Instant::now() + Duration::from_millis(40),
                )),
            )
            .await
            .err()
            .expect("contended acquire must time out");
        assert!(matches!(timeout_err, CdpError::CommandTimeout { .. }));

        // 4. Releasing the 140 MiB permit wakes a waiting concurrent command immediately
        let b2 = Arc::clone(&budget);
        let c2 = Arc::clone(&closed);
        let waiter = tokio::spawn(async move {
            b2.acquire(
                small_10m,
                &c2,
                "Runtime.evaluate",
                Some((
                    Duration::from_secs(2),
                    Instant::now() + Duration::from_secs(2),
                )),
            )
            .await
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        drop(large_permit);
        let small_permit = waiter
            .await
            .expect("join")
            .expect("woken after large permit drop");
        assert_eq!(budget.current_queued(), small_10m);
        drop(small_permit);
        assert_eq!(budget.current_queued(), 0);

        // 5. R7-P2-01: Already-expired deadline MUST fail even when the writer queue is empty!
        let expired_dl = Instant::now()
            .checked_sub(Duration::from_millis(5))
            .unwrap();
        let expired_err = budget
            .acquire(
                1024,
                &closed,
                "Runtime.evaluate",
                Some((Duration::from_millis(1), expired_dl)),
            )
            .await
            .err()
            .expect("expired deadline must fail on empty budget");
        assert!(matches!(expired_err, CdpError::CommandTimeout { .. }));
        assert_eq!(budget.current_queued(), 0);

        // 6. R7-P1-04: Terminal `settle_all_closed` MUST wake blocked no-deadline waiters with ConnectionClosed
        //    even while the first large permit is still held!
        let held_permit = budget
            .acquire(large_140m, &closed, "Runtime.evaluate", None)
            .await
            .expect("acquire held large permit");
        let b3 = Arc::clone(&budget);
        let c3 = Arc::clone(&closed);
        let blocked_waiter =
            tokio::spawn(async move { b3.acquire(small_10m, &c3, "Page.navigate", None).await });
        tokio::time::sleep(Duration::from_millis(20)).await;
        let in_flight = Mutex::new(InFlightMap {
            closed: false,
            pending: HashMap::new(),
        });
        let epoch = AtomicU64::new(1);
        settle_all_closed(&in_flight, &closed, &epoch, &budget);
        let closed_err = tokio::time::timeout(Duration::from_secs(1), blocked_waiter)
            .await
            .expect("waiter must wake promptly on transport closure")
            .expect("join")
            .err()
            .expect("must return ConnectionClosed");
        assert!(matches!(closed_err, CdpError::ConnectionClosed));
        drop(held_permit);
        assert_eq!(budget.current_queued(), 0);

        // 7. R8-P1-01: Pre-sized `JSON + NUL` buffer has exact capacity == len with zero reallocation.
        let sample =
            json!({ "id": 42, "method": "Runtime.evaluate", "params": { "expression": "1+1" } });
        let mut c = CountingWriter(0);
        serde_json::to_writer(&mut c, &sample).expect("count");
        let exact_bytes = c.0 + 1;
        let mut buf = Vec::with_capacity(exact_bytes);
        serde_json::to_writer(&mut buf, &sample).expect("encode");
        buf.push(0);
        assert_eq!(buf.len(), exact_bytes);
        assert_eq!(buf.capacity(), exact_bytes);
        assert_eq!(buf.last(), Some(&0u8));
    }
}
