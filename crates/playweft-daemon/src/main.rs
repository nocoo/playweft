//! `playweftd` single-instance warm browser daemon (`docs/02` §2.1-2.2 & §3.2).
//!
//! Guarantees:
//! - Single-instance `flock(daemon.lock, LOCK_EX | LOCK_NB)` inside a `0700` user-private directory.
//! - Same-UID peer credential verification (`UnixStream::peer_cred`) + version/ABI/fingerprint handshake.
//! - Linearized lifecycle state machine (`Idle | Starting | Active | ShuttingDown`) serializing
//!   admission, browser reconfiguration, idle timestamp updates, and TTL shutdown (`P1-06`, `P1-07`).
//! - Cryptographic SHA-256 microkernel & configuration fingerprint verification (`P1-03`) + 128-bit
//!   OS CSPRNG session tokens (`P2-06`).
//! - Connection-scoped `RunLease`: client disconnect or `SIGKILL` UDS EOF immediately closes all
//!   `PortHandle`s owned by that run, releasing `BrowserContext`s, `LargeBlob`s, and FDs.
//! - Non-blocking UDS `port_open` (`P1-05`, `P2-01`, `P2-02`): bounded `ReadBlob` streaming without
//!   untrusted pre-allocation, coupled reader/writer task lifetimes, and non-blocking server-side
//!   backpressure queue so `OpCancel`, `OpRouteDecision`, and `ReadBlob` never suffer head-of-line blocking.

use parking_lot::Mutex;
use playweft::{ERR_BACKPRESSURE, Engine, EngineConfig};
use playweft_protocol::{
    CompletionHeader, FrameKind, HEADER_LEN, INLINE_THRESHOLD, LARGE_BLOB_REF_LEN, LargeBlobRef,
    OpcodeKind, RequestHeader, StorageMode, TransportControl, WireStatus,
};
use serde::Deserialize;
use serde_json::json;
use std::collections::{HashMap, HashSet, VecDeque};
use std::env;
use std::fs::{self, DirBuilder, File, OpenOptions, Permissions};
use std::io::{Read as _, Write as _};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, BufWriter};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{Notify, mpsc};

const ABI_VERSION: u32 = 1;
const DEFAULT_IDLE_TIMEOUT_MS: u64 = 300_000;
const MAX_HANDSHAKE_LINE_BYTES: usize = 512 * 1024;
const MAX_CONTROL_LINE_BYTES: usize = 64 * 1024;
const MAX_SERVER_PENDING_BUSINESS: usize = 256;
const EXTRA_FRAME_CHAN_CAP: usize = 32;

struct RunLease {
    ports: Mutex<HashSet<u64>>,
    closed: AtomicBool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum LifecyclePhase {
    Idle { idle_since_ms: u64 },
    Starting,
    Active { token: String },
    ShuttingDown,
}

struct DaemonLifecycle {
    phase: LifecyclePhase,
    mk_hash: String,
    config_fingerprint: String,
}

struct DaemonState {
    euid: u32,
    started_at: Instant,
    engine: Arc<Engine>,
    lifecycle: Mutex<DaemonLifecycle>,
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
        let mut idle_stamp = None;
        {
            let mut lc = self.state.lifecycle.lock();
            if matches!(
                lc.phase,
                LifecyclePhase::Active { .. } | LifecyclePhase::Starting
            ) {
                let ts = self.state.now_ms();
                lc.phase = LifecyclePhase::Idle { idle_since_ms: ts };
                if !self.state.shutdown_flag.load(Ordering::Acquire) {
                    idle_stamp = Some(ts);
                }
            }
        }
        if let Some(expected_ts) = idle_stamp {
            let st = Arc::clone(&self.state);
            self.state.engine.rt_handle().spawn(async move {
                tokio::time::sleep(Duration::from_millis(300)).await;
                let still_same_idle = {
                    matches!(
                        st.lifecycle.lock().phase,
                        LifecyclePhase::Idle { idle_since_ms } if idle_since_ms == expected_ts
                    )
                };
                if still_same_idle && !st.shutdown_flag.load(Ordering::Acquire) {
                    st.engine.refresh_idle_warm_pool().await;
                }
            });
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
    mk_hash: String,
    #[serde(default)]
    config_fingerprint: String,
    #[serde(default)]
    headless_executable: Option<String>,
    #[serde(default)]
    global_workers_cap: Option<usize>,
    #[serde(default)]
    has_local_server: bool,
    #[serde(default)]
    force: Option<bool>,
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

/// Dependency-free FIPS 180-4 SHA-256 hex digest for cryptographic microkernel verification (`P1-03`).
fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(data.len() + 72);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (i, word) in chunk.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }
    format!(
        "{:08x}{:08x}{:08x}{:08x}{:08x}{:08x}{:08x}{:08x}",
        h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7]
    )
}

