//! Playweft C-ABI `cdylib` FFI port multiplexer (`docs/02` §2.1-2.3).
//!
//! Guarantees:
//! - Every `extern "C"` entrypoint is wrapped in `std::panic::catch_unwind`.
//! - Zero `dlclose`: global `Engine` state lives in a managed registry and shuts down cleanly.
//! - Each Bun `Worker` owns an isolated `PortHandle` (`port_gen << 32 | port_id`) with its own
//!   `O_NONBLOCK | FD_CLOEXEC` notification socketpair (`Arc<OwnedFd>` held across unlocked writes).
//! - `SubmissionQueue` backpressure is decoupled from `InFlightTable` concurrency slots, with
//!   separate `need_queue_credit` and `need_inflight_credit` flags under the same `PortInbox` lock.
//! - Single-layer `JoinSet` task supervisor maps panics to `WireStatus::InternalPanic`.

use bytes::Bytes;
use parking_lot::Mutex;
use playweft_cdp::{
    CdpBrowserMux, CdpError, ContextLeaseOptions, InputAction, MAIN_WORLD_RAF_TRACKER,
    RouteDecision,
};
use playweft_protocol::{
    CompletionHeader, FrameKind, HDR_FLAG_CHUNKED_LARGE_REQ, HEADER_LEN, INLINE_THRESHOLD,
    LARGE_BLOB_REF_LEN, LargeBlobRef, MAX_CHUNKED_REQ_BYTES, OpcodeKind, ProtocolError,
    RequestHeader, RequestOpcode, StorageMode, TransportControl, WireStatus, decode_request_frame,
};
use playweft_recorder::{
    DiagnosticFrame, encode_failure_jsonl, encode_failure_yaml, redact_sensitive,
};
use playweft_scheduler::{
    AimdController, BucketTelemetry, HardwareProbe, HardwareTier, TickInput, TtfbRatio,
    aggregate_ttfb_ratio, compute_fd_slots, compute_startup_hard_cap,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet, VecDeque};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::PathBuf;
use std::slice;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::Notify;
use tokio::task::JoinSet;

pub const ERR_INVALID_ARG: isize = -1;
pub const ERR_BACKPRESSURE: isize = -2;
pub const ERR_PROTOCOL: isize = -3;
pub const ERR_PORT_CLOSED: isize = -4;
pub const ERR_DUPLICATE_REQ: isize = -5;
pub const ERR_BLOB_GONE: isize = -6;
pub const ERR_SHORT_BUF: isize = -7;
pub const ERR_BLOB_QUOTA: isize = -8;
pub const ERR_INTERNAL_PANIC: isize = -9;
pub const ERR_INSUFFICIENT_RESOURCES: isize = -10;

const DEFAULT_QUEUE_CAP_FRAMES: usize = 1024;
const DEFAULT_QUEUE_CAP_BYTES: usize = 32 * 1024 * 1024;
const DEFAULT_INFLIGHT_CAP: usize = 4096;
const MAX_CONTROL_INFLIGHT: usize = 1024;
const MAX_CONTROL_PAYLOAD_BYTES: usize = 16 * 1024 * 1024;
const MAX_FFI_SLICE_BYTES: usize = 256 * 1024 * 1024;
const MAX_UNCLAIMED_BLOB_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug, Clone, Deserialize)]
pub struct EngineConfig {
    #[serde(default)]
    pub headless_executable: Option<String>,
    #[serde(default = "default_renderer_limit")]
    pub renderer_limit: usize,
    #[serde(default = "default_warm_target")]
    pub warm_target: usize,
    #[serde(default = "default_timeout_ms")]
    pub default_timeout_ms: u64,
    #[serde(default = "default_queue_cap")]
    pub queue_cap_frames: usize,
    #[serde(default = "default_inflight_cap")]
    pub inflight_cap: usize,
    #[serde(default)]
    pub microkernel_source: String,
    #[serde(default)]
    pub lazy_browser: bool,
    #[serde(default)]
    pub cpu_cores: Option<f64>,
    #[serde(default)]
    pub total_mem_mb: Option<f64>,
    #[serde(default)]
    pub global_workers_cap: Option<usize>,
    #[serde(default)]
    pub has_local_server: bool,
}

fn default_renderer_limit() -> usize {
    6
}
fn default_warm_target() -> usize {
    2
}
fn default_timeout_ms() -> u64 {
    30_000
}
fn default_queue_cap() -> usize {
    DEFAULT_QUEUE_CAP_FRAMES
}
fn default_inflight_cap() -> usize {
    DEFAULT_INFLIGHT_CAP
}

impl Default for EngineConfig {
    fn default() -> Self {
        Self {
            headless_executable: None,
            renderer_limit: 6,
            warm_target: 2,
            default_timeout_ms: 30_000,
            queue_cap_frames: DEFAULT_QUEUE_CAP_FRAMES,
            inflight_cap: DEFAULT_INFLIGHT_CAP,
            microkernel_source: String::new(),
            lazy_browser: true,
            cpu_cores: None,
            total_mem_mb: None,
            global_workers_cap: None,
            has_local_server: false,
        }
    }
}

struct CompletionEntry {
    wire_bytes: Vec<u8>,
}

struct StoredBlob {
    blob_gen: u32,
    data: Bytes,
}

struct InFlightEntry {
    settle_token: u64,
    is_control: bool,
    slot_id: u16,
    slot_gen: u16,
    submitted_at: Instant,
    cancel_flag: Arc<AtomicBool>,
    cancel_notify: Arc<Notify>,
}

struct LargePayloadBudgetGuard {
    bytes: usize,
    live_bytes: Arc<AtomicUsize>,
}

impl Drop for LargePayloadBudgetGuard {
    fn drop(&mut self) {
        self.live_bytes.fetch_sub(self.bytes, Ordering::AcqRel);
    }
}

struct QueuedSubmission {
    settle_token: u64,
    hdr: RequestHeader,
    payload: Bytes,
    queued_frame_bytes: usize,
    submitted_at: Instant,
    cancel_flag: Arc<AtomicBool>,
    cancel_notify: Arc<Notify>,
    _large_budget: Option<LargePayloadBudgetGuard>,
}

/// Tracks active operations and lease-wide cancellation so `OpCtxRelease` cancels and quiesces
/// all already-dispatched operations BEFORE recycling or disposing the page (`R2-P0-02`).
struct LeaseLifecycle {
    cancelled: AtomicBool,
    cancel_notify: Notify,
    active_ops: AtomicUsize,
    ops_zero_notify: Notify,
}

impl LeaseLifecycle {
    fn new() -> Self {
        Self {
            cancelled: AtomicBool::new(false),
            cancel_notify: Notify::new(),
            active_ops: AtomicUsize::new(0),
            ops_zero_notify: Notify::new(),
        }
    }

    fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        self.cancel_notify.notify_waiters();
    }

    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    async fn await_quiesced(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        loop {
            let notified = self.ops_zero_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.active_ops.load(Ordering::Acquire) == 0 {
                return true;
            }
            let now = Instant::now();
            if now >= deadline {
                return false;
            }
            let _ = tokio::time::timeout(deadline - now, notified).await;
        }
    }
}

struct LeaseOpGuard(Arc<LeaseLifecycle>);

impl LeaseOpGuard {
    fn ensure_active(&self) -> Result<(), (WireStatus, String)> {
        if self.0.is_cancelled() {
            Err((WireStatus::TargetClosed, "context lease closed".into()))
        } else {
            Ok(())
        }
    }
}

impl Drop for LeaseOpGuard {
    fn drop(&mut self) {
        if self.0.active_ops.fetch_sub(1, Ordering::AcqRel) == 1 {
            self.0.ops_zero_notify.notify_waiters();
        }
    }
}

struct SlotLease {
    slot_gen: u16,
    mux: Arc<CdpBrowserMux>,
    mux_conn_id: u64,
    browser_epoch: u64,
    browser_context_id: String,
    page_id: u64,
    owns_context: bool,
    sub_id: Option<u32>,
    sub_stop: Arc<AtomicBool>,
    lifecycle: Arc<LeaseLifecycle>,
}

struct PortInbox {
    closing: bool,
    pipe_armed: bool,
    notify_broken: bool,
    need_queue_credit: bool,
    need_inflight_credit: bool,
    need_control_credit: bool,
    queued_frames: usize,
    queued_bytes: usize,
    control_inflight: usize,
    next_settle_token: u64,
    submission_deque: VecDeque<QueuedSubmission>,
    completion_deque: VecDeque<CompletionEntry>,
    in_flight: HashMap<u32, InFlightEntry>,
    blobs: HashMap<u64, StoredBlob>,
    blob_bytes_total: usize,
    next_blob_id: u64,
    next_blob_gen: u32,
    chunk_uploads: HashMap<u32, Vec<u8>>,
    chunk_bytes_total: usize,
}

pub struct Port {
    pub handle: u64,
    queue_cap_frames: usize,
    queue_cap_bytes: usize,
    inflight_cap: usize,
    notify_read_fd: Option<OwnedFd>,
    notify_write_fd: Mutex<Option<Arc<OwnedFd>>>,
    completion_notify: Arc<Notify>,
    work_notify: Arc<Notify>,
    #[cfg(any(test, feature = "test-synthetic-ops"))]
    synthetic_barrier_tripped: AtomicBool,
    #[cfg(any(test, feature = "test-synthetic-ops"))]
    synthetic_barrier: Notify,
    inbox: Mutex<PortInbox>,
    live_large_bytes: Arc<AtomicUsize>,
    slots: Mutex<HashMap<u16, SlotLease>>,
    slot_gens: Mutex<HashMap<u16, u16>>,
    retired_slots: Mutex<HashSet<u16>>,
    next_slot_id: AtomicU32,
}

impl Port {
    fn new_with_mode(
        handle: u64,
        queue_cap_frames: usize,
        inflight_cap: usize,
        use_fd_notify: bool,
    ) -> Result<Arc<Self>, String> {
        let (read_fd, write_fd, notify_broken) = if use_fd_notify {
            let (r, w) = create_nonblock_cloexec_socketpair()?;
            (Some(r), Some(Arc::new(w)), false)
        } else {
            (None, None, true)
        };
        Ok(Arc::new(Self {
            handle,
            queue_cap_frames: queue_cap_frames.max(1),
            queue_cap_bytes: DEFAULT_QUEUE_CAP_BYTES,
            inflight_cap: inflight_cap.max(1),
            notify_read_fd: read_fd,
            notify_write_fd: Mutex::new(write_fd),
            completion_notify: Arc::new(Notify::new()),
            work_notify: Arc::new(Notify::new()),
            #[cfg(any(test, feature = "test-synthetic-ops"))]
            synthetic_barrier_tripped: AtomicBool::new(false),
            #[cfg(any(test, feature = "test-synthetic-ops"))]
            synthetic_barrier: Notify::new(),
            inbox: Mutex::new(PortInbox {
                closing: false,
                pipe_armed: false,
                notify_broken,
                need_queue_credit: false,
                need_inflight_credit: false,
                need_control_credit: false,
                queued_frames: 0,
                queued_bytes: 0,
                control_inflight: 0,
                next_settle_token: 1,
                submission_deque: VecDeque::new(),
                completion_deque: VecDeque::new(),
                in_flight: HashMap::new(),
                blobs: HashMap::new(),
                blob_bytes_total: 0,
                next_blob_id: 1,
                next_blob_gen: 1,
                chunk_uploads: HashMap::new(),
                chunk_bytes_total: 0,
            }),
            live_large_bytes: Arc::new(AtomicUsize::new(0)),
            slots: Mutex::new(HashMap::new()),
            slot_gens: Mutex::new(HashMap::new()),
            retired_slots: Mutex::new(HashSet::new()),
            next_slot_id: AtomicU32::new(1),
        }))
    }

    fn take_ping_fd(&self, g: &mut PortInbox) -> Option<Arc<OwnedFd>> {
        if !g.pipe_armed && !g.notify_broken {
            let fd_opt = self.notify_write_fd.lock().clone();
            if fd_opt.is_some() {
                g.pipe_armed = true;
            }
            fd_opt
        } else {
            None
        }
    }

    /// Marks the notification writer broken and drops the write-end FD so the kernel immediately
    /// delivers EOF (`end`/`close`) to the JS `Socket` reader, activating fallback polling (`R2-P2-02`)!
    fn mark_notify_broken(&self) {
        self.inbox.lock().notify_broken = true;
        let _ = self.notify_write_fd.lock().take();
    }

    fn allocate_slot_id(&self) -> Result<(u16, u16), String> {
        let retired = self.retired_slots.lock();
        let mut gens = self.slot_gens.lock();
        for _ in 0..65534 {
            let cand = (self.next_slot_id.fetch_add(1, Ordering::Relaxed) % 65534 + 1) as u16;
            if retired.contains(&cand) || self.slots.lock().contains_key(&cand) {
                continue;
            }
            let next_gen = gens.get(&cand).copied().unwrap_or(0).saturating_add(1);
            if next_gen == u16::MAX {
                drop(gens);
                drop(retired);
                self.retired_slots.lock().insert(cand);
                return self.allocate_slot_id();
            }
            gens.insert(cand, next_gen);
            return Ok((cand, next_gen));
        }
        Err("exhausted non-retired slot IDs on port".into())
    }

    /// Atomically settles an in-flight command request **at most once** by matching `(req_id, settle_token)` (`P1-02`).
    #[allow(clippy::too_many_arguments)]
    fn settle_command(
        &self,
        req_id: u32,
        settle_token: u64,
        status: WireStatus,
        slot_id: u16,
        slot_gen: u16,
        target_seq: u32,
        elapsed_us: u32,
        payload: Bytes,
    ) -> bool {
        let write_fd_to_ping = {
            let mut g = self.inbox.lock();
            let matches_token = g
                .in_flight
                .get(&req_id)
                .is_some_and(|e| e.settle_token == settle_token);
            if !matches_token {
                return false;
            }
            let removed = g.in_flight.remove(&req_id).unwrap();
            if removed.is_control {
                g.control_inflight = g.control_inflight.saturating_sub(1);
            }

            let entry = encode_completion_or_blob(
                &mut g,
                FrameKind::CommandResult,
                status,
                req_id,
                slot_id,
                slot_gen,
                target_seq,
                elapsed_us,
                payload,
            );
            g.completion_deque.push_back(entry);

            let non_control_inflight = g.in_flight.len().saturating_sub(g.control_inflight);
            let mut emit_credit = false;
            if g.need_inflight_credit && non_control_inflight < self.inflight_cap {
                g.need_inflight_credit = false;
                emit_credit = true;
            }
            if g.need_control_credit && g.control_inflight < MAX_CONTROL_INFLIGHT {
                g.need_control_credit = false;
                emit_credit = true;
            }
            if emit_credit {
                g.completion_deque.push_back(encode_write_credit_entry());
            }

            self.take_ping_fd(&mut g)
        };

        self.completion_notify.notify_waiters();
        if let Some(fd) = write_fd_to_ping
            && !ping_notify_fd(&fd)
        {
            self.mark_notify_broken();
        }
        true
    }

    /// Pushes an unsolicited `SubscriptionEvent` frame (never used for `CommandResult`).
    #[allow(clippy::too_many_arguments)]
    fn push_subscription_event(
        &self,
        sub_id: u32,
        slot_id: u16,
        slot_gen: u16,
        target_seq: u32,
        payload: Bytes,
    ) {
        let write_fd_to_ping = {
            let mut g = self.inbox.lock();
            if g.closing {
                return;
            }
            let entry = encode_completion_or_blob(
                &mut g,
                FrameKind::SubscriptionEvent,
                WireStatus::Ok,
                sub_id,
                slot_id,
                slot_gen,
                target_seq,
                0,
                payload,
            );
            g.completion_deque.push_back(entry);

            self.take_ping_fd(&mut g)
        };

        self.completion_notify.notify_waiters();
        if let Some(fd) = write_fd_to_ping
            && !ping_notify_fd(&fd)
        {
            self.mark_notify_broken();
        }
    }

    /// Pushes an immediate synchronous ack after validating `req_id` does not collide with an
    /// active in-flight request (`R2-P2-01`).
    fn push_immediate_ack_checked(
        &self,
        req_id: u32,
        slot_id: u16,
        slot_gen: u16,
        payload: Bytes,
    ) -> Result<(), isize> {
        let write_fd_to_ping = {
            let mut g = self.inbox.lock();
            if g.closing {
                return Err(ERR_PORT_CLOSED);
            }
            if g.in_flight.contains_key(&req_id) {
                return Err(ERR_DUPLICATE_REQ);
            }
            let entry = encode_completion_or_blob(
                &mut g,
                FrameKind::CommandResult,
                WireStatus::Ok,
                req_id,
                slot_id,
                slot_gen,
                0,
                1,
                payload,
            );
            g.completion_deque.push_back(entry);
            self.take_ping_fd(&mut g)
        };

        self.completion_notify.notify_waiters();
        if let Some(fd) = write_fd_to_ping
            && !ping_notify_fd(&fd)
        {
            self.mark_notify_broken();
        }
        Ok(())
    }

    fn pop_submission(&self) -> Option<QueuedSubmission> {
        let (popped, write_fd_to_ping, emitted_credit) = {
            let mut g = self.inbox.lock();
            let item = g.submission_deque.pop_front()?;
            g.queued_frames = g.queued_frames.saturating_sub(1);
            g.queued_bytes = g.queued_bytes.saturating_sub(item.queued_frame_bytes);

            let mut ping = None;
            let mut emitted_credit = false;
            if g.need_queue_credit
                && g.queued_frames < self.queue_cap_frames
                && g.queued_bytes < self.queue_cap_bytes
            {
                g.need_queue_credit = false;
                g.completion_deque.push_back(encode_write_credit_entry());
                emitted_credit = true;
                ping = self.take_ping_fd(&mut g);
            }
            (item, ping, emitted_credit)
        };

        if emitted_credit {
            self.completion_notify.notify_waiters();
        }
        if let Some(fd) = write_fd_to_ping
            && !ping_notify_fd(&fd)
        {
            self.mark_notify_broken();
        }
        Some(popped)
    }
}

fn encode_write_credit_entry() -> CompletionEntry {
    let hdr = CompletionHeader {
        frame_kind: FrameKind::WriteCredit,
        storage_mode: StorageMode::Inline,
        status: WireStatus::Ok,
        req_id: 0,
        slot_id: 0,
        slot_gen: 0,
        target_seq: 0,
        elapsed_us: 0,
        wire_len: 0,
    };
    let mut raw = [0u8; HEADER_LEN];
    hdr.encode_into(&mut raw);
    CompletionEntry {
        wire_bytes: raw.to_vec(),
    }
}

#[allow(clippy::too_many_arguments)]
fn encode_completion_or_blob(
    inbox: &mut PortInbox,
    frame_kind: FrameKind,
    status: WireStatus,
    req_id: u32,
    slot_id: u16,
    slot_gen: u16,
    target_seq: u32,
    elapsed_us: u32,
    payload: Bytes,
) -> CompletionEntry {
    if payload.len() <= INLINE_THRESHOLD {
        let hdr = CompletionHeader {
            frame_kind,
            storage_mode: StorageMode::Inline,
            status,
            req_id,
            slot_id,
            slot_gen,
            target_seq,
            elapsed_us,
            wire_len: payload.len() as u32,
        };
        let mut out = vec![0u8; HEADER_LEN + payload.len()];
        let mut hdr_bytes = [0u8; HEADER_LEN];
        hdr.encode_into(&mut hdr_bytes);
        out[..HEADER_LEN].copy_from_slice(&hdr_bytes);
        out[HEADER_LEN..].copy_from_slice(&payload);
        CompletionEntry { wire_bytes: out }
    } else if inbox.blob_bytes_total.saturating_add(payload.len()) > MAX_UNCLAIMED_BLOB_BYTES {
        let err_msg = Bytes::from_static(b"{\"error\":\"ERR_BLOB_QUOTA_EXCEEDED\"}");
        let hdr = CompletionHeader {
            frame_kind,
            storage_mode: StorageMode::Inline,
            status: WireStatus::InputErr,
            req_id,
            slot_id,
            slot_gen,
            target_seq,
            elapsed_us,
            wire_len: err_msg.len() as u32,
        };
        let mut out = vec![0u8; HEADER_LEN + err_msg.len()];
        let mut hdr_bytes = [0u8; HEADER_LEN];
        hdr.encode_into(&mut hdr_bytes);
        out[..HEADER_LEN].copy_from_slice(&hdr_bytes);
        out[HEADER_LEN..].copy_from_slice(&err_msg);
        CompletionEntry { wire_bytes: out }
    } else {
        let blob_id = inbox.next_blob_id;
        inbox.next_blob_id += 1;
        let blob_gen = inbox.next_blob_gen;
        inbox.next_blob_gen = inbox.next_blob_gen.wrapping_add(1).max(1);
        let logical_len = payload.len() as u32;
        inbox.blob_bytes_total += payload.len();
        inbox.blobs.insert(
            blob_id,
            StoredBlob {
                blob_gen,
                data: payload,
            },
        );

        let hdr = CompletionHeader {
            frame_kind,
            storage_mode: StorageMode::LargeBlobRef,
            status,
            req_id,
            slot_id,
            slot_gen,
            target_seq,
            elapsed_us,
            wire_len: LARGE_BLOB_REF_LEN as u32,
        };
        let bref = LargeBlobRef {
            blob_id,
            logical_len,
            blob_gen,
        };
        let mut out = vec![0u8; HEADER_LEN + LARGE_BLOB_REF_LEN];
        let mut hdr_bytes = [0u8; HEADER_LEN];
        let mut ref_bytes = [0u8; LARGE_BLOB_REF_LEN];
        hdr.encode_into(&mut hdr_bytes);
        bref.encode_into(&mut ref_bytes);
        out[..HEADER_LEN].copy_from_slice(&hdr_bytes);
        out[HEADER_LEN..].copy_from_slice(&ref_bytes);
        CompletionEntry { wire_bytes: out }
    }
}

