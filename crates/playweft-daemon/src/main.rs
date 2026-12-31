//! `playweftd` single-instance warm browser daemon (`docs/02` §2.1-2.2 & §3.2).
//!
//! Guarantees:
//! - Single-instance `flock(daemon.lock, LOCK_EX | LOCK_NB)` inside a `0700` user-private directory.
//! - Same-UID peer credential verification (`UnixStream::peer_cred`) + version/ABI handshake.
//! - Connection-scoped `run_id` lease tracking: client disconnect or `SIGKILL` UDS EOF immediately
//!   closes all `PortHandle`s owned by that run, releasing `BrowserContext`s, `LargeBlob`s, and FDs.
//! - 1 Worker Port = 1 dedicated UDS binary stream (`TransportControl::ReadBlob` streamed in <=64 KiB chunks).
//! - Idle TTL auto-shutdown with clean socket/metadata unlink.

use bytes::Bytes;
use parking_lot::Mutex;
use playweft::{ERR_BACKPRESSURE, Engine, EngineConfig};
use playweft_protocol::{
    CompletionHeader, FrameKind, HEADER_LEN, INLINE_THRESHOLD, LARGE_BLOB_REF_LEN, LargeBlobRef,
    OpcodeKind, RequestHeader, StorageMode, TransportControl, WireStatus,
};
use serde::Deserialize;
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::env;
use std::fs::{self, DirBuilder, File, OpenOptions, Permissions};
use std::io::Write as _;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, BufWriter};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{Notify, mpsc};

const ABI_VERSION: u32 = 1;
const DEFAULT_IDLE_TIMEOUT_MS: u64 = 300_000;
const MAX_HANDSHAKE_LINE_BYTES: usize = 512 * 1024;
const MAX_CONTROL_LINE_BYTES: usize = 64 * 1024;

struct RunLease {
    ports: Mutex<HashSet<u64>>,
    closed: AtomicBool,
}

struct DaemonState {
    euid: u32,
    started_at: Instant,
    engine: Arc<Engine>,
    run_reconfig_gate: tokio::sync::Mutex<()>,
    active_runs: AtomicUsize,
    last_idle_ms: AtomicU64,
    next_run_seq: AtomicU64,
    runs_by_token: Mutex<HashMap<String, Arc<RunLease>>>,
    shutdown_flag: AtomicBool,
    shutdown_notify: Notify,
}

impl DaemonState {
    fn now_ms(&self) -> u64 {
        self.started_at.elapsed().as_millis() as u64
    }

    fn cleanup_run_token(&self, token: &str) {
        if let Some(lease) = self.runs_by_token.lock().remove(token) {
            lease.closed.store(true, Ordering::Release);
            let handles: Vec<u64> = lease.ports.lock().drain().collect();
            for ph in handles {
                self.engine.close_port(ph);
            }
        }
    }
}

struct ActiveRunGuard {
    state: Arc<DaemonState>,
    token: Option<String>,
}

impl Drop for ActiveRunGuard {
    fn drop(&mut self) {
        if let Some(ref tok) = self.token {
            self.state.cleanup_run_token(tok);
        }
        let prev = self.state.active_runs.fetch_sub(1, Ordering::AcqRel);
        if prev == 1 {
            self.state
                .last_idle_ms
                .store(self.state.now_ms(), Ordering::Release);
            if !self.state.shutdown_flag.load(Ordering::Acquire) {
                let st = Arc::clone(&self.state);
                self.state.engine.rt_handle().spawn(async move {
                    let _reconfig = st.run_reconfig_gate.lock().await;
                    if st.active_runs.load(Ordering::Acquire) == 0
                        && !st.shutdown_flag.load(Ordering::Acquire)
                    {
                        st.engine.refresh_idle_warm_pool().await;
                    }
                });
            }
        }
    }
}

#[derive(Debug, Deserialize)]
struct HandshakeLine {
    kind: String,
    #[serde(default)]
    version: String,
    #[serde(default)]
    abi_version: u32,
    #[serde(default)]
    session_token: String,
    #[serde(default = "default_one")]
    renderer_limit: usize,
    #[serde(default = "default_one")]
    warm_target: usize,
    #[serde(default = "default_timeout")]
    default_timeout_ms: u64,
    #[serde(default)]
    microkernel_source: String,
    #[serde(default)]
    global_workers_cap: Option<usize>,
}

fn default_one() -> usize {
    1
}
fn default_timeout() -> u64 {
    30_000
}

