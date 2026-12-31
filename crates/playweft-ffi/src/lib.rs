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
use playweft_cdp::{CdpBrowserMux, CdpError, ContextLeaseOptions, InputAction, RouteDecision};
use playweft_protocol::{
    CompletionHeader, FrameKind, HEADER_LEN, INLINE_THRESHOLD, LARGE_BLOB_REF_LEN, LargeBlobRef,
    OpcodeKind, ProtocolError, RequestHeader, RequestOpcode, StorageMode, WireStatus,
    decode_request_frame,
};
use playweft_recorder::{DiagnosticFrame, encode_failure_jsonl};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet, VecDeque};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::PathBuf;
use std::slice;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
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

const DEFAULT_QUEUE_CAP_FRAMES: usize = 1024;
const DEFAULT_QUEUE_CAP_BYTES: usize = 32 * 1024 * 1024;
const DEFAULT_INFLIGHT_CAP: usize = 4096;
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
    slot_id: u16,
    slot_gen: u16,
    submitted_at: Instant,
    cancel_flag: Arc<AtomicBool>,
    cancel_notify: Arc<Notify>,
}

struct QueuedSubmission {
    hdr: RequestHeader,
    payload: Bytes,
    submitted_at: Instant,
    cancel_flag: Arc<AtomicBool>,
    cancel_notify: Arc<Notify>,
}

struct SlotLease {
    slot_gen: u16,
    browser_context_id: String,
    page_id: u64,
    sub_id: Option<u32>,
    sub_stop: Arc<AtomicBool>,
}

struct PortInbox {
    closing: bool,
    pipe_armed: bool,
    need_queue_credit: bool,
    need_inflight_credit: bool,
    queued_frames: usize,
    queued_bytes: usize,
    submission_deque: VecDeque<QueuedSubmission>,
    completion_deque: VecDeque<CompletionEntry>,
    in_flight: HashMap<u32, InFlightEntry>,
    blobs: HashMap<u64, StoredBlob>,
    blob_bytes_total: usize,
    next_blob_id: u64,
    next_blob_gen: u32,
}

pub struct Port {
    pub handle: u64,
    queue_cap_frames: usize,
    queue_cap_bytes: usize,
    inflight_cap: usize,
    notify_read_fd: OwnedFd,
    notify_write_fd: Arc<OwnedFd>,
    work_notify: Arc<Notify>,
    synthetic_barrier_tripped: AtomicBool,
    synthetic_barrier: Notify,
    inbox: Mutex<PortInbox>,
    slots: Mutex<HashMap<u16, SlotLease>>,
    slot_gens: Mutex<HashMap<u16, u16>>,
    retired_slots: Mutex<HashSet<u16>>,
    next_slot_id: AtomicU32,
}