/// Returns `true` when notification socket remains usable (`Ok` or `WouldBlock`),
/// or `false` on terminal descriptor/peer errors (`EBADF`, `EPIPE`, `ECONNRESET`) (`P1-08`).
fn ping_notify_fd(fd: &OwnedFd) -> bool {
    let byte = [1u8; 1];
    loop {
        // SAFETY: `fd` is kept alive by `Arc<OwnedFd>` for the entire duration of this syscall.
        let rc = unsafe { libc::write(fd.as_raw_fd(), byte.as_ptr().cast(), 1) };
        if rc >= 0 {
            return true;
        }
        let err = std::io::Error::last_os_error();
        match err.kind() {
            std::io::ErrorKind::Interrupted => continue,
            std::io::ErrorKind::WouldBlock => return true,
            _ => return false,
        }
    }
}

fn create_nonblock_cloexec_socketpair() -> Result<(OwnedFd, OwnedFd), String> {
    let mut sv = [0 as RawFd; 2];
    // SAFETY: `sv` points to 2 valid `c_int` slots.
    if unsafe { libc::socketpair(libc::AF_UNIX, libc::SOCK_STREAM, 0, sv.as_mut_ptr()) } != 0 {
        return Err(format!(
            "socketpair failed: {}",
            std::io::Error::last_os_error()
        ));
    }
    // SAFETY: `socketpair` succeeded and created 2 owned file descriptors.
    let fd0 = unsafe { OwnedFd::from_raw_fd(sv[0]) };
    let fd1 = unsafe { OwnedFd::from_raw_fd(sv[1]) };
    for raw in [fd0.as_raw_fd(), fd1.as_raw_fd()] {
        unsafe {
            let fl = libc::fcntl(raw, libc::F_GETFL);
            if fl < 0 || libc::fcntl(raw, libc::F_SETFL, fl | libc::O_NONBLOCK) < 0 {
                return Err("fcntl(O_NONBLOCK) failed".into());
            }
            let fdfl = libc::fcntl(raw, libc::F_GETFD);
            if fdfl < 0 || libc::fcntl(raw, libc::F_SETFD, fdfl | libc::FD_CLOEXEC) < 0 {
                return Err("fcntl(FD_CLOEXEC) failed".into());
            }
        }
    }
    Ok((fd0, fd1))
}

#[derive(Clone)]
struct TaskOwner {
    port: Arc<Port>,
    req_id: u32,
    settle_token: u64,
    slot_id: u16,
    slot_gen: u16,
    submitted_at: Instant,
}

type SupervisedFuture = std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>;

struct SchedulerRuntimeState {
    controller: AimdController,
    tier: HardwareTier,
    c_hard: usize,
    cpu_cores: f64,
    mem_limit_mb: f64,
    fd_used_initial: usize,
    rlimit_nofile: usize,
    mem_budget_mb: f64,
    tick_seq: u64,
    started_at: Instant,
}

pub struct Engine {
    pub id: u64,
    config: Mutex<EngineConfig>,
    browser_fingerprint: Mutex<String>,
    default_timeout_ms: AtomicU64,
    rt: Mutex<Option<tokio::runtime::Runtime>>,
    rt_handle: tokio::runtime::Handle,
    mux: tokio::sync::Mutex<Option<Arc<CdpBrowserMux>>>,
    peak_active_leases: AtomicUsize,
    ports: Mutex<HashMap<u64, Arc<Port>>>,
    next_port_id: AtomicU32,
    next_port_gen: AtomicU32,
    task_tx: Mutex<Option<tokio::sync::mpsc::UnboundedSender<(TaskOwner, SupervisedFuture)>>>,
    supervisor_done: Arc<Notify>,
    supervisor_exited: Arc<AtomicBool>,
    scheduler: Mutex<SchedulerRuntimeState>,
    live_tree_rss_kb: AtomicU64,
    live_telemetry_ms: AtomicU64,
    live_heartbeat_ms: AtomicU64,
    live_control_rtt_us: AtomicU64,
    live_heartbeat_failed: AtomicBool,
    shutdown_flag: AtomicBool,
}

static ENGINES: OnceLock<Mutex<HashMap<u64, Arc<Engine>>>> = OnceLock::new();
static NEXT_ENGINE_ID: AtomicU64 = AtomicU64::new(1);

fn engine_registry() -> &'static Mutex<HashMap<u64, Arc<Engine>>> {
    ENGINES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn query_rlimit_nofile() -> usize {
    if let Ok(env_fd) = std::env::var("PLAYWEFT_RLIMIT_NOFILE")
        && let Ok(parsed) = env_fd.trim().parse::<usize>()
        && parsed > 0
    {
        return parsed;
    }
    let mut lim = libc::rlimit {
        rlim_cur: 1024,
        rlim_max: 1024,
    };
    // SAFETY: `lim` points to a valid `libc::rlimit`.
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut lim) } == 0 && lim.rlim_cur > 0 {
        (lim.rlim_cur as usize).min(1_048_576)
    } else {
        1024
    }
}

fn count_open_fds() -> usize {
    if let Ok(env_used) = std::env::var("PLAYWEFT_FD_USED")
        && let Ok(parsed) = env_used.trim().parse::<usize>()
    {
        return parsed;
    }
    for dir in ["/proc/self/fd", "/dev/fd"] {
        if let Ok(rd) = std::fs::read_dir(dir) {
            return rd.count();
        }
    }
    32
}

/// Samples current resident memory (KB) of `root_pid` and all descendant processes (`R3-P1-05` & `R4-P2-01`).
/// Returns `None` when sampling fails so callers never mistake errors for a healthy low-memory reading.
fn sample_process_tree_rss_kb(root_pid: u32) -> Option<u64> {
    #[cfg(target_os = "linux")]
    {
        let page_kb = (unsafe { libc::sysconf(libc::_SC_PAGESIZE) }.max(4096) as u64) / 1024;
        let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
        let mut rss_by_pid: HashMap<u32, u64> = HashMap::new();
        if let Ok(rd) = std::fs::read_dir("/proc") {
            for ent in rd.flatten() {
                let Ok(pid) = ent.file_name().to_string_lossy().parse::<u32>() else {
                    continue;
                };
                if let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat"))
                    && let Some(rparen) = stat.rfind(')')
                {
                    let rest = stat[rparen + 1..].trim();
                    let mut parts = rest.split_whitespace();
                    let _state = parts.next();
                    if let Some(ppid_str) = parts.next()
                        && let Ok(ppid) = ppid_str.parse::<u32>()
                    {
                        children.entry(ppid).or_default().push(pid);
                    }
                }
                if let Ok(statm) = std::fs::read_to_string(format!("/proc/{pid}/statm"))
                    && let Some(res_pages) = statm.split_whitespace().nth(1)
                    && let Ok(pages) = res_pages.parse::<u64>()
                {
                    rss_by_pid.insert(pid, pages.saturating_mul(page_kb));
                }
            }
        }
        let mut total_kb = 0u64;
        let mut stack = vec![root_pid];
        let mut visited = HashSet::new();
        while let Some(pid) = stack.pop() {
            if !visited.insert(pid) {
                continue;
            }
            total_kb = total_kb.saturating_add(rss_by_pid.get(&pid).copied().unwrap_or(0));
            if let Some(kids) = children.get(&pid) {
                stack.extend(kids.iter().copied());
            }
        }
        if total_kb > 0 {
            return Some(total_kb);
        }
    }

    #[cfg(target_os = "macos")]
    {
        const PROC_PPID_ONLY: u32 = 6;
        unsafe extern "C" {
            fn proc_listpids(
                kind: u32,
                typeinfo: u32,
                buffer: *mut libc::c_void,
                buffersize: libc::c_int,
            ) -> libc::c_int;
        }

        fn pid_rss_kb(pid: u32) -> Option<u64> {
            let mut ri: libc::rusage_info_v0 = unsafe { std::mem::zeroed() };
            // SAFETY: `ri` is a zero-initialized `rusage_info_v0` buffer matching `RUSAGE_INFO_V0` (0).
            let rc = unsafe {
                libc::proc_pid_rusage(
                    pid as libc::c_int,
                    libc::RUSAGE_INFO_V0,
                    (&raw mut ri).cast(),
                )
            };
            if rc == 0 {
                Some(ri.ri_resident_size / 1024)
            } else {
                None
            }
        }

        let mut total_kb = 0u64;
        let mut any_ok = false;
        let mut stack = vec![root_pid];
        let mut visited = HashSet::new();
        let mut child_buf = vec![0i32; 256];
        while let Some(pid) = stack.pop() {
            if !visited.insert(pid) {
                continue;
            }
            if let Some(kb) = pid_rss_kb(pid) {
                total_kb = total_kb.saturating_add(kb);
                any_ok = true;
            }
            // SAFETY: `child_buf` is a contiguous `i32` buffer of `child_buf.len() * 4` bytes.
            let nbytes = unsafe {
                proc_listpids(
                    PROC_PPID_ONLY,
                    pid,
                    child_buf.as_mut_ptr().cast(),
                    (child_buf.len() * std::mem::size_of::<i32>()) as libc::c_int,
                )
            };
            if nbytes > 0 {
                let count = (nbytes as usize / std::mem::size_of::<i32>()).min(child_buf.len());
                for &cpid in &child_buf[..count] {
                    if cpid > 0 {
                        stack.push(cpid as u32);
                    }
                }
            }
        }
        if any_ok && total_kb > 0 {
            return Some(total_kb);
        }
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        if let Ok(output) = std::process::Command::new("ps")
            .args(["-axo", "pid=,ppid=,rss="])
            .output()
            && output.status.success()
        {
            let text = String::from_utf8_lossy(&output.stdout);
            let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
            let mut rss_by_pid: HashMap<u32, u64> = HashMap::new();
            for line in text.lines() {
                let mut parts = line.split_whitespace();
                let (Some(p), Some(pp), Some(r)) = (parts.next(), parts.next(), parts.next())
                else {
                    continue;
                };
                if let (Ok(pid), Ok(ppid), Ok(rss_kb)) =
                    (p.parse::<u32>(), pp.parse::<u32>(), r.parse::<u64>())
                {
                    children.entry(ppid).or_default().push(pid);
                    rss_by_pid.insert(pid, rss_kb);
                }
            }
            let mut total_kb = 0u64;
            let mut stack = vec![root_pid];
            let mut visited = HashSet::new();
            while let Some(pid) = stack.pop() {
                if !visited.insert(pid) {
                    continue;
                }
                total_kb = total_kb.saturating_add(rss_by_pid.get(&pid).copied().unwrap_or(0));
                if let Some(kids) = children.get(&pid) {
                    stack.extend(kids.iter().copied());
                }
            }
            if total_kb > 0 {
                return Some(total_kb);
            }
        }
    }

    None
}

fn detect_container_or_env_caps(host_cpu: f64, host_mem_mb: f64) -> (f64, f64) {
    let mut cpu = host_cpu;
    let mut mem_mb = host_mem_mb;

    if let Ok(raw) = std::fs::read_to_string("/sys/fs/cgroup/cpu.max") {
        let mut parts = raw.split_whitespace();
        if let (Some(q_str), Some(p_str)) = (parts.next(), parts.next())
            && q_str != "max"
            && let (Ok(quota), Ok(period)) = (q_str.parse::<f64>(), p_str.parse::<f64>())
            && quota > 0.0
            && period > 0.0
        {
            cpu = cpu.min((quota / period).max(0.5));
        }
    }

    for path in [
        "/sys/fs/cgroup/memory.max",
        "/sys/fs/cgroup/memory/memory.limit_in_bytes",
    ] {
        if let Ok(raw) = std::fs::read_to_string(path) {
            let trimmed = raw.trim();
            if trimmed != "max"
                && let Ok(bytes) = trimmed.parse::<u64>()
                && bytes > 0
                && bytes < (1u64 << 50)
            {
                mem_mb = mem_mb.min((bytes as f64) / (1024.0 * 1024.0));
                break;
            }
        }
    }

    if let Ok(env_mem) = std::env::var("PLAYWEFT_MEM_LIMIT_MB")
        && let Ok(parsed) = env_mem.trim().parse::<f64>()
    {
        mem_mb = mem_mb.min(parsed);
    }

    (cpu, mem_mb)
}

impl Engine {
    pub fn init(mut config: EngineConfig) -> Result<Arc<Self>, isize> {
        let raw_cpu = config.cpu_cores.unwrap_or(4.0);
        let raw_mem_mb = config.total_mem_mb.unwrap_or(8192.0);
        let (cpu_cores, mem_mb) = detect_container_or_env_caps(raw_cpu, raw_mem_mb);
        let rlimit_nofile = query_rlimit_nofile();
        let fd_used_initial = count_open_fds();
        let tier = HardwareTier::classify(cpu_cores, mem_mb / 1024.0);
        if config.renderer_limit == 0 {
            config.renderer_limit = tier.renderer_process_limit();
        }
        let probe = HardwareProbe {
            cpu_cores,
            mem_limit_mb: mem_mb,
            mem_base_mb: 160.0,
            mem_server_resv_mb: if config.has_local_server { 256.0 } else { 0.0 },
            has_local_dynamic_server: config.has_local_server,
            rlimit_nofile,
            fd_used_initial,
        };
        // Propagate `InsufficientResourceError` directly instead of overriding 0 to 1 (`R2-P1-04`)!
        let c_hard = compute_startup_hard_cap(&probe).map_err(|_| ERR_INSUFFICIENT_RESOURCES)?;
        if std::env::var("PLAYWEFT_MEM_LIMIT_MB").is_ok() {
            config.renderer_limit = config.renderer_limit.min(c_hard).max(1);
        }
        if let Ok(max_ren) = std::env::var("PLAYWEFT_MAX_RENDERERS")
            && let Ok(parsed) = max_ren.trim().parse::<usize>()
            && parsed >= 1
        {
            config.renderer_limit = config.renderer_limit.min(parsed);
        }
        let u_global = config.global_workers_cap.unwrap_or(c_hard).max(1);
        let controller = AimdController::new(tier, c_hard, u_global);
        let mem_budget_mb = (0.75 * mem_mb).max(1.0);

        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .max_blocking_threads(4)
            .thread_stack_size(512 * 1024)
            .enable_all()
            .thread_name("playweft-tokio")
            .build()
            .map_err(|_| ERR_INVALID_ARG)?;

        let (task_tx, mut task_rx) = tokio::sync::mpsc::unbounded_channel::<(
            TaskOwner,
            std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>,
        )>();
        let supervisor_done = Arc::new(Notify::new());
        let sup_done_clone = Arc::clone(&supervisor_done);
        let supervisor_exited = Arc::new(AtomicBool::new(false));
        let sup_exited_clone = Arc::clone(&supervisor_exited);

        // Single-layer `JoinSet` supervisor (`docs/02` §2.3.4):
        // registers task ownership BEFORE polling completion and converts panics to `InternalPanic`.
        rt.spawn(async move {
            let mut join_set: JoinSet<()> = JoinSet::new();
            let mut owners: HashMap<tokio::task::Id, TaskOwner> = HashMap::new();
            loop {
                tokio::select! {
                    maybe_new = task_rx.recv() => {
                        match maybe_new {
                            Some((owner, fut)) => {
                                let abort_handle = join_set.spawn(fut);
                                owners.insert(abort_handle.id(), owner);
                            }
                            None => {
                                while let Some(res) = join_set.join_next_with_id().await {
                                    settle_supervised_task(res, &mut owners);
                                }
                                break;
                            }
                        }
                    }
                    Some(res) = join_set.join_next_with_id(), if !join_set.is_empty() => {
                        settle_supervised_task(res, &mut owners);
                    }
                }
            }
            sup_exited_clone.store(true, Ordering::Release);
            sup_done_clone.notify_waiters();
        });

        let rt_handle = rt.handle().clone();
        let id = NEXT_ENGINE_ID.fetch_add(1, Ordering::Relaxed);
        let default_timeout_ms = config.default_timeout_ms;
        let lazy_browser = config.lazy_browser;
        let engine = Arc::new(Self {
            id,
            config: Mutex::new(config),
            browser_fingerprint: Mutex::new(String::new()),
            default_timeout_ms: AtomicU64::new(default_timeout_ms),
            rt: Mutex::new(Some(rt)),
            rt_handle: rt_handle.clone(),
            mux: tokio::sync::Mutex::new(None),
            peak_active_leases: AtomicUsize::new(0),
            ports: Mutex::new(HashMap::new()),
            next_port_id: AtomicU32::new(1),
            next_port_gen: AtomicU32::new(1),
            task_tx: Mutex::new(Some(task_tx)),
            supervisor_done,
            supervisor_exited,
            scheduler: Mutex::new(SchedulerRuntimeState {
                controller,
                tier,
                c_hard,
                cpu_cores,
                mem_limit_mb: mem_mb,
                fd_used_initial,
                rlimit_nofile,
                mem_budget_mb,
                tick_seq: 0,
                started_at: Instant::now(),
            }),
            live_tree_rss_kb: AtomicU64::new(0),
            live_telemetry_ms: AtomicU64::new(0),
            live_heartbeat_ms: AtomicU64::new(0),
            live_control_rtt_us: AtomicU64::new(0),
            live_heartbeat_failed: AtomicBool::new(false),
            shutdown_flag: AtomicBool::new(false),
        });

        // Background 500ms real process-tree RSS & control-plane heartbeat telemetry loop (`R3-P1-05` & `R4-P2-01`).
        let eng_tel = Arc::downgrade(&engine);
        let self_pid = std::process::id();
        rt_handle.spawn(async move {
            let period = Duration::from_millis(500);
            let mut interval =
                tokio::time::interval_at(tokio::time::Instant::now() + period, period);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                interval.tick().await;
                let Some(eng) = eng_tel.upgrade() else {
                    break;
                };
                if eng.shutdown_flag.load(Ordering::Acquire) {
                    break;
                }
                match tokio::task::spawn_blocking(move || sample_process_tree_rss_kb(self_pid))
                    .await
                {
                    Ok(Some(kb)) => {
                        let after_rss_ms =
                            { eng.scheduler.lock().started_at.elapsed().as_millis() as u64 };
                        eng.live_tree_rss_kb.store(kb, Ordering::Release);
                        eng.live_telemetry_ms
                            .store(after_rss_ms.max(1), Ordering::Release);
                    }
                    _ => {
                        eng.live_tree_rss_kb.store(0, Ordering::Release);
                    }
                }
                let mux_opt = { eng.mux.try_lock().ok().and_then(|g| g.clone()) };
                if let Some(m) = mux_opt {
                    let t0 = Instant::now();
                    let ok = m.ping_heartbeat(Duration::from_millis(500)).await;
                    eng.live_heartbeat_failed.store(!ok, Ordering::Release);
                    if ok {
                        let after_hb_ms =
                            { eng.scheduler.lock().started_at.elapsed().as_millis() as u64 };
                        eng.live_control_rtt_us
                            .store(t0.elapsed().as_micros() as u64, Ordering::Release);
                        eng.live_heartbeat_ms
                            .store(after_hb_ms.max(1), Ordering::Release);
                    }
                }
            }
        });

        if !lazy_browser {
            let eng_c = Arc::clone(&engine);
            rt_handle.spawn(async move {
                let _ = eng_c.ensure_mux().await;
            });
        }