#[derive(Debug, Deserialize)]
struct ControlCmd {
    cmd: String,
    #[serde(default)]
    active_total: usize,
    #[serde(default)]
    completed_delta: usize,
    #[serde(default)]
    bun_lag_us: u32,
    #[serde(default)]
    port_handle: String,
}

fn query_host_mem_mb() -> f64 {
    #[cfg(target_os = "macos")]
    {
        let mut memsize: u64 = 0;
        let mut len = std::mem::size_of::<u64>();
        let name = c"hw.memsize";
        // SAFETY: `memsize` and `len` point to valid stack variables sized for `hw.memsize` (`u64`).
        let rc = unsafe {
            libc::sysctlbyname(
                name.as_ptr(),
                (&raw mut memsize).cast(),
                &raw mut len,
                std::ptr::null_mut(),
                0,
            )
        };
        if rc == 0 && memsize > 0 {
            return (memsize as f64) / (1024.0 * 1024.0);
        }
    }
    #[cfg(target_os = "linux")]
    {
        if let Ok(raw) = fs::read_to_string("/proc/meminfo") {
            for line in raw.lines() {
                if let Some(rest) = line.strip_prefix("MemTotal:")
                    && let Some(kb_str) = rest.split_whitespace().next()
                    && let Ok(kb) = kb_str.parse::<f64>()
                    && kb > 0.0
                {
                    return kb / 1024.0;
                }
            }
        }
    }
    16_384.0
}

fn resolve_secure_daemon_dir(euid: u32) -> Result<PathBuf, String> {
    let dir = match env::var("PLAYWEFT_DAEMON_DIR") {
        Ok(v) if !v.trim().is_empty() => PathBuf::from(v.trim()),
        _ => PathBuf::from(format!("/tmp/playweft-{euid}")),
    };
    let sock = dir.join("daemon.sock");
    if sock.as_os_str().len() >= 100 {
        return Err(format!(
            "daemon socket path exceeds Unix domain socket sun_path limit: {}",
            sock.display()
        ));
    }
    if !dir.exists() {
        let mut builder = DirBuilder::new();
        builder.mode(0o700).recursive(true);
        let _ = builder.create(&dir);
    }
    let meta = fs::symlink_metadata(&dir)
        .map_err(|e| format!("failed to stat daemon dir {}: {e}", dir.display()))?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(format!(
            "daemon dir {} must be a real directory (not a symlink)",
            dir.display()
        ));
    }
    if meta.uid() != euid {
        return Err(format!(
            "daemon dir {} is owned by uid {} (expected {})",
            dir.display(),
            meta.uid(),
            euid
        ));
    }
    if (meta.permissions().mode() & 0o077) != 0 {
        fs::set_permissions(&dir, Permissions::from_mode(0o700))
            .map_err(|e| format!("failed to chmod 0700 {}: {e}", dir.display()))?;
    }
    let verified = fs::symlink_metadata(&dir)
        .map_err(|e| format!("failed to re-stat daemon dir {}: {e}", dir.display()))?;
    if verified.file_type().is_symlink()
        || verified.uid() != euid
        || (verified.permissions().mode() & 0o077) != 0
    {
        return Err(format!(
            "daemon dir {} failed 0700 validation",
            dir.display()
        ));
    }
    Ok(dir)
}

fn acquire_single_instance_lock(dir: &Path) -> Result<Option<File>, String> {
    let lock_path = dir.join("daemon.lock");
    let file = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .mode(0o600)
        .open(&lock_path)
        .map_err(|e| format!("failed to open {}: {e}", lock_path.display()))?;
    // SAFETY: `file` is a valid open descriptor; non-blocking exclusive flock serializes daemon instances.
    let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if rc == 0 {
        return Ok(Some(file));
    }
    let err = std::io::Error::last_os_error();
    if err.kind() == std::io::ErrorKind::WouldBlock
        || err.raw_os_error() == Some(libc::EWOULDBLOCK)
        || err.raw_os_error() == Some(libc::EAGAIN)
    {
        Ok(None)
    } else {
        Err(format!("flock failed on {}: {err}", lock_path.display()))
    }
}