impl Port {
    fn new(handle: u64, queue_cap_frames: usize, inflight_cap: usize) -> Result<Arc<Self>, String> {
        let (read_fd, write_fd) = create_nonblock_cloexec_socketpair()?;
        Ok(Arc::new(Self {
            handle,
            queue_cap_frames: queue_cap_frames.max(1),
            queue_cap_bytes: DEFAULT_QUEUE_CAP_BYTES,
            inflight_cap: inflight_cap.max(1),
            notify_read_fd: read_fd,
            notify_write_fd: Arc::new(write_fd),
            work_notify: Arc::new(Notify::new()),
            synthetic_barrier_tripped: AtomicBool::new(false),
            synthetic_barrier: Notify::new(),
            inbox: Mutex::new(PortInbox {
                closing: false,
                pipe_armed: false,
                need_queue_credit: false,
                need_inflight_credit: false,
                queued_frames: 0,
                queued_bytes: 0,
                submission_deque: VecDeque::new(),
                completion_deque: VecDeque::new(),
                in_flight: HashMap::new(),
                blobs: HashMap::new(),
                blob_bytes_total: 0,
                next_blob_id: 1,
                next_blob_gen: 1,
            }),
            slots: Mutex::new(HashMap::new()),
            slot_gens: Mutex::new(HashMap::new()),
            retired_slots: Mutex::new(HashSet::new()),
            next_slot_id: AtomicU32::new(1),
        }))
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

    #[allow(clippy::too_many_arguments)]
    fn push_completion(
        &self,
        frame_kind: FrameKind,
        status: WireStatus,
        req_id: u32,
        slot_id: u16,
        slot_gen: u16,
        target_seq: u32,
        elapsed_us: u32,
        payload: Bytes,
    ) {
        let write_fd_to_ping = {
            let mut g = self.inbox.lock();
            if g.closing && frame_kind == FrameKind::SubscriptionEvent {
                return;
            }

            // Remove in-flight tracking if this settles a CommandResult
            let mut emit_inflight_credit = false;
            if frame_kind == FrameKind::CommandResult
                && g.in_flight.remove(&req_id).is_some()
                && g.need_inflight_credit
                && g.in_flight.len() < self.inflight_cap
            {
                g.need_inflight_credit = false;
                emit_inflight_credit = true;
            }

            let entry = encode_completion_or_blob(
                &mut g, frame_kind, status, req_id, slot_id, slot_gen, target_seq, elapsed_us,
                payload,
            );
            g.completion_deque.push_back(entry);

            if emit_inflight_credit {
                g.completion_deque.push_back(encode_write_credit_entry());
            }

            if !g.pipe_armed {
                g.pipe_armed = true;
                Some(Arc::clone(&self.notify_write_fd))
            } else {
                None
            }
        };

        if let Some(fd) = write_fd_to_ping {
            ping_notify_fd(&fd);
        }
    }

    fn pop_submission(&self) -> Option<QueuedSubmission> {
        let (popped, write_fd_to_ping) = {
            let mut g = self.inbox.lock();
            let item = g.submission_deque.pop_front()?;
            g.queued_frames = g.queued_frames.saturating_sub(1);
            g.queued_bytes = g.queued_bytes.saturating_sub(item.payload.len());

            let mut ping = None;
            if g.need_queue_credit
                && g.queued_frames < self.queue_cap_frames
                && g.queued_bytes < self.queue_cap_bytes
            {
                g.need_queue_credit = false;
                g.completion_deque.push_back(encode_write_credit_entry());
                if !g.pipe_armed {
                    g.pipe_armed = true;
                    ping = Some(Arc::clone(&self.notify_write_fd));
                }
            }
            (item, ping)
        };

        if let Some(fd) = write_fd_to_ping {
            ping_notify_fd(&fd);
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

fn ping_notify_fd(fd: &OwnedFd) {
    let byte = [1u8; 1];
    loop {
        // SAFETY: `fd` is kept alive by `Arc<OwnedFd>` for the entire duration of this syscall.
        let rc = unsafe { libc::write(fd.as_raw_fd(), byte.as_ptr().cast(), 1) };
        if rc >= 0 {
            break;
        }
        let err = std::io::Error::last_os_error();
        if err.kind() == std::io::ErrorKind::Interrupted {
            continue;
        }
        // `WouldBlock` (`EAGAIN`) is safe to ignore because unread wake bytes already exist in the socket.
        break;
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
    slot_id: u16,
    slot_gen: u16,
    submitted_at: Instant,
}

type SupervisedFuture = std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>;

pub struct Engine {
    pub id: u64,
    config: EngineConfig,
    rt: Mutex<Option<tokio::runtime::Runtime>>,
    rt_handle: tokio::runtime::Handle,
    mux: tokio::sync::Mutex<Option<Arc<CdpBrowserMux>>>,
    ports: Mutex<HashMap<u64, Arc<Port>>>,
    next_port_id: AtomicU32,
    next_port_gen: AtomicU32,
    task_tx: tokio::sync::mpsc::UnboundedSender<(TaskOwner, SupervisedFuture)>,
    shutdown_flag: AtomicBool,
}

static ENGINES: OnceLock<Mutex<HashMap<u64, Arc<Engine>>>> = OnceLock::new();
static NEXT_ENGINE_ID: AtomicU64 = AtomicU64::new(1);

fn engine_registry() -> &'static Mutex<HashMap<u64, Arc<Engine>>> {
    ENGINES.get_or_init(|| Mutex::new(HashMap::new()))
}

impl Engine {
    pub fn init(config: EngineConfig) -> Result<Arc<Self>, String> {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(config.renderer_limit.clamp(2, 4))
            .enable_all()
            .thread_name("playweft-tokio")
            .build()
            .map_err(|e| format!("failed to build tokio runtime: {e}"))?;

        let (task_tx, mut task_rx) = tokio::sync::mpsc::unbounded_channel::<(
            TaskOwner,
            std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>,
        )>();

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
        });

        let rt_handle = rt.handle().clone();
        let id = NEXT_ENGINE_ID.fetch_add(1, Ordering::Relaxed);
        let engine = Arc::new(Self {
            id,
            config: config.clone(),
            rt: Mutex::new(Some(rt)),
            rt_handle: rt_handle.clone(),
            mux: tokio::sync::Mutex::new(None),
            ports: Mutex::new(HashMap::new()),
            next_port_id: AtomicU32::new(1),
            next_port_gen: AtomicU32::new(1),
            task_tx,
            shutdown_flag: AtomicBool::new(false),
        });

        if !config.lazy_browser {
            let eng_c = Arc::clone(&engine);
            rt_handle
                .block_on(async move { eng_c.ensure_mux().await })
                .map_err(|e| e.to_string())?;
        }

        engine_registry().lock().insert(id, Arc::clone(&engine));
        Ok(engine)
    }

    async fn ensure_mux(&self) -> Result<Arc<CdpBrowserMux>, CdpError> {
        let mut guard = self.mux.lock().await;
        if let Some(ref existing) = *guard
            && existing.is_healthy()
        {
            return Ok(Arc::clone(existing));
        }
        if let Some(old) = guard.take() {
            old.shutdown();
        }
        let exe = self.config.headless_executable.as_ref().map(PathBuf::from);
        let mux = CdpBrowserMux::launch(
            exe,
            self.config.renderer_limit,
            self.config.warm_target,
            self.config.microkernel_source.clone(),
        )
        .await?;
        *guard = Some(Arc::clone(&mux));
        Ok(mux)
    }

    pub fn open_port(self: &Arc<Self>) -> Result<u64, String> {
        if self.shutdown_flag.load(Ordering::Acquire) {
            return Err("engine is shutting down".into());
        }
        let port_id = self.next_port_id.fetch_add(1, Ordering::Relaxed);
        let port_gen = self.next_port_gen.fetch_add(1, Ordering::Relaxed).max(1);
        let handle = (u64::from(port_gen) << 32) | u64::from(port_id);
        let port = Port::new(
            handle,
            self.config.queue_cap_frames,
            self.config.inflight_cap,
        )?;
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
                        slot_id: sub.hdr.slot_id,
                        slot_gen: sub.hdr.slot_gen,
                        submitted_at: sub.submitted_at,
                    };
                    let fut = Box::pin(async move {
                        eng_task.dispatch_submission(port_task, sub).await;
                    });
                    let _ = eng.task_tx.send((owner, fut));
                }
                if port_worker.inbox.lock().closing {
                    break;
                }
                notified.await;
            }
        });

        Ok(handle)
    }

    /// Idempotent port close (`docs/02` §2.1.2):
    /// rejects new submissions, settles pending requests as `Cancelled`, releases blobs & contexts,
    /// and lets `Arc<OwnedFd>` close the descriptor safely after any unlocked writer finishes.
    pub fn close_port(&self, port_handle: u64) -> isize {
        let Some(port) = self.ports.lock().remove(&port_handle) else {
            return 0;
        };

        let pending_ids: Vec<(u32, u16, u16, Instant)> = {
            let mut g = port.inbox.lock();
            g.closing = true;
            g.submission_deque.clear();
            g.queued_frames = 0;
            g.queued_bytes = 0;
            g.blobs.clear();
            g.blob_bytes_total = 0;
            g.in_flight
                .iter()
                .map(|(&rid, entry)| {
                    entry.cancel_flag.store(true, Ordering::Release);
                    entry.cancel_notify.notify_waiters();
                    (rid, entry.slot_id, entry.slot_gen, entry.submitted_at)
                })
                .collect()
        };

        for (rid, sid, sgen, started) in pending_ids {
            let elapsed_us = started.elapsed().as_micros().min(u32::MAX as u128) as u32;
            port.push_completion(
                FrameKind::CommandResult,
                WireStatus::Cancelled,
                rid,
                sid,
                sgen,
                0,
                elapsed_us,
                Bytes::from_static(b"{\"error\":\"cancelled\"}"),
            );
        }

        let leased_slots: Vec<(u64, String)> = {
            let mut slots = port.slots.lock();
            slots
                .drain()
                .map(|(_, sl)| {
                    sl.sub_stop.store(true, Ordering::Release);
                    (sl.page_id, sl.browser_context_id)
                })
                .collect()
        };

        port.work_notify.notify_waiters();

        if !leased_slots.is_empty() {
            let mux_opt = self
                .rt_handle
                .block_on(async { self.mux.lock().await.clone() });
            if let Some(mux) = mux_opt {
                self.rt_handle.spawn(async move {
                    for (pid, cid) in leased_slots {
                        let _ = mux.release_leased_slot(pid, &cid).await;
                    }
                });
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

        // 1:1 pre-reserved control path (`OpCancel` & `OpRouteDecision`):
        // never blocked by `SubmissionQueue` data backpressure (`docs/02` §2.3.2)!
        if hdr.opcode == OpcodeKind::Business(RequestOpcode::OpCancel) {
            let target_req_id = if payload.len() >= 4 {
                u32::from_le_bytes([payload[0], payload[1], payload[2], payload[3]])
            } else {
                serde_json::from_slice::<Value>(&payload)
                    .ok()
                    .and_then(|v| v.get("targetReqId").and_then(Value::as_u64))
                    .unwrap_or(0) as u32
            };
            let target_info = {
                let g = port.inbox.lock();
                if g.closing {
                    return ERR_PORT_CLOSED;
                }
                g.in_flight.get(&target_req_id).map(|e| {
                    (
                        Arc::clone(&e.cancel_flag),
                        Arc::clone(&e.cancel_notify),
                        e.slot_id,
                        e.slot_gen,
                        e.submitted_at,
                    )
                })
            };
            if let Some((cflag, cnotify, t_sid, t_sgen, started)) = target_info {
                cflag.store(true, Ordering::Release);
                cnotify.notify_waiters();
                let elapsed_us = started.elapsed().as_micros().min(u32::MAX as u128) as u32;
                port.push_completion(
                    FrameKind::CommandResult,
                    WireStatus::Cancelled,
                    target_req_id,
                    t_sid,
                    t_sgen,
                    0,
                    elapsed_us,
                    Bytes::from_static(b"{\"error\":\"cancelled\"}"),
                );
            }
            port.push_completion(
                FrameKind::CommandResult,
                WireStatus::Ok,
                hdr.req_id,
                hdr.slot_id,
                hdr.slot_gen,
                0,
                1,
                Bytes::from_static(b"{\"cancelled\":true}"),
            );
            return 0;
        }

        if hdr.opcode == OpcodeKind::Business(RequestOpcode::OpRouteDecision) {
            let submitted_at = Instant::now();
            {
                let mut g = port.inbox.lock();
                if g.closing {
                    return ERR_PORT_CLOSED;
                }
                if g.in_flight.contains_key(&hdr.req_id) {
                    return ERR_DUPLICATE_REQ;
                }
                g.in_flight.insert(
                    hdr.req_id,
                    InFlightEntry {
                        slot_id: hdr.slot_id,
                        slot_gen: hdr.slot_gen,
                        submitted_at,
                        cancel_flag: Arc::new(AtomicBool::new(false)),
                        cancel_notify: Arc::new(Notify::new()),
                    },
                );
            }
            let port_c = Arc::clone(&port);
            let owner = TaskOwner {
                port: Arc::clone(&port),
                req_id: hdr.req_id,
                slot_id: hdr.slot_id,
                slot_gen: hdr.slot_gen,
                submitted_at,
            };
            let sub = QueuedSubmission {
                hdr,
                payload,
                submitted_at,
                cancel_flag: Arc::new(AtomicBool::new(false)),
                cancel_notify: Arc::new(Notify::new()),
            };
            if let Some(eng) = engine_registry().lock().get(&self.id).cloned() {
                let fut = Box::pin(async move {
                    eng.dispatch_submission(port_c, sub).await;
                });
                let _ = self.task_tx.send((owner, fut));
            }
            return 0;
        }

        let submitted_at = Instant::now();
        let cancel_flag = Arc::new(AtomicBool::new(false));
        let cancel_notify = Arc::new(Notify::new());

        {
            let mut g = port.inbox.lock();
            if g.closing {
                return ERR_PORT_CLOSED;
            }
            if g.in_flight.contains_key(&hdr.req_id) {
                return ERR_DUPLICATE_REQ;
            }
            if g.queued_frames >= port.queue_cap_frames
                || g.queued_bytes.saturating_add(payload.len()) > port.queue_cap_bytes
            {
                g.need_queue_credit = true;
                return ERR_BACKPRESSURE;
            }
            if g.in_flight.len() >= port.inflight_cap {
                g.need_inflight_credit = true;
                return ERR_BACKPRESSURE;
            }
            g.queued_frames += 1;
            g.queued_bytes += payload.len();
            g.in_flight.insert(
                hdr.req_id,
                InFlightEntry {
                    slot_id: hdr.slot_id,
                    slot_gen: hdr.slot_gen,
                    submitted_at,
                    cancel_flag: Arc::clone(&cancel_flag),
                    cancel_notify: Arc::clone(&cancel_notify),
                },
            );
            g.submission_deque.push_back(QueuedSubmission {
                hdr,
                payload,
                submitted_at,
                cancel_flag,
                cancel_notify,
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

    pub fn shutdown(&self) {
        if self.shutdown_flag.swap(true, Ordering::AcqRel) {
            return;
        }
        let handles: Vec<u64> = self.ports.lock().keys().copied().collect();
        for h in handles {
            self.close_port(h);
        }
        let mux_opt = self
            .rt_handle
            .block_on(async { self.mux.lock().await.take() });
        if let Some(mux) = mux_opt {
            mux.shutdown();
        }
        if let Some(rt) = self.rt.lock().take() {
            rt.shutdown_timeout(Duration::from_millis(500));
        }
    }

    async fn dispatch_submission(&self, port: Arc<Port>, sub: QueuedSubmission) {
        let hdr = sub.hdr;
        if sub.cancel_flag.load(Ordering::Acquire) {
            return;
        }

        // Check call-site elapsed budget before executing (`docs/02` §2.3.3)!
        let queue_elapsed_ms = sub.submitted_at.elapsed().as_millis() as u64;
        let rem_budget = match hdr
            .timeout
            .remaining_budget_ms(queue_elapsed_ms, Some(self.config.default_timeout_ms))
        {
            Ok(opt) => opt,
            Err(status) => {
                let elapsed_us =
                    sub.submitted_at.elapsed().as_micros().min(u32::MAX as u128) as u32;
                port.push_completion(
                    FrameKind::CommandResult,
                    status,
                    hdr.req_id,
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
            port.push_completion(
                FrameKind::CommandResult,
                WireStatus::InputErr,
                hdr.req_id,
                hdr.slot_id,
                hdr.slot_gen,
                0,
                1,
                Bytes::from_static(b"{\"error\":\"unsupported transport control in FFI mode\"}"),
            );
            return;
        };

        // Built-in synthetic test subcodes on `OpCdpPassthrough` (`subcode >= 0xFF00`) for M0 contract tests
        // (allows testing capacity-1 barrier, large blob 65537B, and supervised async panic without Chrome!).
        if op == RequestOpcode::OpCdpPassthrough && hdr.subcode >= 0xFF00 {
            self.handle_synthetic_test_op(&port, &sub, rem_budget).await;
            return;
        }

        let outer_timeout = rem_budget.map(|ms| {
            let grace = if matches!(
                op,
                RequestOpcode::OpLocatorAssert
                    | RequestOpcode::OpPageAssert
                    | RequestOpcode::OpLocatorAction
            ) {
                200
            } else {
                0
            };
            (ms, Duration::from_millis(ms.saturating_add(grace)))
        });
        let cancel_notified = sub.cancel_notify.notified();
        tokio::pin!(cancel_notified);
        cancel_notified.as_mut().enable();
        if sub.cancel_flag.load(Ordering::Acquire) {
            return;
        }
        let exec_fut = self.execute_business_op(&port, op, hdr, &sub.payload, rem_budget);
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
                port.push_completion(
                    FrameKind::CommandResult,
                    WireStatus::Ok,
                    hdr.req_id,
                    hdr.slot_id,
                    hdr.slot_gen,
                    target_seq,
                    elapsed_us,
                    body,
                );
            }
            Err((status, msg)) => {
                let err_json = serde_json::to_vec(&json!({ "error": msg })).unwrap_or_default();
                port.push_completion(
                    FrameKind::CommandResult,
                    status,
                    hdr.req_id,
                    hdr.slot_id,
                    hdr.slot_gen,
                    0,
                    elapsed_us,
                    Bytes::from(err_json),
                );
            }
        }
    }

    async fn handle_synthetic_test_op(
        &self,
        port: &Arc<Port>,
        sub: &QueuedSubmission,
        rem_budget: Option<u64>,
    ) {
        let hdr = sub.hdr;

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
                            port.push_completion(
                                FrameKind::CommandResult,
                                WireStatus::Timeout,
                                hdr.req_id,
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
                port.push_completion(
                    FrameKind::CommandResult,
                    WireStatus::Ok,
                    hdr.req_id,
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
                port.push_completion(
                    FrameKind::CommandResult,
                    WireStatus::Ok,
                    hdr.req_id,
                    hdr.slot_id,
                    hdr.slot_gen,
                    2,
                    5,
                    Bytes::from_static(b"{\"triggered\":true}"),
                );
            }
            // 0xFF03: Return payload of requested byte size (tests 65536 Inline vs 65537 LargeBlobRef!)
            0xFF03 => {
                let len = serde_json::from_slice::<Value>(&sub.payload)
                    .ok()
                    .and_then(|v| v.get("size").and_then(Value::as_u64))
                    .unwrap_or(65537) as usize;
                let data = vec![b'X'; len];
                port.push_completion(
                    FrameKind::CommandResult,
                    WireStatus::Ok,
                    hdr.req_id,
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
                port.push_completion(
                    FrameKind::CommandResult,
                    WireStatus::Ok,
                    hdr.req_id,
                    hdr.slot_id,
                    hdr.slot_gen,
                    0,
                    1,
                    sub.payload.clone(),
                );
            }
        }
    }

    async fn execute_business_op(
        &self,
        port: &Arc<Port>,
        op: RequestOpcode,
        hdr: RequestHeader,
        payload: &Bytes,
        rem_budget: Option<u64>,
    ) -> Result<(u32, Bytes), (WireStatus, String)> {
        let mux = self
            .ensure_mux()
            .await
            .map_err(|e| (WireStatus::TargetClosed, e.to_string()))?;

        let timeout_dur = Duration::from_millis(rem_budget.unwrap_or(300_000));
        let args: Value = if payload.is_empty() {
            json!({})
        } else {
            serde_json::from_slice(payload)
                .map_err(|e| (WireStatus::InputErr, format!("invalid JSON payload: {e}")))?
        };

        let resolve_page = |port: &Arc<Port>,
                            slot_id: u16,
                            slot_gen: u16|
         -> Result<(u64, String), (WireStatus, String)> {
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
            Ok((sl.page_id, sl.browser_context_id.clone()))
        };

        match op {
            RequestOpcode::OpCtxLease => {
                let opts: ContextLeaseOptions =
                    serde_json::from_value(args.clone()).unwrap_or_default();
                let (ctx_id, page_id) = mux.lease_context(opts).await.map_err(map_cdp_err)?;
                let (slot_id, slot_gen) = port
                    .allocate_slot_id()
                    .map_err(|e| (WireStatus::InputErr, e))?;
                port.slots.lock().insert(
                    slot_id,
                    SlotLease {
                        slot_gen,
                        browser_context_id: ctx_id.clone(),
                        page_id,
                        sub_id: None,
                        sub_stop: Arc::new(AtomicBool::new(false)),
                    },
                );
                let seq = mux.current_event_seq(page_id) as u32;
                let resp = json!({
                    "slotId": slot_id,
                    "slotGen": slot_gen,
                    "pageId": page_id,
                    "browserContextId": ctx_id,
                    "eventSeq": seq,
                });
                Ok((seq, json_bytes(&resp)))
            }
            RequestOpcode::OpCtxRelease | RequestOpcode::OpClose if hdr.subcode == 0 => {
                let removed = port.slots.lock().remove(&hdr.slot_id);
                if let Some(sl) = removed
                    && sl.slot_gen == hdr.slot_gen
                {
                    sl.sub_stop.store(true, Ordering::Release);
                    mux.release_leased_slot(sl.page_id, &sl.browser_context_id)
                        .await
                        .map_err(map_cdp_err)?;
                }
                Ok((0, Bytes::from_static(b"{\"released\":true}")))
            }
            RequestOpcode::OpClose => {
                // subcode 2: release remote JSHandle / ElementHandle
                let (page_id, _) = resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                if let Some(obj_id) = args.get("objectId").and_then(Value::as_str) {
                    let _ = mux.release_handle(page_id, obj_id).await;
                }
                Ok((
                    mux.current_event_seq(page_id) as u32,
                    Bytes::from_static(b"{\"ok\":true}"),
                ))
            }
            RequestOpcode::OpNav => {
                let (page_id, _) = resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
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
                        mux.goto(page_id, url, wait_until, timeout_dur)
                            .await
                            .map_err(map_cdp_err)?
                    }
                    2 => {
                        let sid = mux.main_session_id(page_id).map_err(map_cdp_err)?;
                        mux.transport()
                            .send_command(Some(&sid), "Page.reload", json!({}), Some(timeout_dur))
                            .await
                            .map_err(map_cdp_err)?;
                        json!({ "url": mux.current_url(page_id).unwrap_or_default() })
                    }
                    3 => mux
                        .navigate_history(page_id, -1, timeout_dur)
                        .await
                        .map_err(map_cdp_err)?,
                    4 => mux
                        .navigate_history(page_id, 1, timeout_dur)
                        .await
                        .map_err(map_cdp_err)?,
                    5 => {
                        let html = args.get("html").and_then(Value::as_str).unwrap_or("");
                        let expr = format!(
                            "document.open(); document.write({}); document.close(); true",
                            serde_json::to_string(html).unwrap_or_else(|_| "\"\"".into())
                        );
                        mux.eval_in_world(page_id, false, &expr, true, timeout_dur)
                            .await
                            .map_err(map_cdp_err)?;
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
                let (page_id, _) = resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                let state = args.get("state").and_then(Value::as_str).unwrap_or("load");
                if state == "networkidle" {
                    mux.wait_for_network_idle(page_id, Instant::now() + timeout_dur)
                        .await
                        .map_err(map_cdp_err)?;
                }
                Ok((
                    mux.current_event_seq(page_id) as u32,
                    json_bytes(&json!({ "url": mux.current_url(page_id).unwrap_or_default() })),
                ))
            }
            RequestOpcode::OpEmulate => {
                let (page_id, _) = resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                match hdr.subcode {
                    1 => {
                        let w = args.get("width").and_then(Value::as_u64).unwrap_or(1280) as u32;
                        let h = args.get("height").and_then(Value::as_u64).unwrap_or(720) as u32;
                        mux.set_viewport(page_id, w, h).await.map_err(map_cdp_err)?;
                    }
                    2 => {
                        let scheme = args
                            .get("colorScheme")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        mux.set_emulated_media(page_id, scheme, timeout_dur)
                            .await
                            .map_err(map_cdp_err)?;
                    }
                    3 => {
                        let headers = args.get("headers").cloned().unwrap_or_else(|| json!({}));
                        mux.set_extra_http_headers(page_id, headers, timeout_dur)
                            .await
                            .map_err(map_cdp_err)?;
                    }
                    _ => {}
                }
                Ok((
                    mux.current_event_seq(page_id) as u32,
                    Bytes::from_static(b"{\"ok\":true}"),
                ))
            }
            RequestOpcode::OpClock => {
                let (page_id, _) = resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                let fixed_ms = args
                    .get("fixedTimeMs")
                    .and_then(Value::as_f64)
                    .ok_or_else(|| (WireStatus::InputErr, "missing fixedTimeMs".into()))?;
                let script = build_fixed_time_script(fixed_ms);
                mux.add_init_script(page_id, script, true)
                    .await
                    .map_err(map_cdp_err)?;
                Ok((
                    mux.current_event_seq(page_id) as u32,
                    Bytes::from_static(b"{\"ok\":true}"),
                ))
            }
            RequestOpcode::OpCtxInitScript => {
                let (page_id, _) = resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                let script = args
                    .get("source")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                mux.add_init_script(page_id, script, false)
                    .await
                    .map_err(map_cdp_err)?;
                Ok((
                    mux.current_event_seq(page_id) as u32,
                    Bytes::from_static(b"{\"ok\":true}"),
                ))
            }
            RequestOpcode::OpCtxOffline => {
                let (page_id, _) = resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                let offline = args
                    .get("offline")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                mux.set_offline(page_id, offline)
                    .await
                    .map_err(map_cdp_err)?;
                Ok((
                    mux.current_event_seq(page_id) as u32,
                    Bytes::from_static(b"{\"ok\":true}"),
                ))
            }
            RequestOpcode::OpCtxCookies => {
                let (page_id, ctx_id) = resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                match hdr.subcode {
                    1 => {
                        let res = mux
                            .transport()
                            .send_command(
                                None,
                                "Storage.getCookies",
                                json!({ "browserContextId": ctx_id }),
                                Some(timeout_dur),
                            )
                            .await
                            .map_err(map_cdp_err)?;
                        Ok((mux.current_event_seq(page_id) as u32, json_bytes(&res)))
                    }
                    2 => {
                        let cookies = args.get("cookies").cloned().unwrap_or_else(|| json!([]));
                        mux.transport()
                            .send_command(
                                None,
                                "Storage.setCookies",
                                json!({ "browserContextId": ctx_id, "cookies": cookies }),
                                Some(timeout_dur),
                            )
                            .await
                            .map_err(map_cdp_err)?;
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
                                Some(timeout_dur),
                            )
                            .await
                            .map_err(map_cdp_err)?;
                        Ok((
                            mux.current_event_seq(page_id) as u32,
                            Bytes::from_static(b"{\"ok\":true}"),
                        ))
                    }
                    _ => Err((WireStatus::InputErr, "unknown OpCtxCookies subcode".into())),
                }
            }
            RequestOpcode::OpEval => {
                let (page_id, _) = resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                let res = match hdr.subcode {
                    // 1: main world returnByValue; 2: isolated world returnByValue; 3: return objectId handle
                    1..=3 => {
                        let expr = args
                            .get("expression")
                            .and_then(Value::as_str)
                            .unwrap_or("undefined");
                        let isolated = hdr.subcode == 2;
                        let by_val = hdr.subcode != 3;
                        mux.eval_in_world(page_id, isolated, expr, by_val, timeout_dur)
                            .await
                            .map_err(map_cdp_err)?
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
                            timeout_dur,
                        )
                        .await
                        .map_err(map_cdp_err)?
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
                let (page_id, _) = resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                match hdr.subcode {
                    1 => {
                        let key = args
                            .get("key")
                            .and_then(Value::as_str)
                            .ok_or_else(|| (WireStatus::InputErr, "missing key".into()))?
                            .to_string();
                        mux.dispatch_input(page_id, InputAction::Press { key })
                            .await
                            .map_err(map_cdp_err)?;
                    }
                    2 => {
                        let text = args
                            .get("text")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        mux.dispatch_input(page_id, InputAction::TypeText { text })
                            .await
                            .map_err(map_cdp_err)?;
                    }
                    3 => {
                        let x = args.get("x").and_then(Value::as_f64).unwrap_or(0.0);
                        let y = args.get("y").and_then(Value::as_f64).unwrap_or(0.0);
                        mux.dispatch_input(page_id, InputAction::Hover { x, y })
                            .await
                            .map_err(map_cdp_err)?;
                    }
                    4 => {
                        let x = args.get("x").and_then(Value::as_f64).unwrap_or(0.0);
                        let y = args.get("y").and_then(Value::as_f64).unwrap_or(0.0);
                        let button = args
                            .get("button")
                            .and_then(Value::as_str)
                            .unwrap_or("left")
                            .to_string();
                        mux.dispatch_input(page_id, InputAction::Click { x, y, button })
                            .await
                            .map_err(map_cdp_err)?;
                    }
                    _ => return Err((WireStatus::InputErr, "unknown OpInputRaw subcode".into())),
                }
                Ok((
                    mux.current_event_seq(page_id) as u32,
                    Bytes::from_static(b"{\"ok\":true}"),
                ))
            }
            RequestOpcode::OpLocatorQuery => {
                let (page_id, _) = resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                let isolated = args
                    .get("isolated")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let by_val = args
                    .get("returnByValue")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let expr = args
                    .get("expression")
                    .and_then(Value::as_str)
                    .ok_or_else(|| (WireStatus::InputErr, "missing query expression".into()))?;
                let res = mux
                    .eval_in_world(page_id, isolated, expr, by_val, timeout_dur)
                    .await
                    .map_err(map_cdp_err)?;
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
                let (page_id, _) = resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                let deadline = Instant::now() + timeout_dur;
                let wake = mux
                    .wake_notify(page_id)
                    .ok_or_else(|| (WireStatus::TargetClosed, "page closed".into()))?;

                if op == RequestOpcode::OpPageAssert && hdr.subcode == 1 {
                    // URL assertion driven directly by PageState + page_notify in sub-millisecond!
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
                        let notified = page_notify.notified();
                        tokio::pin!(notified);
                        notified.as_mut().enable();
                        let cur_url = mux.current_url(page_id).map_err(map_cdp_err)?;
                        let matched = if is_regex {
                            let check_expr = format!(
                                "new RegExp({}, {}).test({})",
                                serde_json::to_string(expected).unwrap(),
                                serde_json::to_string(regex_flags).unwrap(),
                                serde_json::to_string(&cur_url).unwrap()
                            );
                            mux.eval_in_world(
                                page_id,
                                true,
                                &check_expr,
                                true,
                                Duration::from_secs(2),
                            )
                            .await
                            .ok()
                            .and_then(|v| v.pointer("/result/value").and_then(Value::as_bool))
                            .unwrap_or(false)
                        } else {
                            cur_url == expected
                        };
                        let ok = if is_not { !matched } else { matched };
                        if ok {
                            return Ok((
                                mux.current_event_seq(page_id) as u32,
                                json_bytes(&json!({ "pass": true, "actual": cur_url })),
                            ));
                        }
                        let now = Instant::now();
                        if now >= deadline {
                            return Err((
                                WireStatus::AssertFail,
                                format!(
                                    "Expected page URL {} '{expected}', received '{cur_url}'",
                                    if is_not { "not to match" } else { "to match" }
                                ),
                            ));
                        }
                        let _ = tokio::time::timeout(
                            (deadline - now).min(Duration::from_millis(25)),
                            notified,
                        )
                        .await;
                    }
                }

                let expr = args
                    .get("expression")
                    .and_then(Value::as_str)
                    .ok_or_else(|| (WireStatus::InputErr, "missing assert expression".into()))?;
                let mut last_reason = String::from("assertion timed out");
                let mut poll_step: u32 = 0;
                loop {
                    let notified = wake.notified();
                    tokio::pin!(notified);
                    notified.as_mut().enable();
                    let eval_res = mux
                        .eval_in_world(
                            page_id,
                            true,
                            expr,
                            true,
                            deadline
                                .saturating_duration_since(Instant::now())
                                .max(Duration::from_millis(100)),
                        )
                        .await;

                    if let Ok(res) = eval_res {
                        if let Some(exc) = res.get("exceptionDetails") {
                            let msg = exc
                                .pointer("/exception/description")
                                .and_then(Value::as_str)
                                .unwrap_or("Selector error")
                                .to_string();
                            // If navigation destroyed context mid-eval, retry within budget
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
                                    return Ok((
                                        mux.current_event_seq(page_id) as u32,
                                        json_bytes(val),
                                    ));
                                }
                                "strict_violation" => {
                                    let msg = val
                                        .get("message")
                                        .and_then(Value::as_str)
                                        .unwrap_or("StrictModeViolationError")
                                        .to_string();
                                    last_reason = format!("StrictModeViolationError: {msg}");
                                }
                                _ => {
                                    if let Some(m) = val.get("message").and_then(Value::as_str) {
                                        last_reason = m.to_string();
                                    }
                                }
                            }
                        }
                    }

                    let now = Instant::now();
                    if now >= deadline {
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
                    let _ = tokio::time::timeout(
                        (deadline - now).min(Duration::from_millis(backoff_ms)),
                        notified,
                    )
                    .await;
                }
            }
            RequestOpcode::OpLocatorAction => {
                let (page_id, _) = resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                let deadline = Instant::now() + timeout_dur;
                let wake = mux
                    .wake_notify(page_id)
                    .ok_or_else(|| (WireStatus::TargetClosed, "page closed".into()))?;
                let expr = args
                    .get("expression")
                    .and_then(Value::as_str)
                    .ok_or_else(|| (WireStatus::InputErr, "missing action expression".into()))?;
                let action_kind = args
                    .get("action")
                    .and_then(Value::as_str)
                    .unwrap_or("click");

                let mut last_reason = format!("waiting for locator.{action_kind} target");
                let mut poll_step: u32 = 0;
                let ready_val = loop {
                    let notified = wake.notified();
                    tokio::pin!(notified);
                    notified.as_mut().enable();
                    let eval_res = mux
                        .eval_in_world(
                            page_id,
                            true,
                            expr,
                            true,
                            deadline
                                .saturating_duration_since(Instant::now())
                                .max(Duration::from_millis(100)),
                        )
                        .await;
                    if let Ok(res) = eval_res {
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
                            match val.get("status").and_then(Value::as_str).unwrap_or("retry") {
                                "ready" | "done" => break val.clone(),
                                "error" => {
                                    let m = val
                                        .get("message")
                                        .and_then(Value::as_str)
                                        .unwrap_or("action error")
                                        .to_string();
                                    return Err((WireStatus::InputErr, m));
                                }
                                _ => {
                                    if let Some(m) = val.get("message").and_then(Value::as_str) {
                                        last_reason = m.to_string();
                                    }
                                }
                            }
                        }
                    }

                    let now = Instant::now();
                    if now >= deadline {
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
                    let _ = tokio::time::timeout(
                        (deadline - now).min(Duration::from_millis(backoff_ms)),
                        notified,
                    )
                    .await;
                };

                if ready_val.get("status").and_then(Value::as_str) == Some("ready") {
                    let x = ready_val.get("x").and_then(Value::as_f64).unwrap_or(0.0);
                    let y = ready_val.get("y").and_then(Value::as_f64).unwrap_or(0.0);
                    let button = args
                        .get("button")
                        .and_then(Value::as_str)
                        .unwrap_or("left")
                        .to_string();
                    match action_kind {
                        "click" | "check" | "uncheck" => {
                            mux.dispatch_input(page_id, InputAction::Click { x, y, button })
                                .await
                                .map_err(map_cdp_err)?;
                        }
                        "dblclick" => {
                            mux.dispatch_input(page_id, InputAction::DblClick { x, y, button })
                                .await
                                .map_err(map_cdp_err)?;
                        }
                        "tap" => {
                            mux.dispatch_input(page_id, InputAction::Tap { x, y })
                                .await
                                .map_err(map_cdp_err)?;
                        }
                        "hover" => {
                            mux.dispatch_input(page_id, InputAction::Hover { x, y })
                                .await
                                .map_err(map_cdp_err)?;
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
                            mux.dispatch_input(page_id, InputAction::FillText { text })
                                .await
                                .map_err(map_cdp_err)?;
                        }
                        "press" => {
                            let key = args
                                .get("key")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            mux.dispatch_input(page_id, InputAction::Press { key })
                                .await
                                .map_err(map_cdp_err)?;
                        }
                        "type" => {
                            let text = args
                                .get("text")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            mux.dispatch_input(page_id, InputAction::TypeText { text })
                                .await
                                .map_err(map_cdp_err)?;
                        }
                        _ => {}
                    }

                    // Post-condition verification for `check` / `uncheck` (`docs/03` §4.1)!
                    if let Some(verify_expr) = args.get("postVerifyExpr").and_then(Value::as_str) {
                        let vres = mux
                            .eval_in_world(page_id, true, verify_expr, true, Duration::from_secs(2))
                            .await
                            .map_err(map_cdp_err)?;
                        if vres.pointer("/result/value").and_then(Value::as_bool) != Some(true) {
                            return Err((
                                WireStatus::InputErr,
                                format!("locator.{action_kind} did not change checked state"),
                            ));
                        }
                    }
                }

                Ok((
                    mux.current_event_seq(page_id) as u32,
                    json_bytes(&ready_val),
                ))
            }
            RequestOpcode::OpSubscribe => {
                let (page_id, _) = resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                let sub_id = args.get("subId").and_then(Value::as_u64).unwrap_or(1) as u32;
                let since_seq = args.get("sinceSeq").and_then(Value::as_u64).unwrap_or(0);

                let stop_flag = Arc::new(AtomicBool::new(false));
                {
                    let mut slots = port.slots.lock();
                    if let Some(sl) = slots.get_mut(&hdr.slot_id) {
                        sl.sub_stop.store(true, Ordering::Release);
                        sl.sub_id = Some(sub_id);
                        sl.sub_stop = Arc::clone(&stop_flag);
                    }
                }

                // Replay any events with `seq > since_seq` immediately before spawning live stream (`docs/04` §2.3)!
                let mut cursor = since_seq;
                for ev in mux.events_since(page_id, cursor) {
                    cursor = ev.seq;
                    port.push_completion(
                        FrameKind::SubscriptionEvent,
                        WireStatus::Ok,
                        sub_id,
                        hdr.slot_id,
                        hdr.slot_gen,
                        ev.seq as u32,
                        0,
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
                                port_sub.push_completion(
                                    FrameKind::SubscriptionEvent,
                                    WireStatus::Ok,
                                    sub_id,
                                    slot_id,
                                    slot_gen,
                                    ev.seq as u32,
                                    0,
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
                if let Some(sl) = port.slots.lock().get_mut(&hdr.slot_id)
                    && sl.slot_gen == hdr.slot_gen
                {
                    sl.sub_stop.store(true, Ordering::Release);
                    sl.sub_id = None;
                }
                Ok((0, Bytes::from_static(b"{\"unsubscribed\":true}")))
            }
            RequestOpcode::OpRouteRegister => {
                let (page_id, _) = resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                mux.set_page_route_enabled(page_id, true)
                    .await
                    .map_err(map_cdp_err)?;
                Ok((
                    mux.current_event_seq(page_id) as u32,
                    Bytes::from_static(b"{\"ok\":true}"),
                ))
            }
            RequestOpcode::OpRouteUnregister => {
                let (page_id, _) = resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                mux.set_page_route_enabled(page_id, false)
                    .await
                    .map_err(map_cdp_err)?;
                Ok((
                    mux.current_event_seq(page_id) as u32,
                    Bytes::from_static(b"{\"ok\":true}"),
                ))
            }
            RequestOpcode::OpRouteDecision => {
                let (page_id, _) = resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                if hdr.subcode == 2 {
                    // Fetch response body by networkId
                    let net_id = args
                        .get("networkId")
                        .and_then(Value::as_str)
                        .ok_or_else(|| (WireStatus::InputErr, "missing networkId".into()))?;
                    let body = mux
                        .get_response_body(page_id, net_id)
                        .await
                        .map_err(map_cdp_err)?;
                    return Ok((mux.current_event_seq(page_id) as u32, Bytes::from(body)));
                }
                let pause_id = args
                    .get("pauseId")
                    .and_then(Value::as_u64)
                    .ok_or_else(|| (WireStatus::InputErr, "missing pauseId".into()))?;
                let decision: RouteDecision =
                    serde_json::from_value(args.get("decision").cloned().unwrap_or(Value::Null))
                        .map_err(|e| {
                            (WireStatus::InputErr, format!("invalid RouteDecision: {e}"))
                        })?;
                mux.resolve_route(page_id, pause_id, decision)
                    .await
                    .map_err(map_cdp_err)?;
                Ok((
                    mux.current_event_seq(page_id) as u32,
                    Bytes::from_static(b"{\"ok\":true}"),
                ))
            }
            RequestOpcode::OpScreenshot => {
                let (page_id, _) = resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                let sid = mux.main_session_id(page_id).map_err(map_cdp_err)?;
                let res = mux
                    .transport()
                    .send_command(
                        Some(&sid),
                        "Page.captureScreenshot",
                        json!({ "format": "png" }),
                        Some(timeout_dur),
                    )
                    .await
                    .map_err(map_cdp_err)?;
                Ok((mux.current_event_seq(page_id) as u32, json_bytes(&res)))
            }
            RequestOpcode::OpCdpPassthrough => {
                let (page_id, _) = resolve_page(port, hdr.slot_id, hdr.slot_gen)?;
                let sid = mux.main_session_id(page_id).map_err(map_cdp_err)?;
                let method = args
                    .get("method")
                    .and_then(Value::as_str)
                    .ok_or_else(|| (WireStatus::InputErr, "missing CDP method".into()))?;
                let params = args.get("params").cloned().unwrap_or_else(|| json!({}));
                let use_root = args.get("root").and_then(Value::as_bool).unwrap_or(false);
                let res = mux
                    .transport()
                    .send_command(
                        (!use_root).then_some(sid.as_str()),
                        method,
                        params,
                        Some(timeout_dur),
                    )
                    .await
                    .map_err(map_cdp_err)?;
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
                let still_pending = owner
                    .port
                    .inbox
                    .lock()
                    .in_flight
                    .contains_key(&owner.req_id);
                if still_pending {
                    let elapsed_us = owner
                        .submitted_at
                        .elapsed()
                        .as_micros()
                        .min(u32::MAX as u128) as u32;
                    owner.port.push_completion(
                        FrameKind::CommandResult,
                        WireStatus::InternalPanic,
                        owner.req_id,
                        owner.slot_id,
                        owner.slot_gen,
                        0,
                        elapsed_us,
                        Bytes::from_static(b"{\"error\":\"task exited without settling request\"}"),
                    );
                }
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
                owner.port.push_completion(
                    FrameKind::CommandResult,
                    status,
                    owner.req_id,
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

fn map_cdp_err(err: CdpError) -> (WireStatus, String) {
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
// C-ABI FFI Entrypoints (`catch_unwind`-sealed, synchronous byte copy)
// ============================================================================

/// Initializes a new Playweft `Engine` instance.
///
/// # Safety
/// If `cfg_ptr` is non-null and `cfg_len > 0`, `cfg_ptr` must point to `cfg_len` readable bytes
/// that are not concurrently mutated during this synchronous call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pw_engine_init(cfg_ptr: *const u8, cfg_len: usize) -> i64 {
    catch_unwind(AssertUnwindSafe(|| {
        let cfg = if cfg_ptr.is_null() || cfg_len == 0 {
            EngineConfig::default()
        } else {
            let raw = unsafe { slice::from_raw_parts(cfg_ptr, cfg_len) };
            match serde_json::from_slice::<EngineConfig>(raw) {
                Ok(c) => c,
                Err(_) => return ERR_INVALID_ARG as i64,
            }
        };
        match Engine::init(cfg) {
            Ok(eng) => eng.id as i64,
            Err(_) => ERR_INVALID_ARG as i64,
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
        port.notify_read_fd.as_raw_fd()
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
        // SAFETY: `notify_read_fd` is a valid open socket descriptor owned by `Arc<OwnedFd>`.
        let dup_fd = unsafe { libc::dup(port.notify_read_fd.as_raw_fd()) };
        if dup_fd >= 0 {
            unsafe {
                let fd_flags = libc::fcntl(dup_fd, libc::F_GETFD);
                if fd_flags >= 0 {
                    let _ = libc::fcntl(dup_fd, libc::F_SETFD, fd_flags | libc::FD_CLOEXEC);
                }
                let fl_flags = libc::fcntl(dup_fd, libc::F_GETFL);
                if fl_flags >= 0 {
                    let _ = libc::fcntl(dup_fd, libc::F_SETFL, fl_flags | libc::O_NONBLOCK);
                }
            }
        }
        dup_fd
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
        if frame_ptr.is_null() || frame_len < HEADER_LEN {
            return ERR_INVALID_ARG;
        }
        let Some(eng) = engine_registry().lock().get(&engine_id).cloned() else {
            return ERR_PORT_CLOSED;
        };
        let slice = unsafe { slice::from_raw_parts(frame_ptr, frame_len) };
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
        if dst_ptr.is_null() || dst_cap < HEADER_LEN {
            return ERR_INVALID_ARG;
        }
        let Some(eng) = engine_registry().lock().get(&engine_id).cloned() else {
            return isize::MIN;
        };
        let dst = unsafe { slice::from_raw_parts_mut(dst_ptr, dst_cap) };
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
        if dst_ptr.is_null() {
            return ERR_INVALID_ARG;
        }
        let Some(eng) = engine_registry().lock().get(&engine_id).cloned() else {
            return ERR_PORT_CLOSED;
        };
        let dst = unsafe { slice::from_raw_parts_mut(dst_ptr, dst_cap) };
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
        if src_ptr.is_null() || dst_ptr.is_null() || dst_cap < 2048 {
            return ERR_INVALID_ARG;
        }
        let src = unsafe { slice::from_raw_parts(src_ptr, src_len) };
        let Ok(frame) = serde_json::from_slice::<DiagnosticFrame>(src) else {
            return ERR_PROTOCOL;
        };
        let encoded = encode_failure_jsonl(frame);
        let bytes = encoded.as_bytes();
        let dst = unsafe { slice::from_raw_parts_mut(dst_ptr, dst_cap) };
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
}