        engine_registry().lock().insert(id, Arc::clone(&engine));
        Ok(engine)
    }

    /// Evaluates one AIMD scheduler tick using real FD, RSS, CDP RTT, request-age, and Bun event-loop lag telemetry (`docs/05` §3-4, `R2-P1-04`).
    /// Returns `>= 0` (`0` = zero admission allowed during `DRAIN`/FD exhaustion!) or `-2` on terminal `ResourceExhaustedError`.
    pub fn recommend_target_concurrency(
        &self,
        active_total: usize,
        completed_delta: usize,
        bun_lag_us: u32,
    ) -> i32 {
        let (has_browser, browser_dead, a_max_ms, r_ttfb) = self
            .mux
            .try_lock()
            .ok()
            .and_then(|g| {
                g.as_ref().map(|m| {
                    let peak = m.peak_active_leases();
                    self.record_peak_leases(peak);
                    let ttfb = m
                        .take_ttfb_telemetry()
                        .map(|(total_samples, base_p25_ms, window_samples)| {
                            aggregate_ttfb_ratio(&[BucketTelemetry {
                                total_samples,
                                base_p25_ms,
                                window_samples,
                            }])
                        })
                        .unwrap_or(TtfbRatio::None);
                    (true, !m.is_healthy(), m.max_inflight_req_age_ms(), ttfb)
                })
            })
            .unwrap_or((false, false, 0, TtfbRatio::None));

        let rlimit_now = query_rlimit_nofile();
        let fd_used = count_open_fds();
        let live_tree_rss_kb = self.live_tree_rss_kb.load(Ordering::Acquire);
        let last_tel_ms = self.live_telemetry_ms.load(Ordering::Acquire);
        let last_hb_ms = self.live_heartbeat_ms.load(Ordering::Acquire);
        let rtt_cdp_ms = (self.live_control_rtt_us.load(Ordering::Acquire) as f64) / 1000.0;
        let mut heartbeat_failed = self.live_heartbeat_failed.load(Ordering::Acquire);
        let l_bun_ms = (bun_lag_us as f64) / 1000.0;

        let mut st = self.scheduler.lock();
        st.rlimit_nofile = rlimit_now;
        st.tick_seq = st.tick_seq.saturating_add(1);
        let fd_slots = compute_fd_slots(st.rlimit_nofile, fd_used);
        // `docs/05` §1.1: `total_allowed(t) = min(U_global, C_hard, active_total + C_fd(t))` (unless FD budget itself is 0 with 0 active!).
        let dyn_fd_total = if fd_slots == 0
            && fd_used.saturating_add(32) >= ((st.rlimit_nofile as f64 * 0.75).floor() as usize)
        {
            0
        } else {
            active_total.saturating_add(fd_slots)
        };
        let allowed = dyn_fd_total.min(st.controller.c_cap);
        let real_elapsed_ms = st.started_at.elapsed().as_millis() as u64;
        let telemetry_stale = real_elapsed_ms > 2_000
            && (live_tree_rss_kb == 0 || real_elapsed_ms.saturating_sub(last_tel_ms) > 5_000);
        if has_browser
            && real_elapsed_ms > 5_000
            && (last_hb_ms == 0 || real_elapsed_ms.saturating_sub(last_hb_ms) > 5_000)
        {
            heartbeat_failed = true;
        }
        let m_ratio = if let Ok(force_m) = std::env::var("PLAYWEFT_FORCE_M_RATIO")
            && let Ok(v) = force_m.trim().parse::<f64>()
        {
            v
        } else if live_tree_rss_kb > 0 && !telemetry_stale {
            ((live_tree_rss_kb as f64 / 1024.0) / st.mem_budget_mb).clamp(0.0, 2.0)
        } else if telemetry_stale {
            // Degrade conservatively when telemetry is unavailable/stale (`R4-P2-01`) instead of assuming healthy low RSS.
            0.78
        } else {
            0.0
        };
        let tick = st.tick_seq;
        let now_ms = if let Ok(step_str) = std::env::var("PLAYWEFT_SCHED_TICK_STEP_MS")
            && let Ok(step_ms) = step_str.trim().parse::<u64>()
        {
            tick.saturating_sub(1).saturating_mul(step_ms)
        } else if let Ok(force_now) = std::env::var("PLAYWEFT_SCHED_NOW_MS")
            && let Ok(v) = force_now.trim().parse::<u64>()
        {
            v
        } else {
            st.started_at.elapsed().as_millis() as u64
        };
        match st.controller.step(TickInput {
            tick,
            now_ms,
            active_total,
            completed_delta,
            total_allowed: allowed,
            r_ttfb,
            a_max_ms,
            rtt_cdp_ms,
            l_bun_ms,
            m_ratio,
            psi_pct: 0.0,
            mac_vm_critical: false,
            browser_disconnected: browser_dead,
            heartbeat_failed,
        }) {
            Ok(c) => c as i32,
            Err(_) => -2,
        }
    }

    fn record_peak_leases(&self, candidate: usize) {
        let mut prev = self.peak_active_leases.load(Ordering::Acquire);
        while candidate > prev {
            match self.peak_active_leases.compare_exchange_weak(
                prev,
                candidate,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => break,
                Err(cur) => prev = cur,
            }
        }
    }

    pub fn rt_handle(&self) -> &tokio::runtime::Handle {
        &self.rt_handle
    }

    pub fn has_microkernel_source(&self) -> bool {
        !self.config.lock().microkernel_source.is_empty()
    }

    pub async fn refresh_idle_warm_pool(&self) {
        let mux_opt = { self.mux.lock().await.clone() };
        if let Some(m) = mux_opt {
            m.refresh_aged_warm_contexts().await;
        }
    }

    pub fn reset_peak_active_leases(&self) {
        let mut cur = 0usize;
        if let Ok(g) = self.mux.try_lock()
            && let Some(ref m) = *g
        {
            m.reset_peak_active_leases();
            cur = m.current_active_leases();
        }
        self.peak_active_leases.store(cur, Ordering::Release);
    }

    pub fn default_timeout_ms(&self) -> u64 {
        self.default_timeout_ms.load(Ordering::Acquire)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn warm_or_reconfigure_browser(
        &self,
        renderer_limit: usize,
        warm_target: usize,
        default_timeout_ms: u64,
        microkernel_source: String,
        config_fingerprint: String,
        headless_executable: Option<String>,
        global_workers_cap: Option<usize>,
        has_local_server: bool,
    ) -> Result<Option<u32>, CdpError> {
        self.default_timeout_ms
            .store(default_timeout_ms, Ordering::Release);
        let c_hard = {
            let mut st = self.scheduler.lock();
            let rlimit_now = query_rlimit_nofile();
            st.rlimit_nofile = rlimit_now;
            let probe = HardwareProbe {
                cpu_cores: st.cpu_cores,
                mem_limit_mb: st.mem_limit_mb,
                mem_base_mb: 160.0,
                mem_server_resv_mb: if has_local_server { 256.0 } else { 0.0 },
                has_local_dynamic_server: has_local_server,
                rlimit_nofile: rlimit_now,
                fd_used_initial: st.fd_used_initial,
            };
            let recomputed = compute_startup_hard_cap(&probe).unwrap_or(1).max(1);
            st.c_hard = recomputed;
            let u_cap = global_workers_cap.unwrap_or(recomputed).max(1);
            let tier = st.tier;
            st.controller = AimdController::new(tier, recomputed, u_cap);
            recomputed
        };

        let eff_r_lim = renderer_limit.max(1).min(c_hard).max(1);
        {
            let mut cfg = self.config.lock();
            cfg.default_timeout_ms = default_timeout_ms;
            cfg.renderer_limit = eff_r_lim;
            cfg.warm_target = warm_target;
            cfg.has_local_server = has_local_server;
            cfg.headless_executable = headless_executable;
            if !microkernel_source.is_empty() {
                cfg.microkernel_source = microkernel_source;
            }
        }

        let mut guard = self.mux.lock().await;
        let same_fingerprint = {
            let prev = self.browser_fingerprint.lock();
            !config_fingerprint.is_empty() && *prev == config_fingerprint
        };
        if let Some(ref existing) = *guard
            && existing.is_healthy()
            && same_fingerprint
            && existing.renderer_limit() == eff_r_lim
        {
            let m = Arc::clone(existing);
            drop(guard);
            m.replenish_warm_pool().await;
            return Ok(m.child_pid());
        }
        if let Some(old) = guard.take() {
            old.await_cleanup_tasks(Duration::from_secs(2)).await;
            old.shutdown();
        }
        let (exe, r_lim, w_tgt, mk_src) = {
            let cfg = self.config.lock();
            (
                cfg.headless_executable.as_ref().map(PathBuf::from),
                cfg.renderer_limit.max(1),
                cfg.warm_target,
                cfg.microkernel_source.clone(),
            )
        };
        let max_created = c_hard.max(r_lim);
        let mux =
            CdpBrowserMux::launch_with_reserve(exe, r_lim, max_created, w_tgt, mk_src).await?;
        *self.browser_fingerprint.lock() = config_fingerprint;
        let pid = mux.child_pid();
        *guard = Some(mux);
        Ok(pid)
    }

    pub fn peak_active_leases(&self) -> usize {
        if let Ok(g) = self.mux.try_lock()
            && let Some(ref m) = *g
        {
            self.record_peak_leases(m.peak_active_leases());
        }
        self.peak_active_leases.load(Ordering::Acquire)
    }

    async fn ensure_mux(&self) -> Result<Arc<CdpBrowserMux>, CdpError> {
        let mut guard = self.mux.lock().await;
        if let Some(ref existing) = *guard
            && existing.is_healthy()
        {
            return Ok(Arc::clone(existing));
        }
        if let Some(old) = guard.take() {
            self.record_peak_leases(old.peak_active_leases());
            old.await_cleanup_tasks(Duration::from_secs(2)).await;
            old.shutdown();
        }
        let (exe, r_lim, w_tgt, mk_src) = {
            let cfg = self.config.lock();
            (
                cfg.headless_executable.as_ref().map(PathBuf::from),
                cfg.renderer_limit.max(1),
                cfg.warm_target,
                cfg.microkernel_source.clone(),
            )
        };
        let max_created = self.scheduler.lock().c_hard.max(r_lim);
        let mux =
            CdpBrowserMux::launch_with_reserve(exe, r_lim, max_created, w_tgt, mk_src).await?;
        *guard = Some(Arc::clone(&mux));
        Ok(mux)
    }

    pub fn open_port(self: &Arc<Self>) -> Result<u64, String> {
        self.open_port_internal(true).map(|(h, _)| h)
    }

    pub fn open_port_uds(self: &Arc<Self>) -> Result<(u64, Arc<Notify>), String> {
        self.open_port_internal(false)
    }

    fn open_port_internal(
        self: &Arc<Self>,
        use_fd_notify: bool,
    ) -> Result<(u64, Arc<Notify>), String> {
        if self.shutdown_flag.load(Ordering::Acquire) {
            return Err("engine is shutting down".into());
        }
        let port_id = self.next_port_id.fetch_add(1, Ordering::Relaxed);
        let port_gen = self.next_port_gen.fetch_add(1, Ordering::Relaxed).max(1);
        let handle = (u64::from(port_gen) << 32) | u64::from(port_id);
        let (q_cap, i_cap) = {
            let cfg = self.config.lock();
            (cfg.queue_cap_frames, cfg.inflight_cap)
        };
        let port = Port::new_with_mode(handle, q_cap, i_cap, use_fd_notify)?;
        let comp_notify = Arc::clone(&port.completion_notify);
        self.ports.lock().insert(handle, Arc::clone(&port));

        let eng = Arc::clone(self);
        let port_worker = Arc::clone(&port);
        self.rt_handle.spawn(async move {
            loop {
                let notified = port_worker.work_notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                while let Some(sub) = port_worker.pop_submission() {
                    let eng_task = Arc::clone(&eng);
                    let port_task = Arc::clone(&port_worker);
                    let owner = TaskOwner {
                        port: Arc::clone(&port_worker),
                        req_id: sub.hdr.req_id,
                        settle_token: sub.settle_token,
                        slot_id: sub.hdr.slot_id,
                        slot_gen: sub.hdr.slot_gen,
                        submitted_at: sub.submitted_at,
                    };
                    let fut = Box::pin(async move {
                        eng_task.dispatch_submission(port_task, sub).await;
                    });
                    let sender = { eng.task_tx.lock().clone() };
                    if let Some(tx) = sender {
                        let _ = tx.send((owner, fut));
                    }
                }
                if port_worker.inbox.lock().closing {
                    break;
                }
                notified.await;
            }
        });

        Ok((handle, comp_notify))
    }

    pub fn close_port(&self, port_handle: u64) -> isize {
        self.close_port_internal(port_handle, false)
    }

    fn close_port_internal(&self, port_handle: u64, sync_release: bool) -> isize {
        let Some(port) = self.ports.lock().remove(&port_handle) else {
            return 0;
        };

        let pending_ids: Vec<(u32, u64, u16, u16, Instant)> = {
            let mut g = port.inbox.lock();
            g.closing = true;
            g.submission_deque.clear();
            g.queued_frames = 0;
            g.queued_bytes = 0;
            g.blobs.clear();
            g.blob_bytes_total = 0;
            g.chunk_uploads.clear();
            g.chunk_bytes_total = 0;
            g.in_flight
                .iter()
                .map(|(&rid, entry)| {
                    entry.cancel_flag.store(true, Ordering::Release);
                    entry.cancel_notify.notify_waiters();
                    (
                        rid,
                        entry.settle_token,
                        entry.slot_id,
                        entry.slot_gen,
                        entry.submitted_at,
                    )
                })
                .collect()
        };

        for (rid, token, sid, sgen, started) in pending_ids {
            let elapsed_us = started.elapsed().as_micros().min(u32::MAX as u128) as u32;
            port.settle_command(
                rid,
                token,
                WireStatus::Cancelled,
                sid,
                sgen,
                0,
                elapsed_us,
                Bytes::from_static(b"{\"error\":\"cancelled\"}"),
            );
        }

        let leased_slots: Vec<_> = {
            let mut slots = port.slots.lock();
            slots
                .drain()
                .map(|(_, sl)| {
                    sl.lifecycle.cancel();
                    sl.sub_stop.store(true, Ordering::Release);
                    if let Some(n) = sl.mux.page_notify(sl.page_id) {
                        n.notify_waiters();
                    }
                    if let Some(w) = sl.mux.wake_notify(sl.page_id) {
                        w.notify_waiters();
                    }
                    (
                        sl.mux,
                        sl.page_id,
                        sl.browser_context_id,
                        sl.owns_context,
                        sl.lifecycle,
                    )
                })
                .collect()
        };

        port.work_notify.notify_waiters();
        port.completion_notify.notify_waiters();

        if !leased_slots.is_empty() {
            // Abrupt/forced port closure (including Worker quarantine termination) ALWAYS prohibits
            // recycling and disposes the context (`R4-P1-04`).
            if sync_release {
                self.rt_handle.block_on(async move {
                    let mut released_contexts = std::collections::HashSet::new();
                    for (mux, _pid, cid, owns_ctx, lc) in leased_slots {
                        let _ = lc.await_quiesced(Duration::from_secs(2)).await;
                        if owns_ctx && released_contexts.insert(cid.clone()) {
                            let _ = mux.release_context_with_policy(&cid, false).await;
                        }
                    }
                });
            } else {
                let mut released_contexts = std::collections::HashSet::new();
                for (mux, _pid, cid, owns_ctx, lc) in leased_slots {
                    if !owns_ctx || !released_contexts.insert(cid.clone()) {
                        continue;
                    }
                    let mux_ref = Arc::clone(&mux);
                    mux_ref.spawn_tracked_cleanup(async move {
                        let _ = lc.await_quiesced(Duration::from_secs(2)).await;
                        let _ = mux.release_context_with_policy(&cid, false).await;
                    });
                }
            }
        }
        0
    }

    pub fn submit_frame(&self, port_handle: u64, frame_slice: &[u8]) -> isize {
        let Some(port) = self.ports.lock().get(&port_handle).cloned() else {
            return ERR_PORT_CLOSED;
        };

        let (hdr, payload) = match decode_request_frame(frame_slice) {
            Ok(v) => v,
            Err(_) => return ERR_PROTOCOL,
        };

        if let OpcodeKind::Transport(tc) = hdr.opcode {
            match tc {
                TransportControl::UploadChunk => {
                    if payload.len() < 4 {
                        return ERR_PROTOCOL;
                    }
                    let chunk_id =
                        u32::from_le_bytes([payload[0], payload[1], payload[2], payload[3]]);
                    let chunk_data = &payload[4..];
                    {
                        let mut g = port.inbox.lock();
                        if g.closing {
                            return ERR_PORT_CLOSED;
                        }
                        if g.in_flight.contains_key(&hdr.req_id) {
                            return ERR_DUPLICATE_REQ;
                        }
                        if hdr.subcode == 1 {
                            if let Some(removed) = g.chunk_uploads.remove(&chunk_id) {
                                g.chunk_bytes_total =
                                    g.chunk_bytes_total.saturating_sub(removed.len());
                            }
                        } else {
                            let live_large = port.live_large_bytes.load(Ordering::Acquire);
                            let next_total = g.chunk_bytes_total.saturating_add(chunk_data.len());
                            let cur_upload_len = g
                                .chunk_uploads
                                .get(&chunk_id)
                                .map(Vec::len)
                                .unwrap_or(0)
                                .saturating_add(chunk_data.len());
                            if next_total.saturating_add(live_large) > MAX_CHUNKED_REQ_BYTES
                                || cur_upload_len > MAX_CHUNKED_REQ_BYTES
                            {
                                return ERR_BLOB_QUOTA;
                            }
                            g.chunk_bytes_total = next_total;
                            g.chunk_uploads
                                .entry(chunk_id)
                                .or_default()
                                .extend_from_slice(chunk_data);
                        }
                    }
                    if let Err(code) = port.push_immediate_ack_checked(
                        hdr.req_id,
                        hdr.slot_id,
                        hdr.slot_gen,
                        Bytes::from_static(b"{\"uploaded\":true}"),
                    ) {
                        return code;
                    }
                    return 0;
                }
                TransportControl::ReadBlob => {
                    return ERR_PROTOCOL;
                }
            }
        }

        // Validate chunk references BEFORE opcode-specific payload parsing (`R3-P1-01`)!
        let is_chunk_ref = (hdr.hdr_flags & HDR_FLAG_CHUNKED_LARGE_REQ) != 0;
        let chunk_ref_id = if is_chunk_ref {
            if payload.len() != 4 {
                return ERR_PROTOCOL;
            }
            Some(u32::from_le_bytes([
                payload[0], payload[1], payload[2], payload[3],
            ]))
        } else {
            None
        };

        // Unambiguous `OpCancel` (`R2-P2-01` & `R3-P1-01`): resolve chunk upload atomically if chunked!
        if hdr.opcode == OpcodeKind::Business(RequestOpcode::OpCancel) {
            let assembled_cancel_payload = {
                let mut g = port.inbox.lock();
                if g.closing {
                    return ERR_PORT_CLOSED;
                }
                if g.in_flight.contains_key(&hdr.req_id) {
                    return ERR_DUPLICATE_REQ;
                }
                if let Some(cid) = chunk_ref_id {
                    let Some(len) = g.chunk_uploads.get(&cid).map(Vec::len) else {
                        return ERR_BLOB_GONE;
                    };
                    if len > MAX_CONTROL_PAYLOAD_BYTES {
                        return ERR_PROTOCOL;
                    }
                    let buf = g.chunk_uploads.remove(&cid).unwrap();
                    g.chunk_bytes_total = g.chunk_bytes_total.saturating_sub(buf.len());
                    Bytes::from(buf)
                } else {
                    if payload.len() > MAX_CONTROL_PAYLOAD_BYTES {
                        return ERR_PROTOCOL;
                    }
                    payload
                }
            };
            let target_req_id = if hdr.subcode == 1 {
                if assembled_cancel_payload.len() != 4 {
                    return ERR_PROTOCOL;
                }
                u32::from_le_bytes([
                    assembled_cancel_payload[0],
                    assembled_cancel_payload[1],
                    assembled_cancel_payload[2],
                    assembled_cancel_payload[3],
                ])
            } else {
                match serde_json::from_slice::<Value>(&assembled_cancel_payload)
                    .ok()
                    .and_then(|v| v.get("targetReqId").and_then(Value::as_u64))
                {
                    Some(id) => id as u32,
                    None if assembled_cancel_payload.len() == 4 => u32::from_le_bytes([
                        assembled_cancel_payload[0],
                        assembled_cancel_payload[1],
                        assembled_cancel_payload[2],
                        assembled_cancel_payload[3],
                    ]),
                    None => return ERR_PROTOCOL,
                }
            };
            let target_info = {
                let g = port.inbox.lock();
                g.in_flight.get(&target_req_id).map(|e| {
                    (
                        e.settle_token,
                        Arc::clone(&e.cancel_flag),
                        Arc::clone(&e.cancel_notify),
                        e.slot_id,
                        e.slot_gen,
                        e.submitted_at,
                    )
                })
            };
            if let Some((token, cflag, cnotify, t_sid, t_sgen, started)) = target_info {
                cflag.store(true, Ordering::Release);
                cnotify.notify_waiters();
                let elapsed_us = started.elapsed().as_micros().min(u32::MAX as u128) as u32;
                port.settle_command(
                    target_req_id,
                    token,
                    WireStatus::Cancelled,
                    t_sid,
                    t_sgen,
                    0,
                    elapsed_us,
                    Bytes::from_static(b"{\"error\":\"cancelled\"}"),
                );
            }
            if let Err(code) = port.push_immediate_ack_checked(
                hdr.req_id,
                hdr.slot_id,
                hdr.slot_gen,
                Bytes::from_static(b"{\"cancelled\":true}"),
            ) {
                return code;
            }
            return 0;
        }

        if hdr.opcode == OpcodeKind::Business(RequestOpcode::OpRouteDecision) {
            if !is_chunk_ref && payload.len() > MAX_CONTROL_PAYLOAD_BYTES {
                return ERR_PROTOCOL;
            }
            let submitted_at = Instant::now();
            let cancel_flag = Arc::new(AtomicBool::new(false));
            let cancel_notify = Arc::new(Notify::new());
            let (settle_token, final_payload, large_budget) = {
                let mut g = port.inbox.lock();
                if g.closing {
                    return ERR_PORT_CLOSED;
                }
                if g.in_flight.contains_key(&hdr.req_id) {
                    return ERR_DUPLICATE_REQ;
                }
                if let Some(cid) = chunk_ref_id {
                    let Some(len) = g.chunk_uploads.get(&cid).map(Vec::len) else {
                        return ERR_BLOB_GONE;
                    };
                    if len > MAX_CHUNKED_REQ_BYTES {
                        return ERR_PROTOCOL;
                    }
                }
                if g.control_inflight >= MAX_CONTROL_INFLIGHT {
                    g.need_control_credit = true;
                    return ERR_BACKPRESSURE;
                }
                // Transfer chunk upload bytes into RAII `LargePayloadBudgetGuard` (`R4-P1-08`) so
                // memory stays accounted from staging through dispatch until the payload is dropped!
                let (resolved, guard) = if let Some(cid) = chunk_ref_id {
                    let buf = g.chunk_uploads.remove(&cid).unwrap();
                    let blen = buf.len();
                    g.chunk_bytes_total = g.chunk_bytes_total.saturating_sub(blen);
                    port.live_large_bytes.fetch_add(blen, Ordering::AcqRel);
                    (
                        Bytes::from(buf),
                        Some(LargePayloadBudgetGuard {
                            bytes: blen,
                            live_bytes: Arc::clone(&port.live_large_bytes),
                        }),
                    )
                } else {
                    (payload, None)
                };
                let tok = g.next_settle_token;
                g.next_settle_token = g.next_settle_token.wrapping_add(1).max(1);
                g.control_inflight += 1;
                g.in_flight.insert(
                    hdr.req_id,
                    InFlightEntry {
                        settle_token: tok,
                        is_control: true,
                        slot_id: hdr.slot_id,
                        slot_gen: hdr.slot_gen,
                        submitted_at,
                        cancel_flag: Arc::clone(&cancel_flag),
                        cancel_notify: Arc::clone(&cancel_notify),
                    },
                );
                (tok, resolved, guard)
            };
            let port_c = Arc::clone(&port);
            let owner = TaskOwner {
                port: Arc::clone(&port),
                req_id: hdr.req_id,
                settle_token,
                slot_id: hdr.slot_id,
                slot_gen: hdr.slot_gen,
                submitted_at,
            };
            let qlen = final_payload.len();
            let sub = QueuedSubmission {
                settle_token,
                hdr,
                payload: final_payload,
                queued_frame_bytes: qlen,
                submitted_at,
                cancel_flag,
                cancel_notify,
                _large_budget: large_budget,
            };
            let sender = { self.task_tx.lock().clone() };
            if let Some(eng) = engine_registry().lock().get(&self.id).cloned()
                && let Some(tx) = sender
            {
                let fut = Box::pin(async move {
                    eng.dispatch_submission(port_c, sub).await;
                });
                let _ = tx.send((owner, fut));
            }
            return 0;
        }

        if !is_chunk_ref && payload.len() > port.queue_cap_bytes {
            // Single unchunked frames larger than `queue_cap_bytes` can never fit: reject immediately (`R2-P1-01`)!
            return ERR_INVALID_ARG;
        }

        let submitted_at = Instant::now();
        let cancel_flag = Arc::new(AtomicBool::new(false));
        let cancel_notify = Arc::new(Notify::new());
        let queued_frame_bytes = payload.len();

        {
            let mut g = port.inbox.lock();
            if g.closing {
                return ERR_PORT_CLOSED;
            }
            if g.in_flight.contains_key(&hdr.req_id) {
                return ERR_DUPLICATE_REQ;
            }
            if let Some(cid) = chunk_ref_id
                && !g.chunk_uploads.contains_key(&cid)
            {
                return ERR_BLOB_GONE;
            }
            if g.queued_frames >= port.queue_cap_frames
                || g.queued_bytes.saturating_add(queued_frame_bytes) > port.queue_cap_bytes
            {
                g.need_queue_credit = true;
                return ERR_BACKPRESSURE;
            }
            let non_control_inflight = g.in_flight.len().saturating_sub(g.control_inflight);
            if non_control_inflight >= port.inflight_cap {
                g.need_inflight_credit = true;
                return ERR_BACKPRESSURE;
            }
            let (final_payload, large_budget) = if let Some(cid) = chunk_ref_id {
                // Transfer the assembled upload bytes into `LargePayloadBudgetGuard` (`R4-P1-08`)!
                let buf = g.chunk_uploads.remove(&cid).unwrap();
                let blen = buf.len();
                g.chunk_bytes_total = g.chunk_bytes_total.saturating_sub(blen);
                port.live_large_bytes.fetch_add(blen, Ordering::AcqRel);
                (
                    Bytes::from(buf),
                    Some(LargePayloadBudgetGuard {
                        bytes: blen,
                        live_bytes: Arc::clone(&port.live_large_bytes),
                    }),
                )
            } else {
                (payload, None)
            };
            let tok = g.next_settle_token;
            g.next_settle_token = g.next_settle_token.wrapping_add(1).max(1);
            g.queued_frames += 1;
            g.queued_bytes += queued_frame_bytes;
            g.in_flight.insert(
                hdr.req_id,
                InFlightEntry {
                    settle_token: tok,
                    is_control: false,
                    slot_id: hdr.slot_id,
                    slot_gen: hdr.slot_gen,
                    submitted_at,
                    cancel_flag: Arc::clone(&cancel_flag),
                    cancel_notify: Arc::clone(&cancel_notify),
                },
            );
            g.submission_deque.push_back(QueuedSubmission {
                settle_token: tok,
                hdr,
                payload: final_payload,
                queued_frame_bytes,
                submitted_at,
                cancel_flag,
                cancel_notify,
                _large_budget: large_budget,
            });
        }

        port.work_notify.notify_one();
        0
    }

    pub fn drain_port(&self, port_handle: u64, dst: &mut [u8]) -> isize {
        let Some(port) = self.ports.lock().get(&port_handle).cloned() else {
            return isize::MIN;
        };

        let mut g = port.inbox.lock();
        if g.completion_deque.is_empty() {
            if g.closing {
                return isize::MIN;
            }
            // Linearized empty -> disarm under the exact same lock (`docs/02` §2.3.1)!
            g.pipe_armed = false;
            return 0;
        }

        let first_len = g.completion_deque.front().unwrap().wire_bytes.len();
        if first_len > dst.len() {
            return -(first_len as isize);
        }

        let mut offset = 0;
        while let Some(front) = g.completion_deque.front() {
            if offset + front.wire_bytes.len() > dst.len() {
                break;
            }
            let entry = g.completion_deque.pop_front().unwrap();
            dst[offset..offset + entry.wire_bytes.len()].copy_from_slice(&entry.wire_bytes);
            offset += entry.wire_bytes.len();
        }

        if g.completion_deque.is_empty() {
            g.pipe_armed = false;
        }
        offset as isize
    }

    pub fn take_blob(
        &self,
        port_handle: u64,
        blob_id: u64,
        blob_gen: u32,
        dst: &mut [u8],
    ) -> isize {
        let Some(port) = self.ports.lock().get(&port_handle).cloned() else {
            return ERR_PORT_CLOSED;
        };
        let mut g = port.inbox.lock();
        let Some(existing) = g.blobs.get(&blob_id) else {
            return ERR_BLOB_GONE;
        };
        if existing.blob_gen != blob_gen {
            return ERR_BLOB_GONE;
        }
        if dst.len() < existing.data.len() {
            return ERR_SHORT_BUF;
        }
        let stored = g.blobs.remove(&blob_id).unwrap();
        g.blob_bytes_total = g.blob_bytes_total.saturating_sub(stored.data.len());
        let len = stored.data.len();
        dst[..len].copy_from_slice(&stored.data);
        len as isize
    }

    pub fn take_blob_owned(
        &self,
        port_handle: u64,
        blob_id: u64,
        blob_gen: u32,
        expected_len: u32,
    ) -> Result<Bytes, isize> {
        let Some(port) = self.ports.lock().get(&port_handle).cloned() else {
            return Err(ERR_PORT_CLOSED);
        };
        let mut g = port.inbox.lock();
        let Some(existing) = g.blobs.get(&blob_id) else {
            return Err(ERR_BLOB_GONE);
        };
        if existing.blob_gen != blob_gen {
            return Err(ERR_BLOB_GONE);
        }
        if existing.data.len() != expected_len as usize {
            return Err(ERR_INVALID_ARG);
        }
        let stored = g.blobs.remove(&blob_id).unwrap();
        g.blob_bytes_total = g.blob_bytes_total.saturating_sub(stored.data.len());
        Ok(stored.data)
    }

    pub fn shutdown(&self) {
        if self.shutdown_flag.swap(true, Ordering::AcqRel) {
            return;
        }
        let handles: Vec<u64> = { self.ports.lock().keys().copied().collect() };
        for h in handles {
            self.close_port_internal(h, true);
        }
        // Close `task_tx` AFTER enabling `supervisor_done` waiter + checking `supervisor_exited`
        // so `notify_waiters()` can never be lost in the race between dropping `task_tx` and awaiting (`P1-05`)!
        let sup_done = Arc::clone(&self.supervisor_done);
        let sup_exited = Arc::clone(&self.supervisor_exited);
        self.rt_handle.block_on(async {
            let notified = sup_done.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let had_tx = { self.task_tx.lock().take().is_some() };
            if had_tx && !sup_exited.load(Ordering::Acquire) {
                let _ = tokio::time::timeout(Duration::from_secs(2), notified).await;
            }
        });
        let mux_opt = self
            .rt_handle
            .block_on(async { self.mux.lock().await.take() });
        if let Some(mux) = mux_opt {
            self.record_peak_leases(mux.peak_active_leases());
            self.rt_handle.block_on(async {
                mux.await_cleanup_tasks(Duration::from_secs(3)).await;
            });
            mux.shutdown();
        }
        if let Some(rt) = self.rt.lock().take() {
            rt.shutdown_timeout(Duration::from_secs(1));
        }
    }

    async fn dispatch_submission(&self, port: Arc<Port>, sub: QueuedSubmission) {
        let hdr = sub.hdr;
        let token = sub.settle_token;
        if sub.cancel_flag.load(Ordering::Acquire) {
            return;
        }

        let queue_elapsed_ms = sub.submitted_at.elapsed().as_millis() as u64;
        let default_timeout_ms = self.default_timeout_ms.load(Ordering::Acquire);
        let rem_budget = match hdr
            .timeout
            .remaining_budget_ms(queue_elapsed_ms, Some(default_timeout_ms))
        {
            Ok(opt) => opt,
            Err(status) => {
                let elapsed_us =
                    sub.submitted_at.elapsed().as_micros().min(u32::MAX as u128) as u32;
                port.settle_command(
                    hdr.req_id,
                    token,
                    status,
                    hdr.slot_id,
                    hdr.slot_gen,
                    0,
                    elapsed_us,
                    Bytes::from_static(b"{\"error\":\"operation timed out in queue\"}"),
                );
                return;
            }
        };

        let OpcodeKind::Business(op) = hdr.opcode else {
            port.settle_command(
                hdr.req_id,
                token,
                WireStatus::InputErr,
                hdr.slot_id,
                hdr.slot_gen,
                0,
                1,
                Bytes::from_static(b"{\"error\":\"unsupported transport control in FFI mode\"}"),
            );
            return;
        };

        #[cfg(any(test, feature = "test-synthetic-ops"))]
        if op == RequestOpcode::OpCdpPassthrough && hdr.subcode >= 0xFF00 {
            self.handle_synthetic_test_op(&port, &sub, rem_budget).await;
            return;
        }

        // Self-deadlined polling ops manage `rem_budget` internally so rich `AssertFail` reasons are never preempted (`P1-07`).
        let is_self_deadlined = matches!(
            op,
            RequestOpcode::OpLocatorAssert
                | RequestOpcode::OpPageAssert
                | RequestOpcode::OpLocatorAction
        );
        let outer_timeout = if is_self_deadlined {
            None
        } else {
            rem_budget.map(|ms| (ms, Duration::from_millis(ms)))
        };

        let cancel_notified = sub.cancel_notify.notified();
        tokio::pin!(cancel_notified);
        cancel_notified.as_mut().enable();
        if sub.cancel_flag.load(Ordering::Acquire) {
            return;
        }
        let exec_fut = self.execute_business_op(
            &port,
            op,
            hdr,
            &sub.payload,
            rem_budget,
            &sub.cancel_flag,
            sub._large_budget,
        );
        let result = tokio::select! {
            _ = &mut cancel_notified => {
                return;
            }
            res = async {
                match outer_timeout {
                    Some((ms, dur)) => match tokio::time::timeout(dur, exec_fut).await {
                        Ok(inner) => inner,
                        Err(_) => Err((WireStatus::Timeout, format!("operation {op:?} timed out after {ms}ms"))),
                    },
                    None => exec_fut.await,
                }
            } => res,
        };

        if sub.cancel_flag.load(Ordering::Acquire) {
            return;
        }

        let elapsed_us = sub.submitted_at.elapsed().as_micros().min(u32::MAX as u128) as u32;
        match result {
            Ok((target_seq, body)) => {
                port.settle_command(
                    hdr.req_id,
                    token,
                    WireStatus::Ok,
                    hdr.slot_id,
                    hdr.slot_gen,
                    target_seq,
                    elapsed_us,
                    body,
                );
            }
            Err((status, msg)) => {
                let err_json = serde_json::to_vec(&json!({ "error": msg })).unwrap_or_default();
                port.settle_command(
                    hdr.req_id,
                    token,
                    status,
                    hdr.slot_id,
                    hdr.slot_gen,
                    0,
                    elapsed_us,
                    Bytes::from(err_json),
                );
            }
        }
    }

    #[cfg(any(test, feature = "test-synthetic-ops"))]
    async fn handle_synthetic_test_op(
        &self,
        port: &Arc<Port>,
        sub: &QueuedSubmission,
        rem_budget: Option<u64>,
    ) {
        let hdr = sub.hdr;
        let token = sub.settle_token;

        match hdr.subcode {
            // 0xFF01: Wait until 0xFF02 triggers barrier (tests capacity-1 SubmissionQueue vs InFlightTable!)
            0xFF01 => {
                let wait_barrier = async {
                    loop {
                        let notified = port.synthetic_barrier.notified();
                        tokio::pin!(notified);
                        notified.as_mut().enable();
                        if port.synthetic_barrier_tripped.load(Ordering::Acquire) {
                            break;
                        }
                        notified.await;
                    }
                };
                match rem_budget {
                    Some(ms) => {
                        if tokio::time::timeout(Duration::from_millis(ms), wait_barrier)
                            .await
                            .is_err()
                        {
                            port.settle_command(
                                hdr.req_id,
                                token,
                                WireStatus::Timeout,
                                hdr.slot_id,
                                hdr.slot_gen,
                                0,
                                100,
                                Bytes::from_static(b"{\"error\":\"timeout\"}"),
                            );
                            return;
                        }
                    }
                    None => wait_barrier.await,
                }
                port.settle_command(
                    hdr.req_id,
                    token,
                    WireStatus::Ok,
                    hdr.slot_id,
                    hdr.slot_gen,
                    1,
                    10,
                    Bytes::from_static(b"{\"released\":true}"),
                );
            }
            // 0xFF02: Trigger barrier releasing 0xFF01
            0xFF02 => {
                port.synthetic_barrier_tripped
                    .store(true, Ordering::Release);
                port.synthetic_barrier.notify_waiters();
                port.settle_command(
                    hdr.req_id,
                    token,
                    WireStatus::Ok,
                    hdr.slot_id,
                    hdr.slot_gen,
                    2,
                    5,
                    Bytes::from_static(b"{\"triggered\":true}"),
                );
            }
            // 0xFF03: Return payload of requested byte size (bounded by MAX_UNCLAIMED_BLOB_BYTES, P3-01!)
            0xFF03 => {
                let len = serde_json::from_slice::<Value>(&sub.payload)
                    .ok()
                    .and_then(|v| v.get("size").and_then(Value::as_u64))
                    .unwrap_or(65537) as usize;
                if len > MAX_UNCLAIMED_BLOB_BYTES {
                    port.settle_command(
                        hdr.req_id,
                        token,
                        WireStatus::InputErr,
                        hdr.slot_id,
                        hdr.slot_gen,
                        0,
                        5,
                        Bytes::from_static(b"{\"error\":\"ERR_BLOB_QUOTA_EXCEEDED\"}"),
                    );
                    return;
                }
                let data = vec![b'X'; len];
                port.settle_command(
                    hdr.req_id,
                    token,
                    WireStatus::Ok,
                    hdr.slot_id,
                    hdr.slot_gen,
                    3,
                    10,
                    Bytes::from(data),
                );
            }
            // 0xFF04: Deliberately panic inside async task (tests JoinSet supervisor -> InternalPanic!)
            0xFF04 => {
                panic!("deliberate supervised task panic test");
            }
            _ => {
                port.settle_command(
                    hdr.req_id,
                    token,
                    WireStatus::Ok,
                    hdr.slot_id,
                    hdr.slot_gen,
                    0,
                    1,
                    sub.payload.clone(),
                );
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn execute_business_op(
        &self,
        port: &Arc<Port>,
        op: RequestOpcode,
        hdr: RequestHeader,
        payload: &Bytes,
        rem_budget: Option<u64>,
        cancel_flag: &Arc<AtomicBool>,
        mut large_budget: Option<LargePayloadBudgetGuard>,
    ) -> Result<(u32, Bytes), (WireStatus, String)> {
        let deadline = rem_budget.map(|ms| Instant::now() + Duration::from_millis(ms));
        let step_timeout = |dl_opt: Option<Instant>,
                            timeout_status: WireStatus,
                            reason: &str|
         -> Result<Duration, (WireStatus, String)> {
            match dl_opt {
                Some(dl) => match dl.checked_duration_since(Instant::now()) {
                    Some(d) if !d.is_zero() => Ok(d),
                    _ => Err((timeout_status, reason.to_string())),
                },
                // Truly unbounded when `timeout == 0` (`R2-P1-09`: ~10 years avoids `Instant::now() + dur` overflow!)
                None => Ok(Duration::from_secs(315_360_000)),
            }
        };
        let cdp_timeout = step_timeout(deadline, WireStatus::Timeout, "operation timed out")?;
        let args: Value = if payload.is_empty() {
            json!({})
        } else {
            serde_json::from_slice(payload)
                .map_err(|e| (WireStatus::InputErr, format!("invalid JSON payload: {e}")))?
        };

        type ResolvedPageLease = (Arc<CdpBrowserMux>, u64, String, LeaseOpGuard);
        let resolve_page = |port: &Arc<Port>,
                            slot_id: u16,
                            slot_gen: u16|
         -> Result<ResolvedPageLease, (WireStatus, String)> {
            let slots = port.slots.lock();
            let sl = slots.get(&slot_id).ok_or_else(|| {
                (
                    WireStatus::TargetClosed,
                    format!("slot {slot_id} is closed"),
                )
            })?;
            if sl.slot_gen != slot_gen {
                return Err((
                    WireStatus::TargetClosed,
                    format!("stale slot_gen {slot_gen} (expected {})", sl.slot_gen),
                ));
            }
            if sl.lifecycle.is_cancelled() {
                return Err((WireStatus::TargetClosed, "context lease closed".into()));
            }
            if !sl.mux.is_healthy()
                || sl.mux.conn_id() != sl.mux_conn_id
                || sl.mux.current_epoch() != sl.browser_epoch
            {
                return Err((
                    WireStatus::TargetClosed,
                    "browser connection or epoch retired".into(),
                ));
            }
            sl.lifecycle.active_ops.fetch_add(1, Ordering::AcqRel);
            Ok((
                Arc::clone(&sl.mux),
                sl.page_id,
                sl.browser_context_id.clone(),
                LeaseOpGuard(Arc::clone(&sl.lifecycle)),
            ))
        };

        match op {
            RequestOpcode::OpCtxLease if hdr.subcode == 1 || hdr.subcode == 2 => {
                // subcode 1: attach an existing secondary popup page_id in the same BrowserContext.
                // subcode 2: create a new secondary page tab inside the same BrowserContext (`context.newPage()`).
                let (mux, parent_page_id, _, _parent_guard) =
                    resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                let parent_bcid = mux
                    .browser_context_id(parent_page_id)
                    .map_err(|e| map_cdp_err(&mux, Some(parent_page_id), e))?;
                let mux_conn_id = mux.conn_id();
                let browser_epoch = mux.current_epoch();
                let auto_sub_id = args
                    .get("auto_subscribe_sub_id")
                    .and_then(Value::as_u64)
                    .map(|n| n as u32)
                    .filter(|&n| n > 0);
                let page_id = if hdr.subcode == 1 {
                    let target_pid =
                        args.get("page_id").and_then(Value::as_u64).ok_or_else(|| {
                            (
                                WireStatus::InputErr,
                                "missing page_id for popup attach".into(),
                            )
                        })?;
                    let target_bcid = mux
                        .browser_context_id(target_pid)
                        .map_err(|e| map_cdp_err(&mux, Some(target_pid), e))?;
                    if target_bcid != parent_bcid {
                        return Err((
                            WireStatus::InputErr,
                            "popup page does not belong to parent BrowserContext".into(),
                        ));
                    }
                    target_pid
                } else {
                    mux.mark_page_non_recyclable(parent_page_id);
                    mux.create_secondary_page_in_context(&parent_bcid)
                        .await
                        .map_err(|e| map_cdp_err(&mux, Some(parent_page_id), e))?
                };
                let (slot_id, slot_gen) = port
                    .allocate_slot_id()
                    .map_err(|e| (WireStatus::InputErr, e))?;
                let lifecycle = Arc::new(LeaseLifecycle::new());
                let sub_stop = Arc::new(AtomicBool::new(false));
                port.slots.lock().insert(
                    slot_id,
                    SlotLease {
                        slot_gen,
                        mux: Arc::clone(&mux),
                        mux_conn_id,
                        browser_epoch,
                        browser_context_id: parent_bcid.clone(),
                        page_id,
                        owns_context: false,
                        sub_id: auto_sub_id,
                        sub_stop: Arc::clone(&sub_stop),
                        lifecycle: Arc::clone(&lifecycle),
                    },
                );
                if port.inbox.lock().closing || cancel_flag.load(Ordering::Acquire) {
                    sub_stop.store(true, Ordering::Release);
                    let mut slots = port.slots.lock();
                    if slots
                        .get(&slot_id)
                        .is_some_and(|sl| sl.slot_gen == slot_gen)
                    {
                        slots.remove(&slot_id);
                    }
                    return Err((
                        WireStatus::Cancelled,
                        "secondary page lease cancelled".into(),
                    ));
                }
                let seq = mux.current_event_seq(page_id) as u32;
                let url = mux.current_page_url(page_id);
                if let Some(sub_id) = auto_sub_id
                    && let Some(notify) = mux.page_notify(page_id)
                {
                    let mux_sub = Arc::clone(&mux);
                    let port_sub = Arc::clone(port);
                    let mut cursor = seq as u64;
                    tokio::spawn(async move {
                        loop {
                            let notified = notify.notified();
                            tokio::pin!(notified);
                            notified.as_mut().enable();
                            if sub_stop.load(Ordering::Acquire) || port_sub.inbox.lock().closing {
                                break;
                            }
                            let batch = mux_sub.events_since(page_id, cursor);
                            for ev in batch {
                                cursor = ev.seq;
                                port_sub.push_subscription_event(
                                    sub_id,
                                    slot_id,
                                    slot_gen,
                                    ev.seq as u32,
                                    json_bytes(&ev),
                                );
                            }
                            notified.await;
                        }
                    });
                }
                let resp = json!({
                    "slotId": slot_id,
                    "slotGen": slot_gen,
                    "pageId": page_id,
                    "browserContextId": parent_bcid,
                    "eventSeq": seq,
                    "url": url,
                    "subscribed": auto_sub_id.is_some(),
                });
                Ok((seq, json_bytes(&resp)))
            }
            RequestOpcode::OpCtxLease => {
                let mux = self
                    .ensure_mux()
                    .await
                    .map_err(|e| (WireStatus::TargetClosed, e.to_string()))?;
                let mux_conn_id = mux.conn_id();
                let browser_epoch = mux.current_epoch();
                let mut lease_args = args.clone();
                let auto_sub_id = lease_args
                    .as_object_mut()
                    .and_then(|m| m.remove("auto_subscribe_sub_id"))
                    .and_then(|v| v.as_u64())
                    .map(|n| n as u32)
                    .filter(|&n| n > 0);
                let opts: ContextLeaseOptions = if lease_args.is_null() {
                    ContextLeaseOptions::default()
                } else {
                    serde_json::from_value(lease_args).map_err(|e| {
                        (
                            WireStatus::InputErr,
                            format!("invalid ContextLeaseOptions: {e}"),
                        )
                    })?
                };
                let (ctx_id, page_id) = mux
                    .lease_context(opts)
                    .await
                    .map_err(|e| map_cdp_err(&mux, None, e))?;
                self.record_peak_leases(mux.peak_active_leases());
                let (slot_id, slot_gen) = match port.allocate_slot_id() {
                    Ok(pair) => pair,
                    Err(e) => {
                        let _ = mux.release_context(&ctx_id).await;
                        return Err((WireStatus::InputErr, e));
                    }
                };
                let lifecycle = Arc::new(LeaseLifecycle::new());
                let sub_stop = Arc::new(AtomicBool::new(false));
                port.slots.lock().insert(
                    slot_id,
                    SlotLease {
                        slot_gen,
                        mux: Arc::clone(&mux),
                        mux_conn_id,
                        browser_epoch,
                        browser_context_id: ctx_id.clone(),
                        page_id,
                        owns_context: true,
                        sub_id: auto_sub_id,
                        sub_stop: Arc::clone(&sub_stop),
                        lifecycle: Arc::clone(&lifecycle),
                    },
                );
                // Linearized post-insert close/cancel check (`P1-05`):
                // `close_port_internal` sets `inbox.closing = true` BEFORE draining `slots`.
                if port.inbox.lock().closing || cancel_flag.load(Ordering::Acquire) {
                    sub_stop.store(true, Ordering::Release);
                    let should_release = {
                        let mut slots = port.slots.lock();
                        if slots
                            .get(&slot_id)
                            .is_some_and(|sl| sl.slot_gen == slot_gen)
                        {
                            slots.remove(&slot_id);
                            true
                        } else {
                            false
                        }
                    };
                    if should_release {
                        lifecycle.cancel();
                        let quiesced = lifecycle.await_quiesced(Duration::from_secs(2)).await;
                        let _ = mux.release_context_with_policy(&ctx_id, quiesced).await;
                    }
                    return Err((WireStatus::Cancelled, "context lease cancelled".into()));
                }
                let seq = mux.current_event_seq(page_id) as u32;
                if let Some(sub_id) = auto_sub_id
                    && let Some(notify) = mux.page_notify(page_id)
                {
                    let mux_sub = Arc::clone(&mux);
                    let port_sub = Arc::clone(port);
                    let mut cursor = seq as u64;
                    tokio::spawn(async move {
                        loop {
                            let notified = notify.notified();
                            tokio::pin!(notified);
                            notified.as_mut().enable();
                            if sub_stop.load(Ordering::Acquire) || port_sub.inbox.lock().closing {
                                break;
                            }
                            let batch = mux_sub.events_since(page_id, cursor);
                            for ev in batch {
                                cursor = ev.seq;
                                port_sub.push_subscription_event(
                                    sub_id,
                                    slot_id,
                                    slot_gen,
                                    ev.seq as u32,
                                    json_bytes(&ev),
                                );
                            }
                            notified.await;
                        }
                    });
                }
                let resp = json!({
                    "slotId": slot_id,
                    "slotGen": slot_gen,
                    "pageId": page_id,
                    "browserContextId": ctx_id,
                    "eventSeq": seq,
                    "subscribed": auto_sub_id.is_some(),
                });
                Ok((seq, json_bytes(&resp)))
            }
            RequestOpcode::OpCtxRelease | RequestOpcode::OpClose if hdr.subcode == 0 => {
                // Single unified release implementation (`R2-P0-02` & `R2-P3-02`):
                // atomically invalidates lease, cancels & quiesces all active operations, then releases context!
                let removed = {
                    let mut slots = port.slots.lock();
                    match slots.get(&hdr.slot_id) {
                        Some(sl) if sl.slot_gen == hdr.slot_gen => slots.remove(&hdr.slot_id),
                        Some(sl) => {
                            return Err((
                                WireStatus::TargetClosed,
                                format!(
                                    "stale slot_gen {} (expected {})",
                                    hdr.slot_gen, sl.slot_gen
                                ),
                            ));
                        }
                        None => None,
                    }
                };
                if let Some(sl) = removed {
                    // Transfer detached slot to a cancellation-independent tracked cleanup task (`R3-P1-03`)
                    // so cancelling or timing out `OpCtxRelease` can NEVER leak a physical context permit!
                    let (done_tx, done_rx) =
                        tokio::sync::oneshot::channel::<Result<(), (WireStatus, String)>>();
                    let mux_c = Arc::clone(&sl.mux);
                    mux_c.spawn_tracked_cleanup(async move {
                        sl.lifecycle.cancel();
                        sl.sub_stop.store(true, Ordering::Release);
                        if let Some(n) = sl.mux.page_notify(sl.page_id) {
                            n.notify_waiters();
                        }
                        if let Some(w) = sl.mux.wake_notify(sl.page_id) {
                            w.notify_waiters();
                        }
                        // If operations failed to quiesce within the bound, prohibit recycling and force full dispose (`R3-P1-03`)!
                        let quiesced = sl.lifecycle.await_quiesced(Duration::from_secs(3)).await;
                        let res = if !sl.owns_context {
                            sl.mux.close_secondary_page(sl.page_id).await
                        } else if quiesced {
                            sl.mux
                                .release_context_fast_async(&sl.browser_context_id, true)
                                .await
                        } else {
                            sl.mux
                                .release_context_with_policy(&sl.browser_context_id, false)
                                .await
                        }
                        .map_err(|e| map_cdp_err(&sl.mux, Some(sl.page_id), e));
                        let _ = done_tx.send(res);
                    });
                    done_rx
                        .await
                        .map_err(|_| (WireStatus::TargetClosed, "release task closed".into()))??;
                }
                Ok((0, Bytes::from_static(b"{\"released\":true}")))
            }
            RequestOpcode::OpClose => {
                // subcode 2: release remote JSHandle / ElementHandle
                let (mux, page_id, _, _lease_guard) =
                    resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                if let Some(obj_id) = args.get("objectId").and_then(Value::as_str) {
                    let _ = mux.release_handle(page_id, obj_id).await;
                }
                Ok((
                    mux.current_event_seq(page_id) as u32,
                    Bytes::from_static(b"{\"ok\":true}"),
                ))
            }
            RequestOpcode::OpNav => {
                let (mux, page_id, _, lease_guard) = resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                lease_guard.ensure_active()?;
                let res = match hdr.subcode {
                    1 => {
                        let url = args
                            .get("url")
                            .and_then(Value::as_str)
                            .ok_or_else(|| (WireStatus::InputErr, "missing url".into()))?;
                        let wait_until = args
                            .get("waitUntil")
                            .and_then(Value::as_str)
                            .unwrap_or("load");
                        mux.goto(page_id, url, wait_until, cdp_timeout)
                            .await
                            .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?
                    }
                    2 => {
                        let wait_until = args
                            .get("waitUntil")
                            .and_then(Value::as_str)
                            .unwrap_or("load");
                        mux.reload(page_id, wait_until, cdp_timeout)
                            .await
                            .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?
                    }
                    3 => mux
                        .navigate_history(page_id, -1, cdp_timeout)
                        .await
                        .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?,
                    4 => mux
                        .navigate_history(page_id, 1, cdp_timeout)
                        .await
                        .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?,
                    5 => {
                        let html = args.get("html").and_then(Value::as_str).unwrap_or("");
                        let expr = format!(
                            "document.open(); {MAIN_WORLD_RAF_TRACKER}; document.write({}); document.close(); true",
                            serde_json::to_string(html).unwrap_or_else(|_| "\"\"".into())
                        );
                        mux.eval_in_world(page_id, false, &expr, true, cdp_timeout)
                            .await
                            .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                        json!({ "ok": true })
                    }
                    other => {
                        return Err((
                            WireStatus::InputErr,
                            format!("unknown OpNav subcode {other}"),
                        ));
                    }
                };
                Ok((mux.current_event_seq(page_id) as u32, json_bytes(&res)))
            }
            RequestOpcode::OpWaitLoad => {
                let (mux, page_id, _, _lease_guard) =
                    resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                if hdr.subcode == 3 {
                    let cur = mux
                        .current_url(page_id)
                        .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                    return Ok((
                        mux.current_event_seq(page_id) as u32,
                        json_bytes(&json!({ "url": cur })),
                    ));
                }
                if hdr.subcode == 2 {
                    // Response body read governed by normal SubmissionQueue/InFlightTable backpressure (`P1-03`).
                    let net_id = args
                        .get("networkId")
                        .and_then(Value::as_str)
                        .ok_or_else(|| (WireStatus::InputErr, "missing networkId".into()))?;
                    let body = mux
                        .get_response_body(page_id, net_id)
                        .await
                        .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                    return Ok((mux.current_event_seq(page_id) as u32, Bytes::from(body)));
                }
                let state = args.get("state").and_then(Value::as_str).unwrap_or("load");
                mux.wait_for_load_state(page_id, state, cdp_timeout)
                    .await
                    .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                Ok((
                    mux.current_event_seq(page_id) as u32,
                    json_bytes(&json!({ "url": mux.current_url(page_id).unwrap_or_default() })),
                ))
            }
            RequestOpcode::OpEmulate => {
                let (mux, page_id, _, _lease_guard) =
                    resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                match hdr.subcode {
                    1 => {
                        let w = args.get("width").and_then(Value::as_u64).unwrap_or(1280) as u32;
                        let h = args.get("height").and_then(Value::as_u64).unwrap_or(720) as u32;
                        mux.set_viewport(page_id, w, h)
                            .await
                            .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                    }
                    2 => {
                        let scheme = args
                            .get("colorScheme")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        mux.set_emulated_media(page_id, scheme, cdp_timeout)
                            .await
                            .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                    }
                    3 => {
                        let headers = args.get("headers").cloned().unwrap_or_else(|| json!({}));
                        mux.set_extra_http_headers(page_id, headers, cdp_timeout)
                            .await
                            .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                    }
                    _ => {}
                }
                Ok((
                    mux.current_event_seq(page_id) as u32,
                    Bytes::from_static(b"{\"ok\":true}"),
                ))
            }
            RequestOpcode::OpClock => {
                let (mux, page_id, _, _lease_guard) =
                    resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                let fixed_ms = args
                    .get("fixedTimeMs")
                    .and_then(Value::as_f64)
                    .ok_or_else(|| (WireStatus::InputErr, "missing fixedTimeMs".into()))?;
                let script = build_fixed_time_script(fixed_ms);
                mux.add_init_script(page_id, script, true)
                    .await
                    .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                Ok((
                    mux.current_event_seq(page_id) as u32,
                    Bytes::from_static(b"{\"ok\":true}"),
                ))
            }
            RequestOpcode::OpCtxInitScript => {
                let (mux, page_id, _, _lease_guard) =
                    resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                let script = args
                    .get("source")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                mux.add_init_script(page_id, script, false)
                    .await
                    .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                Ok((
                    mux.current_event_seq(page_id) as u32,
                    Bytes::from_static(b"{\"ok\":true}"),
                ))
            }
            RequestOpcode::OpCtxOffline => {
                let (mux, page_id, _, _lease_guard) =
                    resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                let offline = args
                    .get("offline")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                mux.set_offline(page_id, offline)
                    .await
                    .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                Ok((
                    mux.current_event_seq(page_id) as u32,
                    Bytes::from_static(b"{\"ok\":true}"),
                ))
            }
            RequestOpcode::OpCtxCookies => {
                let (mux, page_id, ctx_id, _lease_guard) =
                    resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                match hdr.subcode {
                    1 => {
                        let res = mux
                            .transport()
                            .send_command(
                                None,
                                "Storage.getCookies",
                                json!({ "browserContextId": ctx_id }),
                                Some(cdp_timeout),
                            )
                            .await
                            .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                        Ok((mux.current_event_seq(page_id) as u32, json_bytes(&res)))
                    }
                    2 => {
                        let cookies = args.get("cookies").cloned().unwrap_or_else(|| json!([]));
                        mux.transport()
                            .send_command(
                                None,
                                "Storage.setCookies",
                                json!({ "browserContextId": ctx_id, "cookies": cookies }),
                                Some(cdp_timeout),
                            )
                            .await
                            .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                        Ok((
                            mux.current_event_seq(page_id) as u32,
                            Bytes::from_static(b"{\"ok\":true}"),
                        ))
                    }
                    3 => {
                        mux.transport()
                            .send_command(
                                None,
                                "Storage.clearCookies",
                                json!({ "browserContextId": ctx_id }),
                                Some(cdp_timeout),
                            )
                            .await
                            .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                        Ok((
                            mux.current_event_seq(page_id) as u32,
                            Bytes::from_static(b"{\"ok\":true}"),
                        ))
                    }
                    _ => Err((WireStatus::InputErr, "unknown OpCtxCookies subcode".into())),
                }
            }
            RequestOpcode::OpEval => {
                let (mux, page_id, _, lease_guard) = resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                lease_guard.ensure_active()?;
                let frame_id = args.get("frameId").and_then(Value::as_str);
                let res = match hdr.subcode {
                    // 1: main world returnByValue; 2: isolated world returnByValue; 3: return objectId handle
                    1..=3 => {
                        let expr = args
                            .get("expression")
                            .and_then(Value::as_str)
                            .unwrap_or("undefined");
                        let isolated = hdr.subcode == 2;
                        let by_val = hdr.subcode != 3;
                        mux.eval_in_frame(page_id, frame_id, isolated, expr, by_val, cdp_timeout)
                            .await
                            .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?
                    }
                    // 4: callFunctionOn remote objectId handle
                    4 => {
                        let obj_id = args
                            .get("objectId")
                            .and_then(Value::as_str)
                            .ok_or_else(|| (WireStatus::InputErr, "missing objectId".into()))?;
                        let fn_decl = args
                            .get("functionDeclaration")
                            .and_then(Value::as_str)
                            .ok_or_else(|| {
                                (WireStatus::InputErr, "missing functionDeclaration".into())
                            })?;
                        let fn_arg = args.get("arg").cloned().unwrap_or(Value::Null);
                        let by_val = args
                            .get("returnByValue")
                            .and_then(Value::as_bool)
                            .unwrap_or(true);
                        mux.call_function_on_handle(
                            page_id,
                            obj_id,
                            fn_decl,
                            fn_arg,
                            by_val,
                            cdp_timeout,
                        )
                        .await
                        .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?
                    }
                    // 5: describe_element_frames via true handle session (`R2-P2-06`)
                    5 => {
                        let obj_id = args
                            .get("objectId")
                            .and_then(Value::as_str)
                            .ok_or_else(|| (WireStatus::InputErr, "missing objectId".into()))?;
                        mux.describe_element_frames(page_id, obj_id, cdp_timeout)
                            .await
                            .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?
                    }
                    _ => return Err((WireStatus::InputErr, "unknown OpEval subcode".into())),
                };
                if let Some(exc) = res.get("exceptionDetails") {
                    let msg = exc
                        .pointer("/exception/description")
                        .and_then(Value::as_str)
                        .or_else(|| exc.get("text").and_then(Value::as_str))
                        .unwrap_or("Evaluation exception")
                        .to_string();
                    return Err((WireStatus::InputErr, msg));
                }
                Ok((mux.current_event_seq(page_id) as u32, json_bytes(&res)))
            }
            RequestOpcode::OpInputRaw => {
                let (mux, page_id, _, lease_guard) = resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                step_timeout(deadline, WireStatus::Timeout, "raw input timed out")?;
                lease_guard.ensure_active()?;
                match hdr.subcode {
                    1 => {
                        let key = args
                            .get("key")
                            .and_then(Value::as_str)
                            .ok_or_else(|| (WireStatus::InputErr, "missing key".into()))?
                            .to_string();
                        mux.dispatch_input(page_id, InputAction::Press { key }, deadline)
                            .await
                            .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                    }
                    2 => {
                        let text = args
                            .get("text")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        mux.dispatch_input(page_id, InputAction::TypeText { text }, deadline)
                            .await
                            .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                    }
                    3 => {
                        let x = args.get("x").and_then(Value::as_f64).unwrap_or(0.0);
                        let y = args.get("y").and_then(Value::as_f64).unwrap_or(0.0);
                        mux.dispatch_input(page_id, InputAction::Hover { x, y }, deadline)
                            .await
                            .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                    }
                    4 => {
                        let x = args.get("x").and_then(Value::as_f64).unwrap_or(0.0);
                        let y = args.get("y").and_then(Value::as_f64).unwrap_or(0.0);
                        let button = args
                            .get("button")
                            .and_then(Value::as_str)
                            .unwrap_or("left")
                            .to_string();
                        mux.dispatch_input(page_id, InputAction::Click { x, y, button }, deadline)
                            .await
                            .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                    }
                    _ => return Err((WireStatus::InputErr, "unknown OpInputRaw subcode".into())),
                }
                Ok((
                    mux.current_event_seq(page_id) as u32,
                    Bytes::from_static(b"{\"ok\":true}"),
                ))
            }
            RequestOpcode::OpLocatorQuery => {
                let (mux, page_id, _, lease_guard) = resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                lease_guard.ensure_active()?;
                let by_val = args
                    .get("returnByValue")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let res = if hdr.subcode == 2 || hdr.subcode == 3 {
                    let steps = args.get("steps").cloned().unwrap_or_else(|| json!([]));
                    let fn_decl = args
                        .get("functionDeclaration")
                        .and_then(Value::as_str)
                        .ok_or_else(|| {
                            (WireStatus::InputErr, "missing functionDeclaration".into())
                        })?;
                    let has_arg = args.get("hasArg").and_then(Value::as_bool).unwrap_or(false);
                    let fn_arg = args.get("arg").cloned().unwrap_or(Value::Null);
                    mux.eval_locator_in_main_world(
                        page_id,
                        steps,
                        fn_decl,
                        has_arg,
                        fn_arg,
                        hdr.subcode == 3,
                        by_val,
                        cdp_timeout,
                    )
                    .await
                    .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?
                } else if let Some(pw_fn) = args.get("pwFn").and_then(Value::as_str) {
                    let pw_args = args
                        .get("pwArgs")
                        .and_then(Value::as_array)
                        .map(Vec::as_slice)
                        .unwrap_or(&[]);
                    mux.call_pw_fn(page_id, pw_fn, pw_args, by_val, cdp_timeout)
                        .await
                        .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?
                } else {
                    let isolated = args
                        .get("isolated")
                        .and_then(Value::as_bool)
                        .unwrap_or(true);
                    let expr = args
                        .get("expression")
                        .and_then(Value::as_str)
                        .ok_or_else(|| (WireStatus::InputErr, "missing query expression".into()))?;
                    mux.eval_in_world(page_id, isolated, expr, by_val, cdp_timeout)
                        .await
                        .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?
                };
                if let Some(exc) = res.get("exceptionDetails") {
                    let msg = exc
                        .pointer("/exception/description")
                        .and_then(Value::as_str)
                        .unwrap_or("Locator query failed")
                        .to_string();
                    return Err((WireStatus::InputErr, msg));
                }
                Ok((mux.current_event_seq(page_id) as u32, json_bytes(&res)))
            }
            RequestOpcode::OpLocatorAssert | RequestOpcode::OpPageAssert => {
                let (mux, page_id, _, lease_guard) = resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                let wake = mux
                    .wake_notify(page_id)
                    .ok_or_else(|| (WireStatus::TargetClosed, "page closed".into()))?;

                if op == RequestOpcode::OpPageAssert && hdr.subcode == 1 {
                    // URL assertion driven directly by PageState + page_notify (`P1-14`: never invert CDP/eval errors!)
                    let page_notify = mux
                        .page_notify(page_id)
                        .ok_or_else(|| (WireStatus::TargetClosed, "page closed".into()))?;
                    let expected = args.get("expected").and_then(Value::as_str).unwrap_or("");
                    let is_regex = args
                        .get("isRegex")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let regex_flags = args.get("flags").and_then(Value::as_str).unwrap_or("");
                    let is_not = args.get("isNot").and_then(Value::as_bool).unwrap_or(false);

                    loop {
                        lease_guard.ensure_active()?;
                        let notified = page_notify.notified();
                        tokio::pin!(notified);
                        notified.as_mut().enable();
                        let lease_cancelled = lease_guard.0.cancel_notify.notified();
                        tokio::pin!(lease_cancelled);
                        lease_cancelled.as_mut().enable();
                        let cur_url = mux
                            .current_url(page_id)
                            .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                        let matched = if is_regex {
                            let eval_budget = step_timeout(
                                deadline,
                                WireStatus::AssertFail,
                                &format!(
                                    "Expected page URL to match '{expected}', received '{cur_url}'"
                                ),
                            )?;
                            let check_expr = format!(
                                "new RegExp({}, {}).test({})",
                                serde_json::to_string(expected).unwrap(),
                                serde_json::to_string(regex_flags).unwrap(),
                                serde_json::to_string(&cur_url).unwrap()
                            );
                            match mux
                                .eval_in_world(page_id, true, &check_expr, true, eval_budget)
                                .await
                            {
                                Ok(v) => {
                                    if let Some(exc) = v.get("exceptionDetails") {
                                        let msg = exc
                                            .pointer("/exception/description")
                                            .and_then(Value::as_str)
                                            .or_else(|| exc.get("text").and_then(Value::as_str))
                                            .unwrap_or("Invalid URL RegExp")
                                            .to_string();
                                        if msg.contains("Cannot find context")
                                            || msg.contains("Execution context was destroyed")
                                        {
                                            if let Some(dl) = deadline
                                                && Instant::now() >= dl
                                            {
                                                return Err((WireStatus::Timeout, msg));
                                            }
                                            continue;
                                        }
                                        return Err((WireStatus::InputErr, msg));
                                    }
                                    v.pointer("/result/value")
                                        .and_then(Value::as_bool)
                                        .ok_or_else(|| {
                                            (
                                                WireStatus::InputErr,
                                                "URL RegExp test did not return boolean".into(),
                                            )
                                        })?
                                }
                                Err(CdpError::ProtocolError { ref message, .. })
                                    if message.contains("Cannot find context")
                                        || message.contains("Execution context was destroyed") =>
                                {
                                    if let Some(dl) = deadline
                                        && Instant::now() >= dl
                                    {
                                        return Err((WireStatus::Timeout, message.clone()));
                                    }
                                    continue;
                                }
                                Err(e) => return Err(map_cdp_err(&mux, Some(page_id), e)),
                            }
                        } else {
                            cur_url == expected
                        };
                        let ok = if is_not { !matched } else { matched };
                        if ok {
                            step_timeout(
                                deadline,
                                WireStatus::AssertFail,
                                "assertion deadline expired before completion",
                            )?;
                            lease_guard.ensure_active()?;
                            return Ok((
                                mux.current_event_seq(page_id) as u32,
                                json_bytes(&json!({ "pass": true, "actual": cur_url })),
                            ));
                        }
                        let now = Instant::now();
                        if let Some(dl) = deadline
                            && now >= dl
                        {
                            return Err((
                                WireStatus::AssertFail,
                                format!(
                                    "Expected page URL {} '{expected}', received '{cur_url}'",
                                    if is_not { "not to match" } else { "to match" }
                                ),
                            ));
                        }
                        let wait_dur = match deadline {
                            Some(dl) => (dl - now).min(Duration::from_millis(25)),
                            None => Duration::from_millis(25),
                        };
                        tokio::select! {
                            _ = &mut lease_cancelled => return Err((WireStatus::TargetClosed, "context lease closed".into())),
                            _ = tokio::time::timeout(wait_dur, notified) => {}
                        }
                    }
                }

                let pw_fn = args.get("pwFn").and_then(Value::as_str);
                let pw_args = args
                    .get("pwArgs")
                    .and_then(Value::as_array)
                    .map(Vec::as_slice)
                    .unwrap_or(&[]);
                let expr = if pw_fn.is_none() {
                    Some(
                        args.get("expression")
                            .and_then(Value::as_str)
                            .ok_or_else(|| {
                                (WireStatus::InputErr, "missing assert expression".into())
                            })?,
                    )
                } else {
                    None
                };
                let mut last_reason = String::from("assertion timed out");
                let mut poll_step: u32 = 0;
                loop {
                    lease_guard.ensure_active()?;
                    let notified = wake.notified();
                    tokio::pin!(notified);
                    notified.as_mut().enable();
                    let lease_cancelled = lease_guard.0.cancel_notify.notified();
                    tokio::pin!(lease_cancelled);
                    lease_cancelled.as_mut().enable();
                    let eval_timeout =
                        step_timeout(deadline, WireStatus::AssertFail, &last_reason)?;
                    let rem_ms = deadline
                        .map(|dl| dl.saturating_duration_since(Instant::now()).as_millis() as u64)
                        .unwrap_or(200);
                    // Reserve >=40ms headroom before `eval_timeout` so `evalAssertionWait` always
                    // returns rich (>64KiB) DOM failure diagnostics before CDP timeout (`P1-07`)!
                    let in_world_wait_ms = rem_ms.saturating_sub(40).min(120);
                    let eval_fut = async {
                        if let Some(fn_name) = pw_fn {
                            if fn_name == "evalAssertion"
                                && pw_args.len() >= 2
                                && in_world_wait_ms >= 10
                            {
                                let wait_args = [
                                    pw_args[0].clone(),
                                    pw_args[1].clone(),
                                    json!(in_world_wait_ms),
                                ];
                                mux.call_pw_fn(
                                    page_id,
                                    "evalAssertionWait",
                                    &wait_args,
                                    true,
                                    eval_timeout,
                                )
                                .await
                            } else {
                                mux.call_pw_fn(page_id, fn_name, pw_args, true, eval_timeout)
                                    .await
                            }
                        } else {
                            mux.eval_in_world(
                                page_id,
                                true,
                                expr.unwrap_or_default(),
                                true,
                                eval_timeout,
                            )
                            .await
                        }
                    };
                    let eval_res = tokio::select! {
                        _ = &mut lease_cancelled => return Err((WireStatus::TargetClosed, "context lease closed".into())),
                        r = eval_fut => r,
                    };

                    match eval_res {
                        Ok(res) => {
                            if let Some(exc) = res.get("exceptionDetails") {
                                let msg = exc
                                    .pointer("/exception/description")
                                    .and_then(Value::as_str)
                                    .unwrap_or("Selector error")
                                    .to_string();
                                if !msg.contains("Cannot find context")
                                    && !msg.contains("Execution context was destroyed")
                                {
                                    return Err((WireStatus::InputErr, msg));
                                }
                            } else if let Some(val) = res.pointer("/result/value") {
                                let status =
                                    val.get("status").and_then(Value::as_str).unwrap_or("retry");
                                match status {
                                    "pass" => {
                                        step_timeout(
                                            deadline,
                                            WireStatus::AssertFail,
                                            &last_reason,
                                        )?;
                                        lease_guard.ensure_active()?;
                                        return Ok((
                                            mux.current_event_seq(page_id) as u32,
                                            json_bytes(val),
                                        ));
                                    }
                                    // Strict violations fail immediately without retrying (`P1-15`)!
                                    "strict_violation" => {
                                        let msg = val
                                            .get("message")
                                            .and_then(Value::as_str)
                                            .unwrap_or("StrictModeViolationError")
                                            .to_string();
                                        return Err((
                                            WireStatus::AssertFail,
                                            format!("StrictModeViolationError: {msg}"),
                                        ));
                                    }
                                    "error" => {
                                        let msg = val
                                            .get("message")
                                            .and_then(Value::as_str)
                                            .unwrap_or("Assertion evaluation error")
                                            .to_string();
                                        return Err((WireStatus::InputErr, msg));
                                    }
                                    _ => {
                                        if let Some(m) = val.get("message").and_then(Value::as_str)
                                        {
                                            last_reason = m.to_string();
                                        }
                                    }
                                }
                            }
                        }
                        Err(CdpError::ConnectionClosed) => {
                            return Err(map_cdp_err(
                                &mux,
                                Some(page_id),
                                CdpError::ConnectionClosed,
                            ));
                        }
                        Err(_) => {}
                    }

                    let now = Instant::now();
                    if let Some(dl) = deadline
                        && now >= dl
                    {
                        return Err((WireStatus::AssertFail, last_reason));
                    }
                    let backoff_ms = match poll_step {
                        0 => 2,
                        1 => 4,
                        2 => 8,
                        3 => 16,
                        _ => 30,
                    };
                    poll_step = poll_step.saturating_add(1);
                    let wait_dur = match deadline {
                        Some(dl) => (dl - now).min(Duration::from_millis(backoff_ms)),
                        None => Duration::from_millis(backoff_ms),
                    };
                    tokio::select! {
                        _ = &mut lease_cancelled => return Err((WireStatus::TargetClosed, "context lease closed".into())),
                        _ = tokio::time::timeout(wait_dur, notified) => {}
                    }
                }
            }
            RequestOpcode::OpLocatorAction => {
                let (mux, page_id, _, lease_guard) = resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                let wake = mux
                    .wake_notify(page_id)
                    .ok_or_else(|| (WireStatus::TargetClosed, "page closed".into()))?;
                let pw_fn = args.get("pwFn").and_then(Value::as_str);
                let pw_args = args
                    .get("pwArgs")
                    .and_then(Value::as_array)
                    .map(Vec::as_slice)
                    .unwrap_or(&[]);
                let expr = if pw_fn.is_none() {
                    Some(
                        args.get("expression")
                            .and_then(Value::as_str)
                            .ok_or_else(|| {
                                (WireStatus::InputErr, "missing action expression".into())
                            })?,
                    )
                } else {
                    None
                };
                let action_kind = args
                    .get("action")
                    .and_then(Value::as_str)
                    .unwrap_or("click");
                let force = args.get("force").and_then(Value::as_bool).unwrap_or(false);
                let verify_hit_steps = args.get("verifyHitSteps");
                let verify_hit_fn = args.get("verifyHitFn").and_then(Value::as_str);

                let mut last_reason = format!("waiting for locator.{action_kind} target");
                let mut poll_step: u32 = 0;

                let ready_val = 'action_attempt: loop {
                    let candidate = loop {
                        lease_guard.ensure_active()?;
                        let notified = wake.notified();
                        tokio::pin!(notified);
                        notified.as_mut().enable();
                        let lease_cancelled = lease_guard.0.cancel_notify.notified();
                        tokio::pin!(lease_cancelled);
                        lease_cancelled.as_mut().enable();
                        let eval_timeout =
                            step_timeout(deadline, WireStatus::Timeout, &last_reason)?;
                        let eval_res = if let Some(fn_name) = pw_fn {
                            mux.call_pw_fn(page_id, fn_name, pw_args, true, eval_timeout)
                                .await
                        } else {
                            mux.eval_in_world(
                                page_id,
                                true,
                                expr.unwrap_or_default(),
                                true,
                                eval_timeout,
                            )
                            .await
                        };
                        match eval_res {
                            Ok(res) => {
                                if let Some(exc) = res.get("exceptionDetails") {
                                    let msg = exc
                                        .pointer("/exception/description")
                                        .and_then(Value::as_str)
                                        .unwrap_or("Action evaluation error")
                                        .to_string();
                                    if !msg.contains("Cannot find context")
                                        && !msg.contains("Execution context was destroyed")
                                    {
                                        return Err((WireStatus::InputErr, msg));
                                    }
                                } else if let Some(val) = res.pointer("/result/value") {
                                    match val
                                        .get("status")
                                        .and_then(Value::as_str)
                                        .unwrap_or("retry")
                                    {
                                        "ready" | "done" => {
                                            step_timeout(
                                                deadline,
                                                WireStatus::Timeout,
                                                &last_reason,
                                            )?;
                                            lease_guard.ensure_active()?;
                                            break val.clone();
                                        }
                                        "strict_violation" => {
                                            let m = val
                                                .get("message")
                                                .and_then(Value::as_str)
                                                .unwrap_or("StrictModeViolationError")
                                                .to_string();
                                            return Err((
                                                WireStatus::InputErr,
                                                format!("StrictModeViolationError: {m}"),
                                            ));
                                        }
                                        "error" => {
                                            let m = val
                                                .get("message")
                                                .and_then(Value::as_str)
                                                .unwrap_or("action error")
                                                .to_string();
                                            return Err((WireStatus::InputErr, m));
                                        }
                                        _ => {
                                            if let Some(m) =
                                                val.get("message").and_then(Value::as_str)
                                            {
                                                last_reason = m.to_string();
                                            }
                                        }
                                    }
                                }
                            }
                            Err(CdpError::ConnectionClosed) => {
                                return Err(map_cdp_err(
                                    &mux,
                                    Some(page_id),
                                    CdpError::ConnectionClosed,
                                ));
                            }
                            Err(_) => {}
                        }

                        let now = Instant::now();
                        if let Some(dl) = deadline
                            && now >= dl
                        {
                            return Err((WireStatus::Timeout, last_reason));
                        }
                        let backoff_ms = match poll_step {
                            0 => 2,
                            1 => 4,
                            2 => 8,
                            3 => 16,
                            _ => 30,
                        };
                        poll_step = poll_step.saturating_add(1);
                        let wait_dur = match deadline {
                            Some(dl) => (dl - now).min(Duration::from_millis(backoff_ms)),
                            None => Duration::from_millis(backoff_ms),
                        };
                        tokio::select! {
                            _ = &mut lease_cancelled => return Err((WireStatus::TargetClosed, "context lease closed".into())),
                            _ = tokio::time::timeout(wait_dur, notified) => {}
                        }
                    };

                    if candidate.get("status").and_then(Value::as_str) != Some("ready") {
                        break 'action_attempt candidate;
                    }

                    let x = candidate.get("x").and_then(Value::as_f64).unwrap_or(0.0);
                    let y = candidate.get("y").and_then(Value::as_f64).unwrap_or(0.0);
                    let button = args
                        .get("button")
                        .and_then(Value::as_str)
                        .unwrap_or("left")
                        .to_string();

                    step_timeout(deadline, WireStatus::Timeout, &last_reason)?;
                    lease_guard.ensure_active()?;

                    match action_kind {
                        "click" | "check" | "uncheck" | "dblclick" => {
                            if !force && (verify_hit_steps.is_some() || verify_hit_fn.is_some()) {
                                // Two-phase hover + pre-press hit verification (`docs/03` §4.1, `P1-16`, `R2-P1-09`, `R2-P2-08`):
                                // MUST await `Input.dispatchMouseEvent` ACK before `Runtime.callFunctionOn` because
                                // Chromium routes `Input.*` (browser WidgetInputHandler Mojo pipe) separately from
                                // `Runtime.*` (renderer DevToolsAgent Mojo pipe) — verified by Gate 5 hover-evasion!
                                mux.dispatch_input(page_id, InputAction::Hover { x, y }, deadline)
                                    .await
                                    .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                                let hit_budget =
                                    step_timeout(deadline, WireStatus::Timeout, &last_reason)?;
                                lease_guard.ensure_active()?;
                                let hit_eval = if let Some(steps_val) = verify_hit_steps {
                                    let rect_val =
                                        candidate.get("rect").cloned().unwrap_or(Value::Null);
                                    mux.call_pw_fn(
                                        page_id,
                                        "verifyHitAtPoint",
                                        &[steps_val.clone(), json!(x), json!(y), rect_val],
                                        true,
                                        hit_budget,
                                    )
                                    .await
                                } else {
                                    let vfn = verify_hit_fn.unwrap_or_default();
                                    let rect_json = candidate
                                        .get("rect")
                                        .map(|r| {
                                            serde_json::to_string(r)
                                                .unwrap_or_else(|_| "null".into())
                                        })
                                        .unwrap_or_else(|| "null".into());
                                    let check_expr = format!("({vfn})({x}, {y}, {rect_json})");
                                    mux.eval_in_world(page_id, true, &check_expr, true, hit_budget)
                                        .await
                                };
                                let hit_ok = match hit_eval {
                                    Ok(v) => {
                                        if let Some(m) = v
                                            .pointer("/result/value/message")
                                            .and_then(Value::as_str)
                                        {
                                            last_reason = m.to_string();
                                        }
                                        if v.pointer("/result/value/strictViolation")
                                            .and_then(Value::as_bool)
                                            == Some(true)
                                        {
                                            return Err((
                                                WireStatus::InputErr,
                                                format!("StrictModeViolationError: {last_reason}"),
                                            ));
                                        }
                                        v.pointer("/result/value/ok")
                                            .and_then(Value::as_bool)
                                            .unwrap_or(false)
                                    }
                                    Err(CdpError::ConnectionClosed) => {
                                        return Err(map_cdp_err(
                                            &mux,
                                            Some(page_id),
                                            CdpError::ConnectionClosed,
                                        ));
                                    }
                                    Err(_) => false,
                                };
                                if !hit_ok {
                                    let now = Instant::now();
                                    if let Some(dl) = deadline
                                        && now >= dl
                                    {
                                        return Err((WireStatus::Timeout, last_reason));
                                    }
                                    let wait_dur = match deadline {
                                        Some(dl) => (dl - now).min(Duration::from_millis(8)),
                                        None => Duration::from_millis(8),
                                    };
                                    tokio::time::sleep(wait_dur).await;
                                    continue 'action_attempt;
                                }
                                step_timeout(deadline, WireStatus::Timeout, &last_reason)?;
                                lease_guard.ensure_active()?;
                                let press_act = if action_kind == "dblclick" {
                                    InputAction::MouseDblPressRelease { x, y, button }
                                } else {
                                    InputAction::MousePressRelease { x, y, button }
                                };
                                mux.dispatch_input(page_id, press_act, deadline)
                                    .await
                                    .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                            } else {
                                let act = if action_kind == "dblclick" {
                                    InputAction::DblClick { x, y, button }
                                } else {
                                    InputAction::Click { x, y, button }
                                };
                                mux.dispatch_input(page_id, act, deadline)
                                    .await
                                    .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                            }
                        }
                        "tap" => {
                            mux.dispatch_input(page_id, InputAction::Tap { x, y }, deadline)
                                .await
                                .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                        }
                        "hover" => {
                            mux.dispatch_input(page_id, InputAction::Hover { x, y }, deadline)
                                .await
                                .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                        }
                        "fill" | "clear" => {
                            let text = if action_kind == "clear" {
                                String::new()
                            } else {
                                args.get("text")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string()
                            };
                            mux.dispatch_input(page_id, InputAction::FillText { text }, deadline)
                                .await
                                .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                        }
                        "press" => {
                            let key = args
                                .get("key")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            mux.dispatch_input(page_id, InputAction::Press { key }, deadline)
                                .await
                                .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                        }
                        "type" => {
                            let text = args
                                .get("text")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            mux.dispatch_input(page_id, InputAction::TypeText { text }, deadline)
                                .await
                                .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                        }
                        _ => {}
                    }

                    // Post-condition verification for `check` / `uncheck` (`docs/03` §4.1)!
                    if let Some(steps_val) = args.get("postVerifySteps") {
                        let post_budget =
                            step_timeout(deadline, WireStatus::Timeout, &last_reason)?;
                        let vres = mux
                            .call_pw_fn(
                                page_id,
                                "isCheckedBySteps",
                                &[steps_val.clone(), json!(action_kind == "check")],
                                true,
                                post_budget,
                            )
                            .await
                            .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                        if vres.pointer("/result/value").and_then(Value::as_bool) != Some(true) {
                            return Err((
                                WireStatus::InputErr,
                                format!("locator.{action_kind} did not change checked state"),
                            ));
                        }
                    } else if let Some(verify_expr) =
                        args.get("postVerifyExpr").and_then(Value::as_str)
                    {
                        let post_budget =
                            step_timeout(deadline, WireStatus::Timeout, &last_reason)?;
                        let vres = mux
                            .eval_in_world(page_id, true, verify_expr, true, post_budget)
                            .await
                            .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                        if vres.pointer("/result/value").and_then(Value::as_bool) != Some(true) {
                            return Err((
                                WireStatus::InputErr,
                                format!("locator.{action_kind} did not change checked state"),
                            ));
                        }
                    } else if args
                        .get("flushConsole")
                        .and_then(Value::as_bool)
                        .unwrap_or(false)
                    {
                        // Linearize Renderer `DevToolsAgent` pipe (`console` / `pageerror`) behind
                        // Browser `WidgetInputHandler` input dispatch when a listener is observing them.
                        let fence_budget = deadline
                            .map(|dl| dl.saturating_duration_since(Instant::now()))
                            .unwrap_or(Duration::from_millis(250))
                            .min(Duration::from_millis(250));
                        if !fence_budget.is_zero() {
                            let _ = mux
                                .eval_in_world(page_id, true, "true", true, fence_budget)
                                .await;
                        }
                    }

                    break 'action_attempt candidate;
                };

                Ok((
                    mux.current_event_seq(page_id) as u32,
                    json_bytes(&ready_val),
                ))
            }
            RequestOpcode::OpSubscribe => {
                let (mux, page_id, _, _lease_guard) =
                    resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                let sub_id = args.get("subId").and_then(Value::as_u64).unwrap_or(1) as u32;
                let since_seq = args.get("sinceSeq").and_then(Value::as_u64).unwrap_or(0);

                let stop_flag = Arc::new(AtomicBool::new(false));
                let prev_notify = {
                    let mut slots = port.slots.lock();
                    let Some(sl) = slots.get_mut(&hdr.slot_id) else {
                        return Err((
                            WireStatus::TargetClosed,
                            format!("slot {} is closed", hdr.slot_id),
                        ));
                    };
                    if sl.slot_gen != hdr.slot_gen {
                        return Err((
                            WireStatus::TargetClosed,
                            format!("stale slot_gen {} (expected {})", hdr.slot_gen, sl.slot_gen),
                        ));
                    }
                    sl.sub_stop.store(true, Ordering::Release);
                    sl.sub_id = Some(sub_id);
                    sl.sub_stop = Arc::clone(&stop_flag);
                    sl.mux.page_notify(sl.page_id)
                };
                if let Some(n) = prev_notify {
                    n.notify_waiters();
                }

                // Replay any events with `seq > since_seq` immediately before spawning live stream (`docs/04` §2.3)!
                let mut cursor = since_seq;
                for ev in mux.events_since(page_id, cursor) {
                    cursor = ev.seq;
                    port.push_subscription_event(
                        sub_id,
                        hdr.slot_id,
                        hdr.slot_gen,
                        ev.seq as u32,
                        json_bytes(&ev),
                    );
                }

                let mux_sub = Arc::clone(&mux);
                let port_sub = Arc::clone(port);
                let slot_id = hdr.slot_id;
                let slot_gen = hdr.slot_gen;
                if let Some(notify) = mux.page_notify(page_id) {
                    tokio::spawn(async move {
                        loop {
                            let notified = notify.notified();
                            tokio::pin!(notified);
                            notified.as_mut().enable();
                            if stop_flag.load(Ordering::Acquire) || port_sub.inbox.lock().closing {
                                break;
                            }
                            let batch = mux_sub.events_since(page_id, cursor);
                            for ev in batch {
                                cursor = ev.seq;
                                port_sub.push_subscription_event(
                                    sub_id,
                                    slot_id,
                                    slot_gen,
                                    ev.seq as u32,
                                    json_bytes(&ev),
                                );
                            }
                            notified.await;
                        }
                    });
                }

                Ok((
                    cursor as u32,
                    json_bytes(&json!({ "subscribed": true, "watermarkSeq": cursor })),
                ))
            }
            RequestOpcode::OpUnsubscribe => {
                let notify = {
                    let mut slots = port.slots.lock();
                    match slots.get_mut(&hdr.slot_id) {
                        Some(sl) if sl.slot_gen == hdr.slot_gen => {
                            sl.sub_stop.store(true, Ordering::Release);
                            sl.sub_id = None;
                            sl.mux.page_notify(sl.page_id)
                        }
                        Some(sl) => {
                            return Err((
                                WireStatus::TargetClosed,
                                format!(
                                    "stale slot_gen {} (expected {})",
                                    hdr.slot_gen, sl.slot_gen
                                ),
                            ));
                        }
                        None => None,
                    }
                };
                if let Some(n) = notify {
                    n.notify_waiters();
                }
                Ok((0, Bytes::from_static(b"{\"unsubscribed\":true}")))
            }
            RequestOpcode::OpRouteRegister => {
                let (mux, page_id, _, _lease_guard) =
                    resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                mux.set_page_route_enabled(page_id, true)
                    .await
                    .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                Ok((
                    mux.current_event_seq(page_id) as u32,
                    Bytes::from_static(b"{\"ok\":true}"),
                ))
            }
            RequestOpcode::OpRouteUnregister => {
                let (mux, page_id, _, _lease_guard) =
                    resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                mux.set_page_route_enabled(page_id, false)
                    .await
                    .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                Ok((
                    mux.current_event_seq(page_id) as u32,
                    Bytes::from_static(b"{\"ok\":true}"),
                ))
            }
            RequestOpcode::OpRouteDecision => {
                if hdr.subcode == 2 {
                    return Err((
                        WireStatus::InputErr,
                        "response body reads must use OpWaitLoad subcode 2".into(),
                    ));
                }
                let (mux, page_id, _, _lease_guard) =
                    resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                let pause_id = args
                    .get("pauseId")
                    .and_then(Value::as_u64)
                    .ok_or_else(|| (WireStatus::InputErr, "missing pauseId".into()))?;
                let decision: RouteDecision =
                    serde_json::from_value(args.get("decision").cloned().unwrap_or(Value::Null))
                        .map_err(|e| {
                            (WireStatus::InputErr, format!("invalid RouteDecision: {e}"))
                        })?;
                let budget_box: Option<Box<dyn Send + 'static>> = large_budget
                    .take()
                    .map(|g| Box::new(g) as Box<dyn Send + 'static>);
                mux.resolve_route_with_guard(page_id, pause_id, decision, budget_box)
                    .await
                    .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                Ok((
                    mux.current_event_seq(page_id) as u32,
                    Bytes::from_static(b"{\"ok\":true}"),
                ))
            }
            RequestOpcode::OpCtxPermissions => {
                let (mux, page_id, _, _lease_guard) =
                    resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                match hdr.subcode {
                    1 => {
                        let permissions: Vec<String> = args
                            .get("permissions")
                            .and_then(Value::as_array)
                            .map(|arr| {
                                arr.iter()
                                    .filter_map(|v| v.as_str().map(ToOwned::to_owned))
                                    .collect()
                            })
                            .unwrap_or_default();
                        let origin = args.get("origin").and_then(Value::as_str);
                        mux.grant_permissions(page_id, &permissions, origin, Some(cdp_timeout))
                            .await
                            .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                        Ok((
                            mux.current_event_seq(page_id) as u32,
                            json_bytes(&json!({})),
                        ))
                    }
                    2 => {
                        mux.clear_permissions(page_id, Some(cdp_timeout))
                            .await
                            .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                        Ok((
                            mux.current_event_seq(page_id) as u32,
                            json_bytes(&json!({})),
                        ))
                    }
                    other => Err((
                        WireStatus::InputErr,
                        format!("unknown OpCtxPermissions subcode {other}"),
                    )),
                }
            }
            RequestOpcode::OpScreenshot => {
                let (mux, page_id, _, _lease_guard) =
                    resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                let res = mux
                    .capture_screenshot(page_id, &args, Some(cdp_timeout))
                    .await
                    .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                Ok((mux.current_event_seq(page_id) as u32, json_bytes(&res)))
            }
            RequestOpcode::OpCdpPassthrough => {
                let (mux, page_id, _, _lease_guard) =
                    resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                if hdr.subcode == 1 {
                    let enabled = args.get("enabled").and_then(Value::as_bool).unwrap_or(true);
                    mux.set_cdp_event_passthrough(page_id, enabled);
                    return Ok((
                        mux.current_event_seq(page_id) as u32,
                        json_bytes(&json!({ "ok": true })),
                    ));
                }
                let sid = mux
                    .main_session_id(page_id)
                    .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                let method = args
                    .get("method")
                    .and_then(Value::as_str)
                    .ok_or_else(|| (WireStatus::InputErr, "missing CDP method".into()))?;
                let params = args.get("params").cloned().unwrap_or_else(|| json!({}));
                let use_root = args.get("root").and_then(Value::as_bool).unwrap_or(false);
                if method == "Browser.setDownloadBehavior"
                    || method == "Page.setInterceptFileChooserDialog"
                {
                    mux.mark_page_non_recyclable(page_id);
                }
                let res = mux
                    .transport()
                    .send_command(
                        (!use_root).then_some(sid.as_str()),
                        method,
                        params,
                        Some(cdp_timeout),
                    )
                    .await
                    .map_err(|e| map_cdp_err(&mux, Some(page_id), e))?;
                if method == "Runtime.getProperties"
                    && let Some(arr) = res.get("result").and_then(Value::as_array)
                {
                    for prop in arr {
                        if let Some(oid) = prop.pointer("/value/objectId").and_then(Value::as_str) {
                            mux.register_main_handle(page_id, oid.to_string());
                        }
                    }
                }
                Ok((mux.current_event_seq(page_id) as u32, json_bytes(&res)))
            }
            other => Err((
                WireStatus::InputErr,
                format!("UnsupportedApiError: {other:?} is handled in host or not enabled"),
            )),
        }
    }
}

fn settle_supervised_task(
    res: Result<(tokio::task::Id, ()), tokio::task::JoinError>,
    owners: &mut HashMap<tokio::task::Id, TaskOwner>,
) {
    match res {
        Ok((task_id, ())) => {
            if let Some(owner) = owners.remove(&task_id) {
                let elapsed_us = owner
                    .submitted_at
                    .elapsed()
                    .as_micros()
                    .min(u32::MAX as u128) as u32;
                // `settle_command` is a no-op if the task or `OpCancel` already settled `settle_token` (`P1-02`).
                owner.port.settle_command(
                    owner.req_id,
                    owner.settle_token,
                    WireStatus::InternalPanic,
                    owner.slot_id,
                    owner.slot_gen,
                    0,
                    elapsed_us,
                    Bytes::from_static(b"{\"error\":\"task exited without settling request\"}"),
                );
            }
        }
        Err(join_err) => {
            let task_id = join_err.id();
            if let Some(owner) = owners.remove(&task_id) {
                let (status, msg): (WireStatus, &[u8]) = if join_err.is_panic() {
                    (
                        WireStatus::InternalPanic,
                        b"{\"error\":\"internal Rust task panic\"}",
                    )
                } else {
                    (WireStatus::Cancelled, b"{\"error\":\"task cancelled\"}")
                };
                let elapsed_us = owner
                    .submitted_at
                    .elapsed()
                    .as_micros()
                    .min(u32::MAX as u128) as u32;
                owner.port.settle_command(
                    owner.req_id,
                    owner.settle_token,
                    status,
                    owner.slot_id,
                    owner.slot_gen,
                    0,
                    elapsed_us,
                    Bytes::from_static(msg),
                );
            }
        }
    }
}

fn build_fixed_time_script(fixed_ms: f64) -> String {
    format!(
        r#"(() => {{
  const FIXED_MS = {fixed_ms};
  const RealDate = globalThis.__pwRealDate || globalThis.Date;
  globalThis.__pwRealDate = RealDate;
  function FakeDate(...args) {{
    if (!new.target) {{
      return new RealDate(FIXED_MS).toString();
    }}
    if (args.length === 0) {{
      return new RealDate(FIXED_MS);
    }}
    return new RealDate(...args);
  }}
  FakeDate.prototype = RealDate.prototype;
  Object.setPrototypeOf(FakeDate, RealDate);
  FakeDate.now = () => FIXED_MS;
  FakeDate.parse = RealDate.parse.bind(RealDate);
  FakeDate.UTC = RealDate.UTC.bind(RealDate);
  globalThis.Date = FakeDate;
}})();"#,
    )
}