fn write_daemon_metadata(dir: &Path, sock_path: &Path) -> Result<PathBuf, String> {
    let meta_path = dir.join("daemon.json");
    let tmp_path = dir.join(format!("daemon.json.tmp.{}", std::process::id()));
    let body = serde_json::to_vec(&json!({
        "pid": std::process::id(),
        "version": env!("CARGO_PKG_VERSION"),
        "abi_version": ABI_VERSION,
        "socket_path": sock_path.to_string_lossy(),
    }))
    .map_err(|e| e.to_string())?;
    {
        let mut f = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp_path)
            .map_err(|e| format!("failed to create {}: {e}", tmp_path.display()))?;
        f.write_all(&body).map_err(|e| e.to_string())?;
        f.flush().map_err(|e| e.to_string())?;
    }
    fs::rename(&tmp_path, &meta_path)
        .map_err(|e| format!("failed to publish {}: {e}", meta_path.display()))?;
    Ok(meta_path)
}

async fn read_bounded_line<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
    max_bytes: usize,
) -> Result<Option<Vec<u8>>, String> {
    let mut out = Vec::with_capacity(256);
    loop {
        let available = reader.fill_buf().await.map_err(|e| e.to_string())?;
        if available.is_empty() {
            if out.is_empty() {
                return Ok(None);
            }
            return Err("unexpected EOF before newline".into());
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            if out.len() + pos > max_bytes {
                return Err("line exceeded maximum byte limit".into());
            }
            out.extend_from_slice(&available[..pos]);
            reader.consume(pos + 1);
            return Ok(Some(out));
        }
        if out.len() + available.len() > max_bytes {
            return Err("line exceeded maximum byte limit".into());
        }
        let n = available.len();
        out.extend_from_slice(available);
        reader.consume(n);
    }
}

fn encode_inline_completion_frame(
    status: WireStatus,
    req_id: u32,
    target_seq: u32,
    payload: &[u8],
) -> Vec<u8> {
    let hdr = CompletionHeader {
        frame_kind: FrameKind::CommandResult,
        storage_mode: StorageMode::Inline,
        status,
        req_id,
        slot_id: 0,
        slot_gen: 0,
        target_seq,
        elapsed_us: 1,
        wire_len: payload.len() as u32,
    };
    let mut out = vec![0u8; HEADER_LEN + payload.len()];
    let mut h = [0u8; HEADER_LEN];
    hdr.encode_into(&mut h);
    out[..HEADER_LEN].copy_from_slice(&h);
    out[HEADER_LEN..].copy_from_slice(payload);
    out
}