fn generate_csprng_token(seq: u64) -> String {
    let mut rand_bytes = [0u8; 16];
    if let Ok(mut f) = File::open("/dev/urandom") {
        let _ = f.read_exact(&mut rand_bytes);
    } else {
        let fallback = (std::process::id() as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ seq;
        rand_bytes[..8].copy_from_slice(&fallback.to_le_bytes());
        rand_bytes[8..].copy_from_slice(&seq.to_be_bytes());
    }
    let mut hex = String::with_capacity(48);
    hex.push_str(&format!("pw_tok_{seq}_"));
    for b in rand_bytes {
        hex.push_str(&format!("{b:02x}"));
    }
    hex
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
    let mut hdr_bytes = [0u8; HEADER_LEN];
    hdr.encode_into(&mut hdr_bytes);
    out[..HEADER_LEN].copy_from_slice(&hdr_bytes);
    out[HEADER_LEN..].copy_from_slice(payload);
    out
}

fn drain_server_pending_business(
    engine: &Engine,
    port_handle: u64,
    pending_business: &mut VecDeque<(Instant, RequestHeader, Vec<u8>)>,
    extra_tx: &mpsc::Sender<Vec<u8>>,
) {
    let default_timeout_ms = engine.default_timeout_ms();
    while let Some((queued_at, hdr, mut raw_frame)) = pending_business.pop_front() {
        let elapsed_ms = queued_at.elapsed().as_millis() as u64;
        let rem_opt = match hdr
            .timeout
            .remaining_budget_ms(elapsed_ms, Some(default_timeout_ms))
        {
            Ok(opt) => opt,
            Err(status) => {
                let err_frame = encode_inline_completion_frame(
                    status,
                    hdr.req_id,
                    0,
                    b"{\"error\":\"operation timed out in daemon backpressure queue\"}",
                );
                let _ = extra_tx.try_send(err_frame);
                continue;
            }
        };
        let encoded_timeout: u32 = match rem_opt {
            None => 0,
            Some(ms) => ms.clamp(1, u64::from(u32::MAX - 1)) as u32,
        };
        raw_frame[16..20].copy_from_slice(&encoded_timeout.to_le_bytes());

        let rc = engine.submit_frame(port_handle, &raw_frame);
        if rc == 0 {
            continue;
        }
        if rc == ERR_BACKPRESSURE {
            pending_business.push_front((queued_at, hdr, raw_frame));
            break;
        }
        let err_msg = format!("{{\"error\":\"submit_frame failed ({rc})\"}}");
        let err_frame =
            encode_inline_completion_frame(WireStatus::InputErr, hdr.req_id, 0, err_msg.as_bytes());
        let _ = extra_tx.try_send(err_frame);
    }
}

async fn write_json_line<W: tokio::io::AsyncWrite + Unpin>(
    writer: &mut W,
    val: &serde_json::Value,
) -> Result<(), ()> {
    let mut b = serde_json::to_vec(val).map_err(|_| ())?;
    b.push(b'\n');
    writer.write_all(&b).await.map_err(|_| ())?;
    writer.flush().await.map_err(|_| ())
}

async fn handle_client(stream: UnixStream, state: Arc<DaemonState>) {
    let Ok(cred) = stream.peer_cred() else {
        return;
    };
    if cred.uid() != state.euid {
        return;
    }

    let (read_half, write_half) = stream.into_split();
    let mut reader = BufReader::with_capacity(16 * 1024, read_half);
    let mut writer = BufWriter::with_capacity(16 * 1024, write_half);

    let Ok(Some(first_line)) = read_bounded_line(&mut reader, MAX_HANDSHAKE_LINE_BYTES).await
    else {
        return;
    };
    let Ok(hs) = serde_json::from_slice::<HandshakeLine>(&first_line) else {
        let _ = writer
            .write_all(b"{\"ok\":false,\"error\":\"invalid handshake JSON\"}\n")
            .await;
        let _ = writer.flush().await;
        return;
    };

    match hs.kind.as_str() {
        "ping" | "status" => {
            let (active_runs, phase_str, cfg_fp) = {
                let lc = state.lifecycle.lock();
                let (cnt, p) = match lc.phase {
                    LifecyclePhase::Idle { .. } => (0usize, "idle"),
                    LifecyclePhase::Starting => (1usize, "starting"),
                    LifecyclePhase::Active { .. } => (1usize, "active"),
                    LifecyclePhase::ShuttingDown => (0usize, "shutting_down"),
                };
                (cnt, p, lc.config_fingerprint.clone())
            };
            let resp = json!({
                "ok": true,
                "pid": std::process::id(),
                "version": env!("CARGO_PKG_VERSION"),
                "abi_version": ABI_VERSION,
                "active_runs": active_runs,
                "phase": phase_str,
                "config_fingerprint": cfg_fp,
                "uptime_ms": state.now_ms(),
            });
            let _ = write_json_line(&mut writer, &resp).await;
        }
        "shutdown" => {
            let force = hs.force.unwrap_or(true);
            let allowed = {
                let mut lc = state.lifecycle.lock();
                if !force
                    && matches!(
                        lc.phase,
                        LifecyclePhase::Starting | LifecyclePhase::Active { .. }
                    )
                {
                    false
                } else {
                    lc.phase = LifecyclePhase::ShuttingDown;
                    state.shutdown_flag.store(true, Ordering::Release);
                    true
                }
            };
            if allowed {
                let _ = write_json_line(&mut writer, &json!({ "ok": true })).await;
                state.shutdown_notify.notify_waiters();
            } else {
                let _ = write_json_line(
                    &mut writer,
                    &json!({ "ok": false, "code": "DAEMON_BUSY", "error": "daemon has an active run" }),
                )
                .await;
            }
        }
        "control_init" => {
            let version_ok =
                hs.version == env!("CARGO_PKG_VERSION") && hs.abi_version == ABI_VERSION;
            let verified_new_mk_hash = if !hs.microkernel_source.is_empty() {
                let computed = sha256_hex(hs.microkernel_source.as_bytes());
                if !hs.mk_hash.is_empty() && hs.mk_hash != computed {
                    let _ = write_json_line(
                        &mut writer,
                        &json!({
                            "ok": false,
                            "code": "MICROKERNEL_HASH_MISMATCH",
                            "error": "supplied microkernel_source failed SHA-256 verification",
                        }),
                    )
                    .await;
                    return;
                }
                Some(computed)
            } else {
                None
            };

            let admission_err: Option<serde_json::Value> = {
                let mut lc = state.lifecycle.lock();
                match lc.phase {
                    LifecyclePhase::ShuttingDown => Some(json!({
                        "ok": false,
                        "code": "DAEMON_SHUTTING_DOWN",
                        "error": "daemon is shutting down",
                    })),
                    LifecyclePhase::Starting | LifecyclePhase::Active { .. } => {
                        if !version_ok {
                            Some(json!({
                                "ok": false,
                                "code": "VERSION_MISMATCH_BUSY",
                                "daemon_version": env!("CARGO_PKG_VERSION"),
                                "abi_version": ABI_VERSION,
                            }))
                        } else {
                            Some(json!({
                                "ok": false,
                                "code": "DAEMON_BUSY",
                                "error": "daemon already owns an active run",
                            }))
                        }
                    }
                    LifecyclePhase::Idle { .. } => {
                        if !version_ok {
                            Some(json!({
                                "ok": false,
                                "code": "VERSION_MISMATCH",
                                "daemon_version": env!("CARGO_PKG_VERSION"),
                                "abi_version": ABI_VERSION,
                            }))
                        } else {
                            let need_mk = verified_new_mk_hash.is_none()
                                && (!state.engine.has_microkernel_source()
                                    || lc.mk_hash.is_empty()
                                    || (!hs.mk_hash.is_empty() && lc.mk_hash != hs.mk_hash));
                            if need_mk {
                                Some(json!({
                                    "ok": false,
                                    "code": "NEED_MICROKERNEL",
                                    "error": "microkernel_source required for cold or updated daemon",
                                }))
                            } else {
                                lc.phase = LifecyclePhase::Starting;
                                None
                            }
                        }
                    }
                }
            };

            if let Some(resp) = admission_err {
                let _ = write_json_line(&mut writer, &resp).await;
                return;
            }

            let mut run_guard = ActiveRunGuard {
                state: Arc::clone(&state),
                token: None,
            };

            let effective_mk_hash = verified_new_mk_hash.unwrap_or_else(|| {
                if !hs.mk_hash.is_empty() {
                    hs.mk_hash.clone()
                } else {
                    state.lifecycle.lock().mk_hash.clone()
                }
            });
            let effective_fp = if !hs.config_fingerprint.is_empty() {
                hs.config_fingerprint.clone()
            } else {
                format!(
                    "{}:{}:{}:{}:{}",
                    env!("CARGO_PKG_VERSION"),
                    ABI_VERSION,
                    effective_mk_hash,
                    hs.headless_executable.as_deref().unwrap_or("default"),
                    hs.renderer_limit.max(1)
                )
            };

            match state
                .engine
                .warm_or_reconfigure_browser(
                    hs.renderer_limit.max(1),
                    hs.warm_target,
                    hs.default_timeout_ms,
                    hs.microkernel_source,
                    effective_fp.clone(),
                    hs.headless_executable,
                    hs.global_workers_cap,
                    hs.has_local_server,
                )
                .await
            {
                Ok(browser_pid) => {
                    state.engine.reset_peak_active_leases();
                    let seq = state.next_run_seq.fetch_add(1, Ordering::Relaxed);
                    let token = generate_csprng_token(seq);
                    state.runs_by_token.lock().insert(
                        token.clone(),
                        Arc::new(RunLease {
                            ports: Mutex::new(HashSet::new()),
                            closed: AtomicBool::new(false),
                        }),
                    );
                    let committed = {
                        let mut lc = state.lifecycle.lock();
                        if matches!(lc.phase, LifecyclePhase::ShuttingDown) {
                            false
                        } else {
                            lc.mk_hash = effective_mk_hash;
                            lc.config_fingerprint = effective_fp;
                            lc.phase = LifecyclePhase::Active {
                                token: token.clone(),
                            };
                            true
                        }
                    };
                    if !committed {
                        state.cleanup_run_token(&token);
                        let _ = write_json_line(
                            &mut writer,
                            &json!({ "ok": false, "code": "DAEMON_SHUTTING_DOWN" }),
                        )
                        .await;
                        return;
                    }
                    run_guard.token = Some(token.clone());
                    let initial_cap = state.engine.recommend_target_concurrency(0, 0, 0);
                    let resp = json!({
                        "ok": true,
                        "session_token": token,
                        "daemon_pid": std::process::id(),
                        "browser_pid": browser_pid,
                        "initial_cap": initial_cap,
                    });
                    if write_json_line(&mut writer, &resp).await.is_err() {
                        return;
                    }
                }
                Err(e) => {
                    let _ = write_json_line(
                        &mut writer,
                        &json!({
                            "ok": false,
                            "error": e.to_string(),
                        }),
                    )
                    .await;
                    return;
                }
            }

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
                        if write_json_line(&mut writer, &json!({ "ok": true, "rc": rc }))
                            .await
                            .is_err()
                        {
                            break;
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
                        if write_json_line(&mut writer, &json!({ "ok": true }))
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                    "run_finish" => {
                        let peak = state.engine.peak_active_leases();
                        state.cleanup_run_token(&token);
                        run_guard.token = None;
                        {
                            let mut lc = state.lifecycle.lock();
                            if matches!(lc.phase, LifecyclePhase::Active { .. }) {
                                lc.phase = LifecyclePhase::Idle {
                                    idle_since_ms: state.now_ms(),
                                };
                            }
                        }
                        let _ = write_json_line(
                            &mut writer,
                            &json!({
                                "ok": true,
                                "peak_active_leases": peak,
                            }),
                        )
                        .await;
                        break;
                    }
                    _ => {
                        let _ = write_json_line(
                            &mut writer,
                            &json!({ "ok": false, "error": "unknown cmd" }),
                        )
                        .await;
                    }
                }
            }
        }
        "port_open" => {
            let Some(lease) = ({ state.runs_by_token.lock().get(&hs.session_token).cloned() })
            else {
                let _ = write_json_line(
                    &mut writer,
                    &json!({ "ok": false, "error": "invalid session_token" }),
                )
                .await;
                return;
            };
            let (port_handle, comp_notify) = match state.engine.open_port_uds() {
                Ok(pair) => pair,
                Err(e) => {
                    let _ = write_json_line(&mut writer, &json!({ "ok": false, "error": e })).await;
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

            if write_json_line(
                &mut writer,
                &json!({
                    "ok": true,
                    "port_handle": port_handle.to_string(),
                }),
            )
            .await
            .is_err()
            {
                lease.ports.lock().remove(&port_handle);
                state.engine.close_port(port_handle);
                return;
            }

            let (extra_tx, mut extra_rx) = mpsc::channel::<Vec<u8>>(EXTRA_FRAME_CHAN_CAP);
            let port_cancel = Arc::new(Notify::new());
            let port_cancel_writer = Arc::clone(&port_cancel);
            let eng_writer = Arc::clone(&state.engine);
            let notify_writer = Arc::clone(&comp_notify);
            let writer_task = tokio::spawn(async move {
                let mut drain_buf = vec![0u8; 64 * 1024 + HEADER_LEN];
                loop {
                    let notified = notify_writer.notified();
                    tokio::pin!(notified);
                    notified.as_mut().enable();
                    let cancelled = port_cancel_writer.notified();
                    tokio::pin!(cancelled);
                    cancelled.as_mut().enable();

                    let mut wrote_any = false;
                    while let Ok(extra_frame) = extra_rx.try_recv() {
                        if writer.write_all(&extra_frame).await.is_err() {
                            port_cancel_writer.notify_waiters();
                            return;
                        }
                        wrote_any = true;
                    }

                    loop {
                        let rc = eng_writer.drain_port(port_handle, &mut drain_buf);
                        if rc == isize::MIN {
                            let _ = writer.flush().await;
                            port_cancel_writer.notify_waiters();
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
                            port_cancel_writer.notify_waiters();
                            return;
                        }
                        wrote_any = true;
                    }

                    if wrote_any && writer.flush().await.is_err() {
                        port_cancel_writer.notify_waiters();
                        return;
                    }

                    tokio::select! {
                        _ = &mut cancelled => {
                            let _ = writer.flush().await;
                            return;
                        }
                        _ = &mut notified => {}
                        maybe_extra = extra_rx.recv() => {
                            match maybe_extra {
                                Some(frame) => {
                                    if writer.write_all(&frame).await.is_err()
                                        || writer.flush().await.is_err()
                                    {
                                        port_cancel_writer.notify_waiters();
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
            let mut pending_business: VecDeque<(Instant, RequestHeader, Vec<u8>)> = VecDeque::new();
            loop {
                drain_server_pending_business(
                    &state.engine,
                    port_handle,
                    &mut pending_business,
                    &extra_tx,
                );

                let mut hdr_bytes = [0u8; HEADER_LEN];
                let cancelled = port_cancel.notified();
                tokio::pin!(cancelled);
                cancelled.as_mut().enable();

                if pending_business.is_empty() {
                    let read_res = tokio::select! {
                        _ = &mut cancelled => break,
                        r = reader.read_exact(&mut hdr_bytes) => r,
                    };
                    if read_res.is_err() {
                        break;
                    }
                } else {
                    let comp_wait = comp_notify.notified();
                    tokio::pin!(comp_wait);
                    comp_wait.as_mut().enable();
                    tokio::select! {
                        _ = &mut cancelled => break,
                        _ = &mut comp_wait => continue,
                        _ = tokio::time::sleep(Duration::from_millis(5)) => continue,
                        r = reader.read_exact(&mut hdr_bytes) => {
                            if r.is_err() {
                                break;
                            }
                        }
                    }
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

                // UDS-specific `TransportControl::ReadBlob` (`docs/02` §2.2.3 & `P2-01`):
                // verifies exact stored blob identity & length before streaming bounded `<= 64 KiB` chunks!
                if hdr.opcode == OpcodeKind::Transport(TransportControl::ReadBlob) {
                    if hdr.wire_len as usize != LARGE_BLOB_REF_LEN {
                        let err_frame = encode_inline_completion_frame(
                            WireStatus::InputErr,
                            hdr.req_id,
                            0,
                            b"{\"error\":\"invalid ReadBlob ref length\"}",
                        );
                        let _ = extra_tx.send(err_frame).await;
                        continue;
                    }
                    let Ok(bref) = LargeBlobRef::decode(&frame_buf[HEADER_LEN..total_len]) else {
                        break;
                    };
                    match state.engine.take_blob_owned(
                        port_handle,
                        bref.blob_id,
                        bref.blob_gen,
                        bref.logical_len,
                    ) {
                        Err(code) => {
                            let err_msg = format!("{{\"error\":\"ERR_BLOB_GONE ({code})\"}}");
                            let err_frame = encode_inline_completion_frame(
                                WireStatus::InputErr,
                                hdr.req_id,
                                0,
                                err_msg.as_bytes(),
                            );
                            let _ = extra_tx.send(err_frame).await;
                        }
                        Ok(blob) if blob.is_empty() => {
                            let ok_frame =
                                encode_inline_completion_frame(WireStatus::Ok, hdr.req_id, 0, &[]);
                            let _ = extra_tx.send(ok_frame).await;
                        }
                        Ok(blob) => {
                            let total_chunks = blob.len().div_ceil(INLINE_THRESHOLD);
                            for (idx, chunk) in blob.chunks(INLINE_THRESHOLD).enumerate() {
                                let rem = (total_chunks - 1 - idx) as u32;
                                let frame = encode_inline_completion_frame(
                                    WireStatus::Ok,
                                    hdr.req_id,
                                    rem,
                                    chunk,
                                );
                                if extra_tx.send(frame).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                    continue;
                }

                // Priority control frames (`OpCancel`, `OpRouteDecision`, `TransportControl`) always
                // attempt direct submission even if `pending_business` has queued business items (`P1-05`)!
                let is_priority = matches!(
                    hdr.opcode,
                    OpcodeKind::Transport(_)
                        | OpcodeKind::Business(playweft_protocol::RequestOpcode::OpCancel)
                        | OpcodeKind::Business(playweft_protocol::RequestOpcode::OpRouteDecision)
                );

                if !is_priority && !pending_business.is_empty() {
                    if pending_business.len() >= MAX_SERVER_PENDING_BUSINESS {
                        let err_frame = encode_inline_completion_frame(
                            WireStatus::Timeout,
                            hdr.req_id,
                            0,
                            b"{\"error\":\"daemon backpressure queue saturated\"}",
                        );
                        let _ = extra_tx.send(err_frame).await;
                    } else {
                        pending_business.push_back((
                            Instant::now(),
                            hdr,
                            frame_buf[..total_len].to_vec(),
                        ));
                    }
                    continue;
                }

                let rc = state
                    .engine
                    .submit_frame(port_handle, &frame_buf[..total_len]);
                if rc == 0 {
                    continue;
                }
                if rc == ERR_BACKPRESSURE {
                    if pending_business.len() >= MAX_SERVER_PENDING_BUSINESS {
                        let err_frame = encode_inline_completion_frame(
                            WireStatus::Timeout,
                            hdr.req_id,
                            0,
                            b"{\"error\":\"daemon backpressure queue saturated\"}",
                        );
                        let _ = extra_tx.send(err_frame).await;
                    } else {
                        pending_business.push_back((
                            Instant::now(),
                            hdr,
                            frame_buf[..total_len].to_vec(),
                        ));
                    }
                    continue;
                }
                let err_msg = format!("{{\"error\":\"submit_frame failed ({rc})\"}}");
                let err_frame = encode_inline_completion_frame(
                    WireStatus::InputErr,
                    hdr.req_id,
                    0,
                    err_msg.as_bytes(),
                );
                let _ = extra_tx.send(err_frame).await;
            }

            port_cancel.notify_waiters();
            drop(extra_tx);
            lease.ports.lock().remove(&port_handle);
            state.engine.close_port(port_handle);
            let mut writer_handle = writer_task;
            if tokio::time::timeout(Duration::from_millis(500), &mut writer_handle)
                .await
                .is_err()
            {
                writer_handle.abort();
                let _ = writer_handle.await;
            }
        }
        _ => {
            let _ = write_json_line(
                &mut writer,
                &json!({ "ok": false, "error": "unknown handshake kind" }),
            )
            .await;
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
        lifecycle: Mutex::new(DaemonLifecycle {
            phase: LifecyclePhase::Idle { idle_since_ms: 0 },
            mk_hash: String::new(),
            config_fingerprint: String::new(),
        }),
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
            let check_ms = (idle_timeout_ms / 4).clamp(25, 5_000);
            let mut ticker = tokio::time::interval(Duration::from_millis(check_ms));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                ticker.tick().await;
                if idle_state.shutdown_flag.load(Ordering::Acquire) {
                    break;
                }
                let expired = {
                    let mut lc = idle_state.lifecycle.lock();
                    if let LifecyclePhase::Idle { idle_since_ms } = lc.phase
                        && idle_state.now_ms().saturating_sub(idle_since_ms) >= idle_timeout_ms
                    {
                        lc.phase = LifecyclePhase::ShuttingDown;
                        idle_state.shutdown_flag.store(true, Ordering::Release);
                        true
                    } else {
                        false
                    }
                };
                if expired {
                    idle_state.shutdown_notify.notify_waiters();
                    break;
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
    fn sha256_hex_matches_nist_vectors_and_csprng_token_is_unique() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let t1 = generate_csprng_token(1);
        let t2 = generate_csprng_token(2);
        assert_ne!(t1, t2);
        assert!(t1.starts_with("pw_tok_1_") && t1.len() == 9 + 32);
    }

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