fn map_cdp_err(mux: &CdpBrowserMux, page_id: Option<u64>, err: CdpError) -> (WireStatus, String) {
    if page_id.is_some_and(|pid| mux.is_page_crashed(pid)) {
        return (
            WireStatus::TargetClosed,
            format!("TargetCrashedError: {err}"),
        );
    }
    match err {
        CdpError::ConnectionClosed => (WireStatus::TargetClosed, err.to_string()),
        CdpError::CommandTimeout { .. } => (WireStatus::Timeout, err.to_string()),
        _ => (WireStatus::InputErr, err.to_string()),
    }
}

fn json_bytes<T: Serialize>(v: &T) -> Bytes {
    Bytes::from(serde_json::to_vec(v).unwrap_or_else(|_| b"null".to_vec()))
}

// ============================================================================
// C-ABI FFI Entrypoints (`catch_unwind`-sealed, checked-slice preconditions)
// ============================================================================

/// Validates pointer non-nullness, alignment (1 for `u8`), `min_len <= len <= max_len`,
/// `len <= isize::MAX as usize`, and non-wrapping `[ptr, ptr + len)` address range (`P1-09`).
///
/// # Safety
/// When this helper returns `Some`, `ptr` must point to an allocated readable region of `len` bytes
/// that is not mutated for the lifetime `'a`.
unsafe fn checked_slice<'a>(
    ptr: *const u8,
    len: usize,
    min_len: usize,
    max_len: usize,
) -> Option<&'a [u8]> {
    if ptr.is_null()
        || len < min_len
        || len > max_len
        || len > isize::MAX as usize
        || (ptr as usize).checked_add(len).is_none()
    {
        return None;
    }
    if len == 0 {
        return Some(&[]);
    }
    // SAFETY: Caller guarantees `[ptr, ptr + len)` is a readable allocation; range & length invariants verified above.
    Some(unsafe { slice::from_raw_parts(ptr, len) })
}