async fn handle_client(stream: UnixStream, state: Arc<DaemonState>) {
    let Ok(cred) = stream.peer_cred() else {
        return;
    };
    if cred.uid() != state.euid {
        return;
    }

    let (read_half, write_half) = stream.into_split();
    let mut reader = BufReader::with_capacity(64 * 1024, read_half);
    let mut writer = BufWriter::with_capacity(64 * 1024, write_half);

    let Ok(Ok(Some(line_bytes))) = tokio::time::timeout(
        Duration::from_secs(3),
        read_bounded_line(&mut reader, MAX_HANDSHAKE_LINE_BYTES),
    )
    .await
    else {
        return;
    };

    let Ok(hs) = serde_json::from_slice::<HandshakeLine>(&line_bytes) else {
        let _ = writer
            .write_all(b"{\"ok\":false,\"error\":\"invalid handshake JSON\"}\n")
            .await;
        let _ = writer.flush().await;
        return;
    };

    match hs.kind.as_str() {
        "ping" => {
            let resp = json!({
                "ok": true,
                "pid": std::process::id(),
                "version": env!("CARGO_PKG_VERSION"),
                "abi_version": ABI_VERSION,
                "active_runs": state.active_runs.load(Ordering::Acquire),
            });
            if let Ok(mut b) = serde_json::to_vec(&resp) {
                b.push(b'\n');
                let _ = writer.write_all(&b).await;
                let _ = writer.flush().await;
            }
        }
        "shutdown" => {
            let _ = writer.write_all(b"{\"ok\":true}\n").await;
            let _ = writer.flush().await;
            state.shutdown_flag.store(true, Ordering::Release);
            state.shutdown_notify.notify_waiters();
        }
        "control_init" => {
            if hs.version != env!("CARGO_PKG_VERSION") || hs.abi_version != ABI_VERSION {
                let resp = json!({
                    "ok": false,
                    "code": "VERSION_MISMATCH",
                    "daemon_version": env!("CARGO_PKG_VERSION"),
                    "abi_version": ABI_VERSION,
                });
                if let Ok(mut b) = serde_json::to_vec(&resp) {
                    b.push(b'\n');
                    let _ = writer.write_all(&b).await;
                    let _ = writer.flush().await;
                }
                return;
            }

            if hs.microkernel_source.is_empty() && !state.engine.has_microkernel_source() {
                let resp = json!({
                    "ok": false,
                    "code": "NEED_MICROKERNEL",
                    "error": "microkernel_source required for cold daemon",
                });
                if let Ok(mut b) = serde_json::to_vec(&resp) {
                    b.push(b'\n');
                    let _ = writer.write_all(&b).await;
                    let _ = writer.flush().await;
                }
                return;
            }

            let mut run_guard = {
                let _reconfig = state.run_reconfig_gate.lock().await;
                let was_idle = state.active_runs.fetch_add(1, Ordering::AcqRel) == 0;
                let guard = ActiveRunGuard {
                    state: Arc::clone(&state),
                    token: None,
                };
                match state
                    .engine
                    .warm_or_reconfigure_browser(
                        hs.renderer_limit.max(1),
                        hs.warm_target,
                        hs.default_timeout_ms,
                        hs.microkernel_source,
                        hs.global_workers_cap,
                        was_idle,
                    )
                    .await
                {
                    Ok(browser_pid) => {
                        if was_idle {
                            state.engine.reset_peak_active_leases();
                        }
                        let seq = state.next_run_seq.fetch_add(1, Ordering::Relaxed);
                        let nonce = (std::process::id() as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15)
                            ^ state.started_at.elapsed().as_nanos() as u64;
                        let token = format!("pw_tok_{seq}_{nonce:016x}");
                        state.runs_by_token.lock().insert(
                            token.clone(),
                            Arc::new(RunLease {
                                ports: Mutex::new(HashSet::new()),
                                closed: AtomicBool::new(false),
                            }),
                        );
                        let initial_cap = state.engine.recommend_target_concurrency(0, 0, 0);
                        let resp = json!({
                            "ok": true,
                            "session_token": token,
                            "daemon_pid": std::process::id(),
                            "browser_pid": browser_pid,
                            "initial_cap": initial_cap,
                        });
                        if let Ok(mut b) = serde_json::to_vec(&resp) {
                            b.push(b'\n');
                            if writer.write_all(&b).await.is_err() || writer.flush().await.is_err()
                            {
                                state.cleanup_run_token(&token);
                                return;
                            }
                        }
                        let mut armed = guard;
                        armed.token = Some(token);
                        armed
                    }
                    Err(e) => {
                        let resp = json!({
                            "ok": false,
                            "error": e.to_string(),
                        });
                        if let Ok(mut b) = serde_json::to_vec(&resp) {
                            b.push(b'\n');
                            let _ = writer.write_all(&b).await;
                            let _ = writer.flush().await;
                        }
                        return;
                    }
                }
            };

            let token = run_guard.token.clone().unwrap_or_default();
            while let Ok(Some(cmd_line)) =
                read_bounded_line(&mut reader, MAX_CONTROL_LINE_BYTES).await
            {
                let Ok(cmd) = serde_json::from_slice::<ControlCmd>(&cmd_line) else {
                    break;
                };
                match cmd.cmd.as_str() {
                    "target_concurrency" => {
                        let rc = state.engine.recommend_target_concurrency(
                            cmd.active_total,
                            cmd.completed_delta,
                            cmd.bun_lag_us,
                        );
                        let resp = json!({ "ok": true, "rc": rc });
                        if let Ok(mut b) = serde_json::to_vec(&resp) {
                            b.push(b'\n');
                            if writer.write_all(&b).await.is_err() || writer.flush().await.is_err()
                            {
                                break;
                            }
                        }
                    }
                    "close_port" => {
                        if let Ok(ph) = cmd.port_handle.parse::<u64>() {
                            let owned = state
                                .runs_by_token
                                .lock()
                                .get(&token)
                                .is_some_and(|l| l.ports.lock().remove(&ph));
                            if owned {
                                state.engine.close_port(ph);
                            }
                        }
                        if writer.write_all(b"{\"ok\":true}\n").await.is_err()
                            || writer.flush().await.is_err()
                        {
                            break;
                        }
                    }
                    "run_finish" => {
                        let peak = state.engine.peak_active_leases();
                        state.cleanup_run_token(&token);
                        run_guard.token = None;
                        let resp = json!({
                            "ok": true,
                            "peak_active_leases": peak,
                        });
                        if let Ok(mut b) = serde_json::to_vec(&resp) {
                            b.push(b'\n');
                            let _ = writer.write_all(&b).await;
                            let _ = writer.flush().await;
                        }
                        break;
                    }
                    _ => {
                        let _ = writer
                            .write_all(b"{\"ok\":false,\"error\":\"unknown cmd\"}\n")
                            .await;
                        let _ = writer.flush().await;
                    }
                }
            }
        }
        "port_open" => {
            let Some(lease) = ({ state.runs_by_token.lock().get(&hs.session_token).cloned() })
            else {
                let _ = writer
                    .write_all(b"{\"ok\":false,\"error\":\"invalid session_token\"}\n")
                    .await;
                let _ = writer.flush().await;
                return;
            };
            let (port_handle, comp_notify) = match state.engine.open_port_uds() {
                Ok(pair) => pair,
                Err(e) => {
                    let resp = json!({ "ok": false, "error": e });
                    if let Ok(mut b) = serde_json::to_vec(&resp) {
                        b.push(b'\n');
                        let _ = writer.write_all(&b).await;
                        let _ = writer.flush().await;
                    }
                    return;
                }
            };
            {
                let mut ports = lease.ports.lock();
                if lease.closed.load(Ordering::Acquire) {
                    drop(ports);
                    state.engine.close_port(port_handle);
                    return;
                }
                ports.insert(port_handle);
            }

            let resp = json!({
                "ok": true,
                "port_handle": port_handle.to_string(),
            });
            if let Ok(mut b) = serde_json::to_vec(&resp) {
                b.push(b'\n');
                if writer.write_all(&b).await.is_err() || writer.flush().await.is_err() {
                    lease.ports.lock().remove(&port_handle);
                    state.engine.close_port(port_handle);
                    return;
                }
            }

            let (extra_tx, mut extra_rx) = mpsc::unbounded_channel::<Vec<u8>>();
            let eng_writer = Arc::clone(&state.engine);
            let notify_writer = Arc::clone(&comp_notify);
            let writer_task = tokio::spawn(async move {
                let mut drain_buf = vec![0u8; 64 * 1024 + HEADER_LEN];
                loop {
                    let notified = notify_writer.notified();
                    tokio::pin!(notified);
                    notified.as_mut().enable();

                    let mut wrote_any = false;
                    while let Ok(extra_frame) = extra_rx.try_recv() {
                        if writer.write_all(&extra_frame).await.is_err() {
                            return;
                        }
                        wrote_any = true;
                    }

                    loop {
                        let rc = eng_writer.drain_port(port_handle, &mut drain_buf);
                        if rc == isize::MIN {
                            let _ = writer.flush().await;
                            return;
                        }
                        if rc == 0 {
                            break;
                        }
                        if rc < 0 {
                            let need = (-rc) as usize;
                            drain_buf.resize(need.max(drain_buf.len() * 2), 0);
                            continue;
                        }
                        if writer.write_all(&drain_buf[..(rc as usize)]).await.is_err() {
                            return;
                        }
                        wrote_any = true;
                    }

                    if wrote_any && writer.flush().await.is_err() {
                        return;
                    }

                    tokio::select! {
                        _ = notified => {}
                        maybe_extra = extra_rx.recv() => {
                            match maybe_extra {
                                Some(frame) => {
                                    if writer.write_all(&frame).await.is_err()
                                        || writer.flush().await.is_err()
                                    {
                                        return;
                                    }
                                }
                                None => {
                                    let _ = writer.flush().await;
                                    return;
                                }
                            }
                        }
                    }
                }
            });

            let mut frame_buf = vec![0u8; 4096];
            loop {
                let mut hdr_bytes = [0u8; HEADER_LEN];
                if reader.read_exact(&mut hdr_bytes).await.is_err() {
                    break;
                }
                let Ok(hdr) = RequestHeader::decode(&hdr_bytes) else {
                    break;
                };
                let total_len = HEADER_LEN + (hdr.wire_len as usize);
                if frame_buf.len() < total_len {
                    frame_buf.resize(total_len, 0);
                }
                frame_buf[..HEADER_LEN].copy_from_slice(&hdr_bytes);
                if hdr.wire_len > 0
                    && reader
                        .read_exact(&mut frame_buf[HEADER_LEN..total_len])
                        .await
                        .is_err()
                {
                    break;
                }

                // UDS-specific `TransportControl::ReadBlob` (`docs/02` §2.2.3): streams `<= 64 KiB` chunks and destroys blob!
                if hdr.opcode == OpcodeKind::Transport(TransportControl::ReadBlob) {
                    if hdr.wire_len as usize != LARGE_BLOB_REF_LEN {
                        let err_frame = encode_inline_completion_frame(
                            WireStatus::InputErr,
                            hdr.req_id,
                            0,
                            b"{\"error\":\"invalid ReadBlob ref length\"}",
                        );
                        let _ = extra_tx.send(err_frame);
                        continue;
                    }
                    let Ok(bref) = LargeBlobRef::decode(&frame_buf[HEADER_LEN..total_len]) else {
                        break;
                    };
                    let mut blob = vec![0u8; bref.logical_len as usize];
                    let taken =
                        state
                            .engine
                            .take_blob(port_handle, bref.blob_id, bref.blob_gen, &mut blob);
                    if taken < 0 {
                        let err_frame = encode_inline_completion_frame(
                            WireStatus::InputErr,
                            hdr.req_id,
                            0,
                            Bytes::from(format!("{{\"error\":\"ERR_BLOB_GONE ({taken})\"}}"))
                                .as_ref(),
                        );
                        let _ = extra_tx.send(err_frame);
                    } else if blob.is_empty() {
                        let ok_frame =
                            encode_inline_completion_frame(WireStatus::Ok, hdr.req_id, 0, &[]);
                        let _ = extra_tx.send(ok_frame);
                    } else {
                        let chunks: Vec<&[u8]> = blob.chunks(INLINE_THRESHOLD).collect();
                        let total_chunks = chunks.len();
                        for (idx, chunk) in chunks.into_iter().enumerate() {
                            let rem = (total_chunks - 1 - idx) as u32;
                            let frame = encode_inline_completion_frame(
                                WireStatus::Ok,
                                hdr.req_id,
                                rem,
                                chunk,
                            );
                            if extra_tx.send(frame).is_err() {
                                break;
                            }
                        }
                    }
                    continue;
                }

                loop {
                    let notified = comp_notify.notified();
                    tokio::pin!(notified);
                    notified.as_mut().enable();
                    let rc = state
                        .engine
                        .submit_frame(port_handle, &frame_buf[..total_len]);
                    if rc == 0 {
                        break;
                    }
                    if rc == ERR_BACKPRESSURE {
                        let _ = tokio::time::timeout(Duration::from_millis(5), notified).await;
                        continue;
                    }
                    // Terminal port/protocol error
                    let err_msg = format!("{{\"error\":\"submit_frame failed ({rc})\"}}");
                    let err_frame = encode_inline_completion_frame(
                        WireStatus::InputErr,
                        hdr.req_id,
                        0,
                        err_msg.as_bytes(),
                    );
                    let _ = extra_tx.send(err_frame);
                    break;
                }
            }

            drop(extra_tx);
            lease.ports.lock().remove(&port_handle);
            state.engine.close_port(port_handle);
            let _ = tokio::time::timeout(Duration::from_secs(1), writer_task).await;
        }
        _ => {
            let _ = writer
                .write_all(b"{\"ok\":false,\"error\":\"unknown handshake kind\"}\n")
                .await;
            let _ = writer.flush().await;
        }
    }
}

fn main() {
    // SAFETY: `geteuid` is thread-safe and has no preconditions.
    let euid = unsafe { libc::geteuid() };
    let daemon_dir = match resolve_secure_daemon_dir(euid) {
        Ok(d) => d,
        Err(e) => {
            eprintln!("playweftd: {e}");
            std::process::exit(1);
        }
    };

    let Some(_lock_file) = (match acquire_single_instance_lock(&daemon_dir) {
        Ok(opt) => opt,
        Err(e) => {
            eprintln!("playweftd: {e}");
            std::process::exit(1);
        }
    }) else {
        // Another instance already holds `daemon.lock`.
        return;
    };

    let sock_path = daemon_dir.join("daemon.sock");
    let _ = fs::remove_file(&sock_path);

    let cpu_cores = std::thread::available_parallelism()
        .map(|n| n.get() as f64)
        .unwrap_or(4.0);
    let total_mem_mb = query_host_mem_mb();

    let engine = match Engine::init(EngineConfig {
        lazy_browser: true,
        cpu_cores: Some(cpu_cores),
        total_mem_mb: Some(total_mem_mb),
        ..EngineConfig::default()
    }) {
        Ok(eng) => eng,
        Err(code) => {
            eprintln!("playweftd: Engine::init failed ({code})");
            std::process::exit(1);
        }
    };

    let idle_timeout_ms = env::var("PLAYWEFT_DAEMON_IDLE_MS")
        .ok()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .filter(|&v| v > 0)
        .unwrap_or(DEFAULT_IDLE_TIMEOUT_MS);

    let rt_handle = engine.rt_handle().clone();
    let state = Arc::new(DaemonState {
        euid,
        started_at: Instant::now(),
        engine: Arc::clone(&engine),
        run_reconfig_gate: tokio::sync::Mutex::new(()),
        active_runs: AtomicUsize::new(0),
        last_idle_ms: AtomicU64::new(0),
        next_run_seq: AtomicU64::new(1),
        runs_by_token: Mutex::new(HashMap::new()),
        shutdown_flag: AtomicBool::new(false),
        shutdown_notify: Notify::new(),
    });

    let meta_path_opt = rt_handle.block_on(async {
        let listener = match UnixListener::bind(&sock_path) {
            Ok(l) => l,
            Err(e) => {
                eprintln!("playweftd: failed to bind {}: {e}", sock_path.display());
                std::process::exit(1);
            }
        };
        let _ = fs::set_permissions(&sock_path, Permissions::from_mode(0o600));
        let meta_path = match write_daemon_metadata(&daemon_dir, &sock_path) {
            Ok(p) => p,
            Err(e) => {
                eprintln!("playweftd: {e}");
                let _ = fs::remove_file(&sock_path);
                std::process::exit(1);
            }
        };

        let idle_state = Arc::clone(&state);
        tokio::spawn(async move {
            let check_ms = (idle_timeout_ms / 4).clamp(50, 5_000);
            let mut ticker = tokio::time::interval(Duration::from_millis(check_ms));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                ticker.tick().await;
                if idle_state.shutdown_flag.load(Ordering::Acquire) {
                    break;
                }
                if idle_state.active_runs.load(Ordering::Acquire) == 0 {
                    let idle_since = idle_state.last_idle_ms.load(Ordering::Acquire);
                    if idle_state.now_ms().saturating_sub(idle_since) >= idle_timeout_ms {
                        idle_state.shutdown_flag.store(true, Ordering::Release);
                        idle_state.shutdown_notify.notify_waiters();
                        break;
                    }
                }
            }
        });

        loop {
            let shutdown_wait = state.shutdown_notify.notified();
            tokio::pin!(shutdown_wait);
            shutdown_wait.as_mut().enable();
            if state.shutdown_flag.load(Ordering::Acquire) {
                break;
            }
            tokio::select! {
                _ = &mut shutdown_wait => break,
                acc = listener.accept() => {
                    if let Ok((stream, _)) = acc {
                        let st = Arc::clone(&state);
                        tokio::spawn(async move {
                            handle_client(stream, st).await;
                        });
                    }
                }
            }
        }

        Some(meta_path)
    });

    if let Some(meta_path) = meta_path_opt {
        let _ = fs::remove_file(meta_path);
    }
    let _ = fs::remove_file(&sock_path);
    engine.shutdown();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secure_daemon_dir_creates_0700_and_single_instance_lock_blocks_second_holder() {
        let euid = unsafe { libc::geteuid() };
        let tmp = PathBuf::from(format!("/tmp/pw-dtest-{}-{}", euid, std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        unsafe {
            env::set_var("PLAYWEFT_DAEMON_DIR", &tmp);
        }
        let dir = resolve_secure_daemon_dir(euid).expect("resolve 0700 dir");
        let meta = fs::symlink_metadata(&dir).unwrap();
        assert_eq!(meta.permissions().mode() & 0o777, 0o700);

        let first = acquire_single_instance_lock(&dir)
            .expect("first flock")
            .expect("must acquire first lock");
        let second = acquire_single_instance_lock(&dir).expect("second flock");
        assert!(
            second.is_none(),
            "second non-blocking flock must return None"
        );
        drop(first);
        let third = acquire_single_instance_lock(&dir).expect("third flock");
        assert!(third.is_some(), "lock must be re-acquirable after drop");
        drop(third);
        let _ = fs::remove_dir_all(&tmp);
        unsafe {
            env::remove_var("PLAYWEFT_DAEMON_DIR");
        }
    }
}