/// Validates mutable slice preconditions (`P1-09`).
///
/// # Safety
/// When this helper returns `Some`, `ptr` must point to an exclusively borrowed writable allocation
/// of `len` bytes for the lifetime `'a`.
unsafe fn checked_slice_mut<'a>(
    ptr: *mut u8,
    len: usize,
    min_len: usize,
    max_len: usize,
) -> Option<&'a mut [u8]> {
    if ptr.is_null()
        || len < min_len
        || len > max_len
        || len > isize::MAX as usize
        || (ptr as usize).checked_add(len).is_none()
    {
        return None;
    }
    if len == 0 {
        return Some(&mut []);
    }
    // SAFETY: Caller guarantees `[ptr, ptr + len)` is an exclusively owned writable allocation; range invariants verified above.
    Some(unsafe { slice::from_raw_parts_mut(ptr, len) })
}

/// Initializes a new Playweft `Engine` instance.
///
/// # Safety
/// If `cfg_ptr` is non-null and `cfg_len > 0`, `cfg_ptr` must point to `cfg_len` readable bytes
/// that are not concurrently mutated during this synchronous call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pw_engine_init(cfg_ptr: *const u8, cfg_len: usize) -> i64 {
    catch_unwind(AssertUnwindSafe(|| {
        let cfg = if cfg_len == 0 {
            EngineConfig::default()
        } else {
            let Some(raw) = (unsafe { checked_slice(cfg_ptr, cfg_len, 1, MAX_FFI_SLICE_BYTES) })
            else {
                return ERR_INVALID_ARG as i64;
            };
            match serde_json::from_slice::<EngineConfig>(raw) {
                Ok(c) => c,
                Err(_) => return ERR_INVALID_ARG as i64,
            }
        };
        match Engine::init(cfg) {
            Ok(eng) => eng.id as i64,
            Err(code) => code as i64,
        }
    }))
    .unwrap_or(ERR_INTERNAL_PANIC as i64)
}

#[unsafe(no_mangle)]
pub extern "C" fn pw_engine_shutdown(engine_id: u64) -> isize {
    catch_unwind(AssertUnwindSafe(|| {
        if let Some(eng) = engine_registry().lock().remove(&engine_id) {
            eng.shutdown();
        }
        0
    }))
    .unwrap_or(ERR_INTERNAL_PANIC)
}

#[unsafe(no_mangle)]
pub extern "C" fn pw_engine_target_concurrency(
    engine_id: u64,
    active_total: u32,
    completed_delta: u32,
    bun_lag_us: u32,
) -> i32 {
    catch_unwind(AssertUnwindSafe(|| {
        let Some(eng) = engine_registry().lock().get(&engine_id).cloned() else {
            return -1;
        };
        eng.recommend_target_concurrency(
            active_total as usize,
            completed_delta as usize,
            bun_lag_us,
        )
    }))
    .unwrap_or(-1)
}

#[unsafe(no_mangle)]
pub extern "C" fn pw_engine_peak_active_leases(engine_id: u64) -> u32 {
    catch_unwind(AssertUnwindSafe(|| {
        let Some(eng) = engine_registry().lock().get(&engine_id).cloned() else {
            return 0;
        };
        eng.peak_active_leases() as u32
    }))
    .unwrap_or(0)
}

#[unsafe(no_mangle)]
pub extern "C" fn pw_port_open(engine_id: u64) -> u64 {
    catch_unwind(AssertUnwindSafe(|| {
        let Some(eng) = engine_registry().lock().get(&engine_id).cloned() else {
            return 0;
        };
        eng.open_port().unwrap_or(0)
    }))
    .unwrap_or(0)
}

#[unsafe(no_mangle)]
pub extern "C" fn pw_port_close(engine_id: u64, port_handle: u64) -> isize {
    catch_unwind(AssertUnwindSafe(|| {
        let Some(eng) = engine_registry().lock().get(&engine_id).cloned() else {
            return 0;
        };
        eng.close_port(port_handle)
    }))
    .unwrap_or(ERR_INTERNAL_PANIC)
}

#[unsafe(no_mangle)]
pub extern "C" fn pw_port_notify_fd(engine_id: u64, port_handle: u64) -> i32 {
    catch_unwind(AssertUnwindSafe(|| {
        let Some(eng) = engine_registry().lock().get(&engine_id).cloned() else {
            return -1;
        };
        let Some(port) = eng.ports.lock().get(&port_handle).cloned() else {
            return -1;
        };
        let Some(ref read_fd) = port.notify_read_fd else {
            return -1;
        };
        read_fd.as_raw_fd()
    }))
    .unwrap_or(-1)
}

#[unsafe(no_mangle)]
pub extern "C" fn pw_port_dup_notify_fd(engine_id: u64, port_handle: u64) -> i32 {
    catch_unwind(AssertUnwindSafe(|| {
        let Some(eng) = engine_registry().lock().get(&engine_id).cloned() else {
            return -1;
        };
        let Some(port) = eng.ports.lock().get(&port_handle).cloned() else {
            return -1;
        };
        let Some(ref read_fd) = port.notify_read_fd else {
            return -1;
        };
        // Atomic `F_DUPFD_CLOEXEC` avoids any descriptor-inheritance race (`P1-08`).
        let dup_fd = unsafe { libc::fcntl(read_fd.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 0) };
        if dup_fd >= 0 {
            unsafe {
                let fl_flags = libc::fcntl(dup_fd, libc::F_GETFL);
                if fl_flags < 0
                    || libc::fcntl(dup_fd, libc::F_SETFL, fl_flags | libc::O_NONBLOCK) < 0
                {
                    let _ = libc::close(dup_fd);
                    return -1;
                }
            }
        }
        dup_fd
    }))
    .unwrap_or(-1)
}

/// Closes an OS file descriptor duplicated via `pw_port_dup_notify_fd` when JS `Socket` adoption fails (`P1-08`).
#[unsafe(no_mangle)]
pub extern "C" fn pw_close_fd(fd: i32) -> i32 {
    catch_unwind(AssertUnwindSafe(|| {
        if fd <= 2 {
            return -1;
        }
        // SAFETY: Caller passes an unowned duplicate FD > 2 obtained from `pw_port_dup_notify_fd`.
        unsafe { libc::close(fd) }
    }))
    .unwrap_or(-1)
}

/// Submits a 24B-framed request into `port_handle`.
///
/// # Safety
/// `frame_ptr` must be non-null and point to `frame_len` readable bytes not mutated concurrently.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pw_submit(
    engine_id: u64,
    port_handle: u64,
    frame_ptr: *const u8,
    frame_len: usize,
) -> isize {
    catch_unwind(AssertUnwindSafe(|| {
        let Some(slice) =
            (unsafe { checked_slice(frame_ptr, frame_len, HEADER_LEN, MAX_FFI_SLICE_BYTES) })
        else {
            return ERR_INVALID_ARG;
        };
        let Some(eng) = engine_registry().lock().get(&engine_id).cloned() else {
            return ERR_PORT_CLOSED;
        };
        eng.submit_frame(port_handle, slice)
    }))
    .unwrap_or(ERR_INTERNAL_PANIC)
}

/// Drains packed 24B completion/event frames from `port_handle` into `dst_ptr`.
///
/// # Safety
/// `dst_ptr` must be non-null and point to `dst_cap` writable bytes exclusively owned during call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pw_drain(
    engine_id: u64,
    port_handle: u64,
    dst_ptr: *mut u8,
    dst_cap: usize,
) -> isize {
    catch_unwind(AssertUnwindSafe(|| {
        let Some(dst) =
            (unsafe { checked_slice_mut(dst_ptr, dst_cap, HEADER_LEN, MAX_FFI_SLICE_BYTES) })
        else {
            return ERR_INVALID_ARG;
        };
        let Some(eng) = engine_registry().lock().get(&engine_id).cloned() else {
            return isize::MIN;
        };
        eng.drain_port(port_handle, dst)
    }))
    .unwrap_or(ERR_INTERNAL_PANIC)
}

/// Copies and releases a `> 64 KiB` `LargeBlobRef` payload in a single transfer.
///
/// # Safety
/// `dst_ptr` must be non-null and point to `dst_cap` writable bytes exclusively owned during call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pw_take_blob(
    engine_id: u64,
    port_handle: u64,
    blob_id: u64,
    blob_gen: u32,
    dst_ptr: *mut u8,
    dst_cap: usize,
) -> isize {
    catch_unwind(AssertUnwindSafe(|| {
        let Some(dst) = (unsafe { checked_slice_mut(dst_ptr, dst_cap, 0, MAX_FFI_SLICE_BYTES) })
        else {
            return ERR_INVALID_ARG;
        };
        let Some(eng) = engine_registry().lock().get(&engine_id).cloned() else {
            return ERR_PORT_CLOSED;
        };
        eng.take_blob(port_handle, blob_id, blob_gen, dst)
    }))
    .unwrap_or(ERR_INTERNAL_PANIC)
}

/// Encodes and post-serialization sheds a diagnostic JSON frame into `<= 2,048 B` UTF-8 JSONL.
///
/// # Safety
/// `src_ptr` must point to `src_len` readable bytes and `dst_ptr` to `dst_cap` (`>= 2048`) writable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pw_encode_diagnostic_jsonl(
    src_ptr: *const u8,
    src_len: usize,
    dst_ptr: *mut u8,
    dst_cap: usize,
) -> isize {
    catch_unwind(AssertUnwindSafe(|| {
        let Some(src) = (unsafe { checked_slice(src_ptr, src_len, 1, MAX_FFI_SLICE_BYTES) }) else {
            return ERR_INVALID_ARG;
        };
        let Some(dst) = (unsafe { checked_slice_mut(dst_ptr, dst_cap, 2048, MAX_FFI_SLICE_BYTES) })
        else {
            return ERR_INVALID_ARG;
        };
        let Ok(frame) = serde_json::from_slice::<DiagnosticFrame>(src) else {
            return ERR_PROTOCOL;
        };
        let encoded = encode_failure_jsonl(frame);
        let bytes = encoded.as_bytes();
        dst[..bytes.len()].copy_from_slice(bytes);
        bytes.len() as isize
    }))
    .unwrap_or(ERR_INTERNAL_PANIC)
}

/// Encodes and post-serialization sheds a diagnostic JSON frame into `<= 2,048 B` UTF-8 YAML 1.2 (`P2-07`).
///
/// # Safety
/// `src_ptr` must point to `src_len` readable bytes and `dst_ptr` to `dst_cap` (`>= 2048`) writable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pw_encode_diagnostic_yaml(
    src_ptr: *const u8,
    src_len: usize,
    dst_ptr: *mut u8,
    dst_cap: usize,
) -> isize {
    catch_unwind(AssertUnwindSafe(|| {
        let Some(src) = (unsafe { checked_slice(src_ptr, src_len, 1, MAX_FFI_SLICE_BYTES) }) else {
            return ERR_INVALID_ARG;
        };
        let Some(dst) = (unsafe { checked_slice_mut(dst_ptr, dst_cap, 2048, MAX_FFI_SLICE_BYTES) })
        else {
            return ERR_INVALID_ARG;
        };
        let Ok(frame) = serde_json::from_slice::<DiagnosticFrame>(src) else {
            return ERR_PROTOCOL;
        };
        let encoded = encode_failure_yaml(frame);
        let bytes = encoded.as_bytes();
        dst[..bytes.len()].copy_from_slice(bytes);
        bytes.len() as isize
    }))
    .unwrap_or(ERR_INTERNAL_PANIC)
}

/// Redacts sensitive credentials/headers from a UTF-8 string before console or artifact emission (`P2-07`).
///
/// # Safety
/// `src_ptr` must point to `src_len` readable bytes and `dst_ptr` to `dst_cap` exclusively writable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pw_redact_sensitive(
    src_ptr: *const u8,
    src_len: usize,
    dst_ptr: *mut u8,
    dst_cap: usize,
) -> isize {
    catch_unwind(AssertUnwindSafe(|| {
        let Some(src) = (unsafe { checked_slice(src_ptr, src_len, 0, MAX_FFI_SLICE_BYTES) }) else {
            return ERR_INVALID_ARG;
        };
        let Some(dst) = (unsafe { checked_slice_mut(dst_ptr, dst_cap, 0, MAX_FFI_SLICE_BYTES) })
        else {
            return ERR_INVALID_ARG;
        };
        let input = std::str::from_utf8(src).unwrap_or("");
        let redacted = redact_sensitive(input);
        let bytes = redacted.as_bytes();
        if dst.len() < bytes.len() {
            return ERR_SHORT_BUF;
        }
        dst[..bytes.len()].copy_from_slice(bytes);
        bytes.len() as isize
    }))
    .unwrap_or(ERR_INTERNAL_PANIC)
}

// Keep ProtocolError imported cleanly for doc/lint parity.
const _: Option<ProtocolError> = None;

#[cfg(test)]
mod tests {
    use super::*;
    use playweft_protocol::TimeoutSpec;
    use std::thread;

    fn build_req_frame(
        op: RequestOpcode,
        subcode: u16,
        req_id: u32,
        timeout: TimeoutSpec,
        payload: &[u8],
    ) -> Vec<u8> {
        let hdr = RequestHeader {
            hdr_flags: 0,
            opcode: OpcodeKind::Business(op),
            subcode,
            req_id,
            slot_id: 0,
            slot_gen: 0,
            timeout,
            wire_len: payload.len() as u32,
        };
        let mut raw = vec![0u8; HEADER_LEN + payload.len()];
        let mut h = [0u8; HEADER_LEN];
        hdr.encode_into(&mut h);
        raw[..HEADER_LEN].copy_from_slice(&h);
        raw[HEADER_LEN..].copy_from_slice(payload);
        raw
    }

    fn wait_and_drain(engine_id: u64, port: u64, buf: &mut [u8]) -> isize {
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            let n = unsafe { pw_drain(engine_id, port, buf.as_mut_ptr(), buf.len()) };
            if n != 0 {
                return n;
            }
            assert!(Instant::now() < deadline, "timed out waiting for pw_drain");
            thread::sleep(Duration::from_millis(2));
        }
    }

    #[test]
    fn capacity_one_submission_queue_resolves_reentrant_wait_via_write_credit_without_deadlock() {
        let cfg = serde_json::to_vec(&json!({
            "queue_cap_frames": 1,
            "inflight_cap": 16,
            "lazy_browser": true,
        }))
        .unwrap();
        let eng_id = unsafe { pw_engine_init(cfg.as_ptr(), cfg.len()) } as u64;
        let port = pw_port_open(eng_id);
        assert_ne!(port, 0);

        let frame_a = build_req_frame(
            RequestOpcode::OpCdpPassthrough,
            0xFF01,
            1,
            TimeoutSpec::Disabled,
            b"{}",
        );
        let frame_b = build_req_frame(
            RequestOpcode::OpCdpPassthrough,
            0xFF02,
            2,
            TimeoutSpec::Millis(2000),
            b"{}",
        );

        assert_eq!(
            unsafe { pw_submit(eng_id, port, frame_a.as_ptr(), frame_a.len()) },
            0
        );

        let rc_b = unsafe { pw_submit(eng_id, port, frame_b.as_ptr(), frame_b.len()) };
        let mut drain_buf = vec![0u8; 4096];
        if rc_b == ERR_BACKPRESSURE {
            let n = wait_and_drain(eng_id, port, &mut drain_buf);
            assert!(n >= HEADER_LEN as isize);
            let credit_hdr = CompletionHeader::decode(&drain_buf[..HEADER_LEN]).unwrap();
            assert_eq!(credit_hdr.frame_kind, FrameKind::WriteCredit);
            assert_eq!(
                unsafe { pw_submit(eng_id, port, frame_b.as_ptr(), frame_b.len()) },
                0
            );
        } else {
            assert_eq!(rc_b, 0);
        }

        let mut seen = HashSet::new();
        while seen.len() < 2 {
            let n = wait_and_drain(eng_id, port, &mut drain_buf) as usize;
            let mut off = 0;
            while off < n {
                let ch = CompletionHeader::decode(&drain_buf[off..]).unwrap();
                if ch.frame_kind == FrameKind::CommandResult {
                    assert_eq!(ch.status, WireStatus::Ok);
                    seen.insert(ch.req_id);
                }
                off += HEADER_LEN + ch.wire_len as usize;
            }
        }
        assert!(seen.contains(&1) && seen.contains(&2));
        pw_engine_shutdown(eng_id);
    }

    #[test]
    fn multi_worker_ports_isolate_completions_and_survive_concurrent_port_kill() {
        let eng_id = unsafe { pw_engine_init(std::ptr::null(), 0) } as u64;
        let port_a = pw_port_open(eng_id);
        let port_b = pw_port_open(eng_id);
        assert_ne!(port_a, port_b);

        let f_a = build_req_frame(
            RequestOpcode::OpCdpPassthrough,
            0xFF00,
            10,
            TimeoutSpec::Millis(2000),
            b"{\"worker\":\"A\"}",
        );
        let f_b = build_req_frame(
            RequestOpcode::OpCdpPassthrough,
            0xFF00,
            10,
            TimeoutSpec::Millis(2000),
            b"{\"worker\":\"B\"}",
        );

        assert_eq!(
            unsafe { pw_submit(eng_id, port_a, f_a.as_ptr(), f_a.len()) },
            0
        );
        assert_eq!(
            unsafe { pw_submit(eng_id, port_b, f_b.as_ptr(), f_b.len()) },
            0
        );

        assert_eq!(pw_port_close(eng_id, port_a), 0);
        assert_eq!(pw_port_close(eng_id, port_a), 0);

        let mut buf = vec![0u8; 1024];
        assert_eq!(
            unsafe { pw_drain(eng_id, port_a, buf.as_mut_ptr(), buf.len()) },
            isize::MIN
        );

        let n = wait_and_drain(eng_id, port_b, &mut buf) as usize;
        let ch = CompletionHeader::decode(&buf[..HEADER_LEN]).unwrap();
        assert_eq!(ch.status, WireStatus::Ok);
        assert_eq!(ch.req_id, 10);
        assert_eq!(&buf[HEADER_LEN..n], b"{\"worker\":\"B\"}");

        pw_engine_shutdown(eng_id);
    }

    #[test]
    fn large_blob_65537_and_supervised_task_panic_settle_deterministically() {
        let eng_id = unsafe { pw_engine_init(std::ptr::null(), 0) } as u64;
        let port = pw_port_open(eng_id);

        let f_blob = build_req_frame(
            RequestOpcode::OpCdpPassthrough,
            0xFF03,
            77,
            TimeoutSpec::Millis(2000),
            b"{\"size\":65537}",
        );
        assert_eq!(
            unsafe { pw_submit(eng_id, port, f_blob.as_ptr(), f_blob.len()) },
            0
        );

        let mut small_buf = vec![0u8; 32];
        let deadline = Instant::now() + Duration::from_secs(2);
        let need = loop {
            let r = unsafe { pw_drain(eng_id, port, small_buf.as_mut_ptr(), small_buf.len()) };
            if r != 0 {
                break r;
            }
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(2));
        };
        assert_eq!(need, -40);

        let mut buf = vec![0u8; 128];
        let n = wait_and_drain(eng_id, port, &mut buf) as usize;
        assert_eq!(n, 40);
        let ch = CompletionHeader::decode(&buf[..HEADER_LEN]).unwrap();
        assert_eq!(ch.frame_kind, FrameKind::CommandResult);
        assert_eq!(ch.storage_mode, StorageMode::LargeBlobRef);
        assert_eq!(ch.wire_len, 16);
        let bref = LargeBlobRef::decode(&buf[HEADER_LEN..40]).unwrap();
        assert_eq!(bref.logical_len, 65_537);

        let mut blob_dst = vec![0u8; 65_537];
        assert_eq!(
            unsafe {
                pw_take_blob(
                    eng_id,
                    port,
                    bref.blob_id,
                    bref.blob_gen,
                    blob_dst.as_mut_ptr(),
                    blob_dst.len(),
                )
            },
            65_537
        );
        assert!(blob_dst.iter().all(|&b| b == b'X'));
        assert_eq!(
            unsafe {
                pw_take_blob(
                    eng_id,
                    port,
                    bref.blob_id,
                    bref.blob_gen,
                    blob_dst.as_mut_ptr(),
                    blob_dst.len(),
                )
            },
            ERR_BLOB_GONE
        );

        let f_panic = build_req_frame(
            RequestOpcode::OpCdpPassthrough,
            0xFF04,
            88,
            TimeoutSpec::Millis(2000),
            b"{}",
        );
        assert_eq!(
            unsafe { pw_submit(eng_id, port, f_panic.as_ptr(), f_panic.len()) },
            0
        );
        let np = wait_and_drain(eng_id, port, &mut buf) as usize;
        assert!(np >= HEADER_LEN);
        let ch_panic = CompletionHeader::decode(&buf[..HEADER_LEN]).unwrap();
        assert_eq!(ch_panic.req_id, 88);
        assert_eq!(ch_panic.status, WireStatus::InternalPanic);

        pw_engine_shutdown(eng_id);
    }

    #[test]
    fn cancel_race_emits_at_most_one_command_result_and_checked_slice_rejects_overflow() {
        let eng_id = unsafe { pw_engine_init(std::ptr::null(), 0) } as u64;
        let port = pw_port_open(eng_id);

        // Reject invalid/overflowing pointers & lengths at the C-ABI boundary (`P1-09`).
        assert_eq!(
            unsafe { pw_submit(eng_id, port, std::ptr::null(), HEADER_LEN) },
            ERR_INVALID_ARG
        );
        let dummy = [0u8; 32];
        assert_eq!(
            unsafe { pw_submit(eng_id, port, dummy.as_ptr(), usize::MAX) },
            ERR_INVALID_ARG
        );
        assert_eq!(
            unsafe { pw_submit(eng_id, port, usize::MAX as *const u8, HEADER_LEN) },
            ERR_INVALID_ARG
        );

        // Submit blocking barrier op `req_id = 301`, then cancel it via JSON `OpCancel` (`req_id = 302`)
        // AND release the barrier (`req_id = 303`): `301` MUST settle exactly once (`P1-02`)!
        let f_wait = build_req_frame(
            RequestOpcode::OpCdpPassthrough,
            0xFF01,
            301,
            TimeoutSpec::Disabled,
            b"{}",
        );
        let f_cancel = build_req_frame(
            RequestOpcode::OpCancel,
            0,
            302,
            TimeoutSpec::Millis(1000),
            b"{\"targetReqId\":301}",
        );
        let f_release = build_req_frame(
            RequestOpcode::OpCdpPassthrough,
            0xFF02,
            303,
            TimeoutSpec::Millis(1000),
            b"{}",
        );
        assert_eq!(
            unsafe { pw_submit(eng_id, port, f_wait.as_ptr(), f_wait.len()) },
            0
        );
        assert_eq!(
            unsafe { pw_submit(eng_id, port, f_cancel.as_ptr(), f_cancel.len()) },
            0
        );
        assert_eq!(
            unsafe { pw_submit(eng_id, port, f_release.as_ptr(), f_release.len()) },
            0
        );

        let mut buf = vec![0u8; 2048];
        let mut counts: HashMap<u32, usize> = HashMap::new();
        let deadline = Instant::now() + Duration::from_secs(2);
        while counts.len() < 3 && Instant::now() < deadline {
            let n = unsafe { pw_drain(eng_id, port, buf.as_mut_ptr(), buf.len()) };
            if n > 0 {
                let mut off = 0;
                while off < n as usize {
                    let ch = CompletionHeader::decode(&buf[off..]).unwrap();
                    if ch.frame_kind == FrameKind::CommandResult {
                        *counts.entry(ch.req_id).or_insert(0) += 1;
                    }
                    off += HEADER_LEN + ch.wire_len as usize;
                }
            } else {
                thread::sleep(Duration::from_millis(5));
            }
        }
        thread::sleep(Duration::from_millis(30));
        let extra = unsafe { pw_drain(eng_id, port, buf.as_mut_ptr(), buf.len()) };
        assert_eq!(extra, 0);
        assert_eq!(counts.get(&301).copied(), Some(1));
        assert_eq!(counts.get(&302).copied(), Some(1));
        assert_eq!(counts.get(&303).copied(), Some(1));

        // Stale `slot_gen` on `OpCtxRelease` without an active slot returns cleanly without evicting newer gens (`P1-01`).
        let mut stale_hdr_buf = [0u8; HEADER_LEN];
        RequestHeader {
            hdr_flags: 0,
            opcode: OpcodeKind::Business(RequestOpcode::OpCtxRelease),
            subcode: 0,
            req_id: 304,
            slot_id: 1,
            slot_gen: 99,
            timeout: TimeoutSpec::Millis(1000),
            wire_len: 0,
        }
        .encode_into(&mut stale_hdr_buf);
        assert_eq!(
            unsafe { pw_submit(eng_id, port, stale_hdr_buf.as_ptr(), stale_hdr_buf.len()) },
            0
        );
        let n_rel = wait_and_drain(eng_id, port, &mut buf) as usize;
        let ch_rel = CompletionHeader::decode(&buf[..n_rel]).unwrap();
        assert_eq!(ch_rel.req_id, 304);
        assert_eq!(ch_rel.status, WireStatus::Ok);

        pw_engine_shutdown(eng_id);
    }

    #[test]
    fn chunked_33mib_upload_survives_backpressure_and_binary_cancel_123_and_startup_cap() {
        // 1. Insufficient startup memory budget fails closed (`ERR_INSUFFICIENT_RESOURCES`, `R2-P1-04`).
        let low_cfg = serde_json::to_vec(&json!({
            "cpu_cores": 4.0,
            "total_mem_mb": 128.0,
            "lazy_browser": true,
        }))
        .unwrap();
        assert_eq!(
            unsafe { pw_engine_init(low_cfg.as_ptr(), low_cfg.len()) },
            ERR_INSUFFICIENT_RESOURCES as i64
        );

        // 2. `inflight_cap = 1` engine to verify `32 MiB + 1 B` chunked upload survives backpressure (`R2-P1-01`),
        //    duplicate immediate-ack req_id rejection, and binary `OpCancel` on `req_id = 123` (`0x7b`, `R2-P2-01`).
        let cfg = serde_json::to_vec(&json!({
            "queue_cap_frames": 4,
            "inflight_cap": 1,
            "lazy_browser": true,
        }))
        .unwrap();
        let eng_id = unsafe { pw_engine_init(cfg.as_ptr(), cfg.len()) } as u64;
        assert!(eng_id > 0);
        let port = pw_port_open(eng_id);
        assert_ne!(port, 0);

        // Occupy the sole in-flight slot with `req_id = 123` (`0x7b == '{'`)!
        let f_hold = build_req_frame(
            RequestOpcode::OpCdpPassthrough,
            0xFF01,
            123,
            TimeoutSpec::Disabled,
            b"{}",
        );
        assert_eq!(
            unsafe { pw_submit(eng_id, port, f_hold.as_ptr(), f_hold.len()) },
            0
        );
        // Let the port worker dequeue `123` into in-flight execution.
        thread::sleep(Duration::from_millis(15));

        // Duplicate `req_id = 123` on an immediate-ack control frame MUST be rejected (`R2-P2-01`)!
        let mut dup_cancel = build_req_frame(
            RequestOpcode::OpCancel,
            1,
            123,
            TimeoutSpec::Millis(1000),
            &123u32.to_le_bytes(),
        );
        assert_eq!(
            unsafe { pw_submit(eng_id, port, dup_cancel.as_ptr(), dup_cancel.len()) },
            ERR_DUPLICATE_REQ
        );

        // Upload `32 MiB + 1 B` (`33,554,433 B`) across 9 chunks (`<= 4 MiB` each) (`R2-P1-01`).
        let total_large = 32 * 1024 * 1024 + 1;
        let chunk_sz = 4 * 1024 * 1024;
        let chunk_id: u32 = 9001;
        let mut uploaded = 0usize;
        let mut upload_req_id = 500u32;
        let mut drain_buf = vec![0u8; 4096];
        while uploaded < total_large {
            let take = (total_large - uploaded).min(chunk_sz);
            let mut body = Vec::with_capacity(4 + take);
            body.extend_from_slice(&chunk_id.to_le_bytes());
            body.resize(4 + take, b'A');
            let hdr = RequestHeader {
                hdr_flags: 0,
                opcode: OpcodeKind::Transport(TransportControl::UploadChunk),
                subcode: 0,
                req_id: upload_req_id,
                slot_id: 0,
                slot_gen: 0,
                timeout: TimeoutSpec::Millis(2000),
                wire_len: body.len() as u32,
            };
            let mut raw = vec![0u8; HEADER_LEN + body.len()];
            let mut h = [0u8; HEADER_LEN];
            hdr.encode_into(&mut h);
            raw[..HEADER_LEN].copy_from_slice(&h);
            raw[HEADER_LEN..].copy_from_slice(&body);
            assert_eq!(
                unsafe { pw_submit(eng_id, port, raw.as_ptr(), raw.len()) },
                0
            );
            let _ = wait_and_drain(eng_id, port, &mut drain_buf);
            uploaded += take;
            upload_req_id += 1;
        }

        // Submit the business request referencing `chunk_id = 9001` while `inflight_cap = 1` is FULL!
        // It MUST hit `ERR_BACKPRESSURE` WITHOUT losing the assembled `33,554,433 B` upload buffer!
        let large_hdr = RequestHeader {
            hdr_flags: HDR_FLAG_CHUNKED_LARGE_REQ,
            opcode: OpcodeKind::Business(RequestOpcode::OpCdpPassthrough),
            subcode: 0xFF00,
            req_id: 700,
            slot_id: 0,
            slot_gen: 0,
            timeout: TimeoutSpec::Millis(5000),
            wire_len: 4,
        };
        let mut large_frame = [0u8; HEADER_LEN + 4];
        let mut lh = [0u8; HEADER_LEN];
        large_hdr.encode_into(&mut lh);
        large_frame[..HEADER_LEN].copy_from_slice(&lh);
        large_frame[HEADER_LEN..].copy_from_slice(&chunk_id.to_le_bytes());
        assert_eq!(
            unsafe { pw_submit(eng_id, port, large_frame.as_ptr(), large_frame.len()) },
            ERR_BACKPRESSURE
        );

        // Cancel `req_id = 123` using binary `subcode = 1` (`0x7b 0x00 0x00 0x00`) with non-colliding `req_id = 701`!
        RequestHeader {
            hdr_flags: 0,
            opcode: OpcodeKind::Business(RequestOpcode::OpCancel),
            subcode: 1,
            req_id: 701,
            slot_id: 0,
            slot_gen: 0,
            timeout: TimeoutSpec::Millis(1000),
            wire_len: 4,
        }
        .encode_into((&mut dup_cancel[..HEADER_LEN]).try_into().unwrap());
        assert_eq!(
            unsafe { pw_submit(eng_id, port, dup_cancel.as_ptr(), dup_cancel.len()) },
            0
        );

        // Drain cancellation + `WriteCredit`, then retry `large_frame`: it MUST succeed and echo all `33,554,433 B`!
        let _ = wait_and_drain(eng_id, port, &mut drain_buf);
        assert_eq!(
            unsafe { pw_submit(eng_id, port, large_frame.as_ptr(), large_frame.len()) },
            0
        );
        let mut got_large = false;
        let deadline = Instant::now() + Duration::from_secs(3);
        while !got_large && Instant::now() < deadline {
            let n = wait_and_drain(eng_id, port, &mut drain_buf) as usize;
            let mut off = 0;
            while off < n {
                let ch = CompletionHeader::decode(&drain_buf[off..]).unwrap();
                if ch.frame_kind == FrameKind::CommandResult && ch.req_id == 700 {
                    assert_eq!(ch.status, WireStatus::Ok);
                    assert_eq!(ch.storage_mode, StorageMode::LargeBlobRef);
                    let bref =
                        LargeBlobRef::decode(&drain_buf[off + HEADER_LEN..off + HEADER_LEN + 16])
                            .unwrap();
                    assert_eq!(bref.logical_len as usize, total_large);
                    let mut out_blob = vec![0u8; total_large];
                    assert_eq!(
                        unsafe {
                            pw_take_blob(
                                eng_id,
                                port,
                                bref.blob_id,
                                bref.blob_gen,
                                out_blob.as_mut_ptr(),
                                out_blob.len(),
                            )
                        },
                        total_large as isize
                    );
                    got_large = true;
                }
                off += HEADER_LEN + ch.wire_len as usize;
            }
        }
        assert!(got_large, "expected 33 MiB chunked echo completion");

        pw_engine_shutdown(eng_id);
    }
}
