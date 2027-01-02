//! Single-browser multi-context CDP multiplexer, target capability matrix, and physical input (`docs/03`).
//!
//! Lock-ordering invariant (`P0-02`):
//! Map mutexes (`pages`, `session_to_page`, `target_to_page`, `context_to_pages`, `page_notifies`,
//! `wake_notifies`, `exec_contexts`, `warm_pool`) are leaf-scoped lookups/mutations that return
//! owned values (`u64`, `String`, `Arc<Mutex<PageState>>`, `Arc<Notify>`) and release their guard
//! immediately; no two mutexes in `CdpBrowserMux` (nor any map mutex + `PageState` mutex) are ever
//! held simultaneously.

use crate::pipe::{CdpError, CdpEvent, CdpPipeTransport, resolve_headless_shell_binary};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};
use tokio::sync::{Notify, OwnedSemaphorePermit, Semaphore, mpsc};

pub const ISOLATED_WORLD_NAME: &str = "__playweft_world__";
pub const WAKE_BINDING_NAME: &str = "__pw_wake";
const PAGE_EVENT_RING_CAP: usize = 4096;
const MAX_TRACKED_REQUESTS_PER_PAGE: usize = 512;
const DISPOSE_ACK_TIMEOUT: Duration = Duration::from_secs(3);
const PAUSE_DEADLINE: Duration = Duration::from_secs(30);
const FAST_RECYCLE_MAX_BYTES: u64 = 16_000_000;

static NEXT_MUX_CONN_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ContextLeaseOptions {
    pub viewport_width: Option<u32>,
    pub viewport_height: Option<u32>,
    pub device_scale_factor: Option<f64>,
    pub is_mobile: bool,
    pub has_touch: bool,
    pub user_agent: Option<String>,
    pub timezone_id: Option<String>,
    pub color_scheme: Option<String>,
    pub offline: bool,
    pub extra_http_headers: Option<HashMap<String, String>>,
    pub http_credentials: Option<(String, String)>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PageEventRecord {
    pub seq: u64,
    pub kind: String,
    pub data: Value,
}

#[derive(Debug, Clone)]
pub struct FulfilledBody {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum RouteDecision {
    Fulfill {
        status: u16,
        headers: HashMap<String, String>,
        body_b64: String,
    },
    Continue {
        url: Option<String>,
        method: Option<String>,
        headers: Option<HashMap<String, String>>,
        post_data_b64: Option<String>,
    },
    Abort {
        error_reason: Option<String>,
    },
}

#[derive(Debug, Clone, Copy)]
pub struct KeyDescriptor {
    pub key: &'static str,
    pub code: &'static str,
    pub vk: i32,
    pub text: &'static str,
}

#[derive(Debug, Clone)]
pub enum InputAction {
    Click { x: f64, y: f64, button: String },
    MousePressRelease { x: f64, y: f64, button: String },
    DblClick { x: f64, y: f64, button: String },
    MouseDblPressRelease { x: f64, y: f64, button: String },
    Tap { x: f64, y: f64 },
    Hover { x: f64, y: f64 },
    FillText { text: String },
    Press { key: String },
    TypeText { text: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ContextIdentityKey {
    conn_id: u64,
    browser_epoch: u64,
    session_id: String,
    execution_context_id: i64,
}

#[derive(Debug, Clone)]
struct ContextOrigin {
    page_id: u64,
    frame_id: String,
    is_isolated: bool,
}

/// RAII single-decision guarantee for `Fetch.requestPaused` (`docs/04` §3.2.2, `P1-10`, `R2-P1-10`).
/// State machine: `0 = Pending`, `1 = Committed`, `2 = Acknowledged`, `3 = Expired`, `4 = Failed`.
/// `Drop` aborts ONLY if `0 -> 3` (`Pending -> Expired`) succeeds, never emitting duplicate commands
/// once terminal delivery has been committed (`state == 1`)!
struct PausedRequestGuard {
    transport: Arc<CdpPipeTransport>,
    rt_handle: tokio::runtime::Handle,
    session_id: String,
    fetch_request_id: String,
    pub route_epoch: u64,
    pub network_id: Option<String>,
    pub logical_wire_id: Option<String>,
    pub url: String,
    pub state: AtomicU8,
}

impl Drop for PausedRequestGuard {
    fn drop(&mut self) {
        if self
            .state
            .compare_exchange(0, 3, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
            && !self.transport.is_closed()
        {
            let transport = Arc::clone(&self.transport);
            let sid = self.session_id.clone();
            let fid = self.fetch_request_id.clone();
            self.rt_handle.spawn(async move {
                let _ = transport
                    .send_command(
                        Some(&sid),
                        "Fetch.failRequest",
                        json!({
                            "requestId": fid,
                            "errorReason": "Aborted",
                        }),
                        Some(Duration::from_secs(2)),
                    )
                    .await;
            });
        }
    }
}

#[derive(Debug, Clone)]
struct RemoteHandleOrigin {
    page_id: u64,
    doc_generation: u64,
    session_id: String,
    frame_id: String,
}

struct NetworkTrack {
    session_id: String,
    url: String,
    is_main_document: bool,
    loader_id: Option<String>,
    hop_index: u32,
    provisional_fetch_hop: bool,
    request_emitted: bool,
    status: Option<u16>,
    headers: HashMap<String, String>,
    response_emitted: bool,
    finished_emitted: bool,
    failed_error: Option<String>,
}

struct PageState {
    browser_context_id: String,
    main_target_id: String,
    main_session_id: String,
    main_frame_id: String,
    sessions: HashSet<String>,
    initialized_sessions: HashSet<String>,
    isolated_contexts: HashMap<(String, String), i64>,
    injected_iso_contexts: HashSet<(String, i64)>,
    manual_iso_creations_inflight: u32,
    main_contexts: HashMap<(String, String), i64>,
    current_url: String,
    viewport_size: (u32, u32),
    viewport_dsf_bits: u64,
    viewport_mobile: bool,
    last_user_agent: Option<String>,
    last_timezone_id: Option<String>,
    last_color_scheme: Option<String>,
    bytes_loaded: u64,
    visited_origins: HashSet<String>,
    has_touch: bool,
    extra_headers_dirty: bool,
    media_dirty: bool,
    offline_dirty: bool,
    cdp_event_passthru: bool,
    non_recyclable_state: bool,
    route_enabled: bool,
    route_epoch: u64,
    http_credentials: Option<(String, String)>,
    auth_attempted: HashSet<String>,
    init_scripts: Vec<String>,
    current_loader_id: Option<String>,
    current_doc_dcl: bool,
    current_doc_load: bool,
    doc_generation: u64,
    dom_content_loaded_seq: u64,
    load_seq: u64,
    within_doc_nav_seq: u64,
    dcl_loaders: HashSet<String>,
    load_loaders: HashSet<String>,
    active_hop_by_cdp_id: HashMap<(String, String), u32>,
    inflight_requests: HashMap<(String, String), Instant>,
    last_network_activity: Instant,
    next_event_seq: u64,
    events: VecDeque<PageEventRecord>,
    network_tracks: HashMap<String, NetworkTrack>,
    completed_track_order: VecDeque<String>,
    fulfilled_bodies: HashMap<String, FulfilledBody>,
    fulfilled_bodies_order: VecDeque<String>,
    fulfilled_bodies_bytes: usize,
    paused_requests: HashMap<u64, Arc<PausedRequestGuard>>,
    next_pause_id: u64,
    recycle_count: u32,
    crashed: bool,
    closed: bool,
}

fn hop_wire_id(session_id: &str, cdp_net_id: &str, hop: u32) -> String {
    if hop == 0 {
        format!("{session_id}:{cdp_net_id}")
    } else {
        format!("{session_id}:{cdp_net_id}@h{hop}")
    }
}

fn parse_wire_net_id(wire_id: &str) -> (Option<&str>, &str) {
    let base = wire_id.split_once("@h").map(|(b, _)| b).unwrap_or(wire_id);
    match base.split_once(':') {
        Some((sid, raw)) => (Some(sid), raw),
        None => (None, base),
    }
}

struct ManualIsoCreationGuard(Arc<Mutex<PageState>>);

impl ManualIsoCreationGuard {
    fn enter(page: Arc<Mutex<PageState>>) -> Self {
        page.lock().manual_iso_creations_inflight += 1;
        Self(page)
    }
}

impl Drop for ManualIsoCreationGuard {
    fn drop(&mut self) {
        let mut g = self.0.lock();
        g.manual_iso_creations_inflight = g.manual_iso_creations_inflight.saturating_sub(1);
    }
}

impl PageState {
    fn push_event(&mut self, kind: &str, data: Value) -> u64 {
        let seq = self.next_event_seq;
        self.next_event_seq += 1;
        if self.events.len() >= PAGE_EVENT_RING_CAP {
            self.events.pop_front();
        }
        self.events.push_back(PageEventRecord {
            seq,
            kind: kind.to_string(),
            data,
        });
        seq
    }

    fn record_track_completed(&mut self, wire_id: &str) {
        self.completed_track_order.push_back(wire_id.to_string());
        while self.completed_track_order.len() > MAX_TRACKED_REQUESTS_PER_PAGE {
            if let Some(evicted) = self.completed_track_order.pop_front() {
                self.network_tracks.remove(&evicted);
                if let Some(removed) = self.fulfilled_bodies.remove(&evicted) {
                    self.fulfilled_bodies_bytes = self
                        .fulfilled_bodies_bytes
                        .saturating_sub(removed.body.len());
                    self.fulfilled_bodies_order.retain(|id| id != &evicted);
                }
            }
        }
    }

    fn insert_fulfilled_body(&mut self, wire_id: String, body: FulfilledBody) {
        const MAX_FULFILLED_BODIES_BYTES: usize = 32 * 1024 * 1024;
        if let Some(old) = self.fulfilled_bodies.remove(&wire_id) {
            self.fulfilled_bodies_bytes =
                self.fulfilled_bodies_bytes.saturating_sub(old.body.len());
        }
        let blen = body.body.len();
        if blen <= MAX_FULFILLED_BODIES_BYTES {
            while self.fulfilled_bodies_bytes.saturating_add(blen) > MAX_FULFILLED_BODIES_BYTES {
                if let Some(oldest) = self.fulfilled_bodies_order.pop_front() {
                    if let Some(removed) = self.fulfilled_bodies.remove(&oldest) {
                        self.fulfilled_bodies_bytes = self
                            .fulfilled_bodies_bytes
                            .saturating_sub(removed.body.len());
                    }
                } else {
                    break;
                }
            }
            self.fulfilled_bodies_bytes = self.fulfilled_bodies_bytes.saturating_add(blen);
            self.fulfilled_bodies_order.push_back(wire_id.clone());
            self.fulfilled_bodies.insert(wire_id, body);
        }
    }
}

/// Consolidated target-lifecycle inventory protected by a single short-lived mutex (`R5-P0-01` & `R6-P0-01`).
/// Eliminates ABBA lock inversions and reconciles provisional target IDs against exact `Target.createTarget`
/// responses so externally created popups are never misclassified as internal targets even if destroyed early.
#[derive(Default)]
struct TargetInventory {
    context_to_targets: HashMap<String, HashSet<String>>,
    target_to_context: HashMap<String, String>,
    internal_targets: HashSet<String>,
    creating_internal_targets: HashMap<String, usize>,
    provisional_targets: HashMap<String, HashSet<String>>,
    had_secondary_target: HashSet<String>,
    awaiting_target_destroy: HashSet<String>,
    destroyed_targets: HashSet<String>,
}

impl TargetInventory {
    fn begin_internal_creation(&mut self, bcid: &str) {
        *self
            .creating_internal_targets
            .entry(bcid.to_string())
            .or_insert(0) += 1;
    }

    fn reconcile_internal_target(&mut self, bcid: &str, tid: &str) {
        self.internal_targets.insert(tid.to_string());
        self.target_to_context
            .insert(tid.to_string(), bcid.to_string());
        self.context_to_targets
            .entry(bcid.to_string())
            .or_default()
            .insert(tid.to_string());
        if let Some(prov) = self.provisional_targets.get_mut(bcid) {
            prov.remove(tid);
            if prov.is_empty() {
                self.provisional_targets.remove(bcid);
            }
        }
    }

    fn end_internal_creation(&mut self, bcid: &str) {
        if let Some(cnt) = self.creating_internal_targets.get_mut(bcid) {
            *cnt = cnt.saturating_sub(1);
            if *cnt == 0 {
                self.creating_internal_targets.remove(bcid);
                // Any provisional target observed during creation that did NOT match an exact
                // `Target.createTarget` response is an external secondary target (even if already destroyed)!
                if let Some(unmatched) = self.provisional_targets.remove(bcid)
                    && !unmatched.is_empty()
                {
                    self.had_secondary_target.insert(bcid.to_string());
                }
            }
        }
    }

    fn on_target_created(&mut self, bcid: &str, tid: &str) -> bool {
        self.target_to_context
            .insert(tid.to_string(), bcid.to_string());
        self.context_to_targets
            .entry(bcid.to_string())
            .or_default()
            .insert(tid.to_string());
        if self.internal_targets.contains(tid) {
            return false;
        }
        if self
            .creating_internal_targets
            .get(bcid)
            .copied()
            .unwrap_or(0)
            > 0
        {
            // Hold as provisional until exact `Target.createTarget` reconciliation (`R6-P0-01`).
            self.provisional_targets
                .entry(bcid.to_string())
                .or_default()
                .insert(tid.to_string());
            false
        } else {
            self.had_secondary_target.insert(bcid.to_string());
            true
        }
    }

    fn on_target_destroyed(&mut self, tid: &str) -> bool {
        self.internal_targets.remove(tid);
        if let Some(bcid) = self.target_to_context.remove(tid)
            && let Some(set) = self.context_to_targets.get_mut(&bcid)
        {
            set.remove(tid);
        }
        // Deliberately do NOT remove `tid` from `provisional_targets`: an external popup that
        // self-closes before `end_internal_creation` MUST still be caught as unmatched (`R6-P0-01`).
        if self.awaiting_target_destroy.contains(tid) {
            self.destroyed_targets.insert(tid.to_string());
            true
        } else {
            false
        }
    }

    fn dispose_context(&mut self, bcid: &str) {
        self.had_secondary_target.remove(bcid);
        self.provisional_targets.remove(bcid);
        if let Some(tids) = self.context_to_targets.remove(bcid) {
            for tid in tids {
                self.target_to_context.remove(&tid);
                self.internal_targets.remove(&tid);
            }
        }
    }

    fn mark_non_recyclable(&mut self, bcid: &str) {
        self.had_secondary_target.insert(bcid.to_string());
    }

    fn has_unreconciled_or_secondary(&self, bcid: &str) -> bool {
        self.had_secondary_target.contains(bcid)
            || self
                .provisional_targets
                .get(bcid)
                .is_some_and(|s| !s.is_empty())
    }
}

struct WarmEntry {
    browser_context_id: String,
    page_id: u64,
}

struct CleanupTaskGuard(Arc<CdpBrowserMux>);

impl Drop for CleanupTaskGuard {
    fn drop(&mut self) {
        if self.0.cleanup_tasks.fetch_sub(1, Ordering::AcqRel) == 1 {
            self.0.cleanup_done.notify_waiters();
        }
    }
}

/// Cancellation-safe RAII lease rollback guard (`P1-05`, `R2-P1-03`):
/// if `lease_context` fails or its future is cancelled/dropped mid-await, releases the context.
struct LeaseRollbackGuard {
    mux: Arc<CdpBrowserMux>,
    ctx_id: Option<String>,
}

impl LeaseRollbackGuard {
    fn disarm(&mut self) {
        self.ctx_id = None;
    }
}

impl Drop for LeaseRollbackGuard {
    fn drop(&mut self) {
        if let Some(cid) = self.ctx_id.take() {
            let mux = Arc::clone(&self.mux);
            self.mux.spawn_tracked_cleanup(async move {
                let _ = mux.release_context(&cid).await;
            });
        }
    }
}

/// Cancellation-safe RAII guard installed immediately after `Target.createBrowserContext` (`R2-P1-03`):
/// if `create_page_in_context` fails or its future is cancelled mid-await, disposes the browser context
/// inside a tracked cleanup task before releasing `created_permit`.
struct RawContextCreationGuard {
    mux: Arc<CdpBrowserMux>,
    pending: Option<(String, OwnedSemaphorePermit)>,
}

impl RawContextCreationGuard {
    fn disarm(&mut self) -> Option<(String, OwnedSemaphorePermit)> {
        self.pending.take()
    }
}

impl Drop for RawContextCreationGuard {
    fn drop(&mut self) {
        if let Some((ctx_id, permit)) = self.pending.take() {
            let mux = Arc::clone(&self.mux);
            self.mux.spawn_tracked_cleanup(async move {
                let res = mux
                    .transport
                    .send_command(
                        None,
                        "Target.disposeBrowserContext",
                        json!({ "browserContextId": ctx_id }),
                        Some(DISPOSE_ACK_TIMEOUT),
                    )
                    .await;
                if matches!(res, Err(CdpError::CommandTimeout { .. })) {
                    mux.draining_unhealthy.store(true, Ordering::Release);
                }
                drop(permit);
                mux.warm_notify.notify_waiters();
            });
        }
    }
}

pub const MAIN_WORLD_RAF_TRACKER: &str = r#"(() => {
  const origRaf = window.requestAnimationFrame;
  const origCaf = window.cancelAnimationFrame;
  if (typeof origRaf !== "function") return;
  let seq = 0;
  const active = new Set();
  const idToTok = new Map();
  const wrappedRaf = function requestAnimationFrame(cb) {
    const tok = ++seq;
    active.add(tok);
    const id = origRaf.call(window, function(ts) {
      active.delete(tok);
      idToTok.delete(id);
      return cb.call(this, ts);
    });
    if (active.has(tok)) idToTok.set(id, tok);
    return id;
  };
  window.requestAnimationFrame = wrappedRaf;
  if (typeof origCaf === "function") {
    window.cancelAnimationFrame = function cancelAnimationFrame(id) {
      const tok = idToTok.get(id);
      if (tok !== undefined) {
        idToTok.delete(id);
        active.delete(tok);
      }
      return origCaf.call(window, id);
    };
  }
  window.addEventListener("__pw_raf_active_7f9a__", (ev) => {
    ev.stopImmediatePropagation();
    if (active.size > 0) ev.preventDefault();
  }, true);
})();"#;

#[derive(Default)]
struct TtfbTracker {
    total_samples: usize,
    baseline_samples: Vec<f64>,
    base_p25_ms: Option<f64>,
    window_samples: Vec<f64>,
}

impl TtfbTracker {
    fn record(&mut self, ttfb_ms: f64) {
        if !ttfb_ms.is_finite() || ttfb_ms <= 0.0 {
            return;
        }
        self.total_samples = self.total_samples.saturating_add(1);
        if self.base_p25_ms.is_none() {
            self.baseline_samples.push(ttfb_ms);
            if self.baseline_samples.len() >= 8 {
                let mut sorted = self.baseline_samples.clone();
                sorted.sort_by(|a, b| a.total_cmp(b));
                let idx = sorted.len() / 4;
                self.base_p25_ms = Some(sorted[idx].max(0.25));
            }
        }
        if self.window_samples.len() < 256 {
            self.window_samples.push(ttfb_ms);
        }
    }

    fn take_window(&mut self) -> Option<(usize, f64, Vec<f64>)> {
        if self.window_samples.is_empty() && self.total_samples == 0 {
            return None;
        }
        let samples = std::mem::take(&mut self.window_samples);
        let base = self.base_p25_ms.unwrap_or(1.0);
        Some((self.total_samples, base, samples))
    }
}

/// Multiplexes multiple isolated `BrowserContext`s and `Page`s over one `chromium_headless_shell` pipe.
pub struct CdpBrowserMux {
    conn_id: u64,
    browser_epoch: Arc<AtomicU64>,
    draining_unhealthy: AtomicBool,
    transport: Arc<CdpPipeTransport>,
    rt_handle: tokio::runtime::Handle,
    microkernel_source: String,
    next_page_id: AtomicU64,
    pages: Mutex<HashMap<u64, Arc<Mutex<PageState>>>>,
    page_notifies: Mutex<HashMap<u64, Arc<Notify>>>,
    wake_notifies: Mutex<HashMap<u64, Arc<Notify>>>,
    session_to_page: Mutex<HashMap<String, u64>>,
    closing_sessions: Mutex<HashSet<String>>,
    target_to_page: Mutex<HashMap<String, u64>>,
    context_to_pages: Mutex<HashMap<String, Vec<u64>>>,
    target_inventory: Mutex<TargetInventory>,
    target_destroyed_notify: Notify,
    exec_contexts: Mutex<HashMap<ContextIdentityKey, ContextOrigin>>,
    remote_objects: Mutex<HashMap<(u64, String), RemoteHandleOrigin>>,
    download_to_page: Mutex<HashMap<String, u64>>,
    warm_pool: Mutex<VecDeque<WarmEntry>>,
    warm_notify: Notify,
    slot_semaphore: Arc<Semaphore>,
    created_semaphore: Arc<Semaphore>,
    active_permits: Mutex<HashMap<String, OwnedSemaphorePermit>>,
    created_permits: Mutex<HashMap<String, OwnedSemaphorePermit>>,
    current_active_leases: AtomicUsize,
    peak_active_leases: AtomicUsize,
    cleanup_tasks: AtomicUsize,
    cleanup_done: Notify,
    last_cdp_rtt_us: AtomicU64,
    ttfb_tracker: Mutex<TtfbTracker>,
    renderer_limit: usize,
    created_capacity: usize,
    warm_target: usize,
    replenishing: AtomicBool,
}

impl CdpBrowserMux {
    pub async fn launch(
        executable: Option<PathBuf>,
        renderer_limit: usize,
        warm_target: usize,
        microkernel_source: String,
    ) -> Result<Arc<Self>, CdpError> {
        let r_lim = renderer_limit.max(1);
        Self::launch_with_reserve(executable, r_lim, r_lim, warm_target, microkernel_source).await
    }

    pub async fn launch_with_reserve(
        executable: Option<PathBuf>,
        renderer_limit: usize,
        max_created_contexts: usize,
        warm_target: usize,
        microkernel_source: String,
    ) -> Result<Arc<Self>, CdpError> {
        let bin = match executable {
            Some(p) => p,
            None => resolve_headless_shell_binary()?,
        };
        let browser_epoch = Arc::new(AtomicU64::new(1));
        let (ev_tx, ev_rx) = mpsc::unbounded_channel();
        let lease_capacity = renderer_limit.max(1);
        let created_capacity = max_created_contexts.max(lease_capacity).min(lease_capacity);
        let effective_warm_target = if warm_target == 0 {
            0
        } else {
            warm_target.min(created_capacity)
        };
        let args = CdpPipeTransport::default_chromium_args(created_capacity);
        let transport = CdpPipeTransport::spawn(&bin, &args, Arc::clone(&browser_epoch), ev_tx)?;

        let mux = Arc::new(Self {
            conn_id: NEXT_MUX_CONN_ID.fetch_add(1, Ordering::Relaxed),
            browser_epoch,
            draining_unhealthy: AtomicBool::new(false),
            transport,
            rt_handle: tokio::runtime::Handle::current(),
            microkernel_source,
            next_page_id: AtomicU64::new(1),
            pages: Mutex::new(HashMap::new()),
            page_notifies: Mutex::new(HashMap::new()),
            wake_notifies: Mutex::new(HashMap::new()),
            session_to_page: Mutex::new(HashMap::new()),
            closing_sessions: Mutex::new(HashSet::new()),
            target_to_page: Mutex::new(HashMap::new()),
            context_to_pages: Mutex::new(HashMap::new()),
            target_inventory: Mutex::new(TargetInventory::default()),
            target_destroyed_notify: Notify::new(),
            exec_contexts: Mutex::new(HashMap::new()),
            remote_objects: Mutex::new(HashMap::new()),
            download_to_page: Mutex::new(HashMap::new()),
            warm_pool: Mutex::new(VecDeque::new()),
            warm_notify: Notify::new(),
            slot_semaphore: Arc::new(Semaphore::new(lease_capacity)),
            created_semaphore: Arc::new(Semaphore::new(created_capacity)),
            active_permits: Mutex::new(HashMap::new()),
            created_permits: Mutex::new(HashMap::new()),
            current_active_leases: AtomicUsize::new(0),
            peak_active_leases: AtomicUsize::new(0),
            cleanup_tasks: AtomicUsize::new(0),
            cleanup_done: Notify::new(),
            last_cdp_rtt_us: AtomicU64::new(1000),
            ttfb_tracker: Mutex::new(TtfbTracker::default()),
            renderer_limit: lease_capacity,
            created_capacity,
            warm_target: effective_warm_target,
            replenishing: AtomicBool::new(false),
        });

        let mux_events = Arc::clone(&mux);
        tokio::spawn(async move {
            mux_events.event_loop(ev_rx).await;
        });

        // Discover all targets (including independently opened popups) so `release_context`
        // tracks and verifies destruction of every target in a BrowserContext (`R3-P0-01`)!
        mux.transport
            .send_command(
                None,
                "Target.setDiscoverTargets",
                json!({ "discover": true }),
                Some(Duration::from_secs(3)),
            )
            .await?;

        mux.replenish_warm_pool().await;
        Ok(mux)
    }

    pub fn created_capacity(&self) -> usize {
        self.created_capacity
    }

    pub fn conn_id(&self) -> u64 {
        self.conn_id
    }

    pub fn current_epoch(&self) -> u64 {
        self.browser_epoch.load(Ordering::Acquire)
    }

    pub fn is_healthy(&self) -> bool {
        !self.transport.is_closed() && !self.draining_unhealthy.load(Ordering::Acquire)
    }

    pub fn take_ttfb_telemetry(&self) -> Option<(usize, f64, Vec<f64>)> {
        self.ttfb_tracker.lock().take_window()
    }

    fn get_page(&self, page_id: u64) -> Option<Arc<Mutex<PageState>>> {
        self.pages.lock().get(&page_id).cloned()
    }

    fn lookup_session_page(&self, sid: &str) -> Option<u64> {
        self.session_to_page.lock().get(sid).copied()
    }

    fn notify_page(&self, page_id: u64) {
        let n = { self.page_notifies.lock().get(&page_id).cloned() };
        if let Some(n) = n {
            n.notify_waiters();
        }
    }

    fn notify_wake(&self, page_id: u64) {
        let n = { self.wake_notifies.lock().get(&page_id).cloned() };
        if let Some(n) = n {
            n.notify_waiters();
        }
    }

    pub fn child_pid(&self) -> Option<u32> {
        self.transport.child_pid()
    }

    pub fn peak_active_leases(&self) -> usize {
        self.peak_active_leases.load(Ordering::Acquire)
    }

    pub fn current_active_leases(&self) -> usize {
        self.current_active_leases.load(Ordering::Acquire)
    }

    pub fn renderer_limit(&self) -> usize {
        self.renderer_limit
    }

    pub fn reset_peak_active_leases(&self) {
        let cur = self.current_active_leases.load(Ordering::Acquire);
        self.peak_active_leases.store(cur, Ordering::Release);
    }

    pub fn last_cdp_rtt_ms(&self) -> f64 {
        (self.last_cdp_rtt_us.load(Ordering::Acquire) as f64) / 1000.0
    }

    pub fn max_inflight_req_age_ms(&self) -> u64 {
        let now = Instant::now();
        let pages: Vec<Arc<Mutex<PageState>>> = { self.pages.lock().values().cloned().collect() };
        let mut max_ms = 0u64;
        for p in pages {
            let g = p.lock();
            for started in g.inflight_requests.values() {
                let age = now.saturating_duration_since(*started).as_millis() as u64;
                if age > max_ms {
                    max_ms = age;
                }
            }
        }
        max_ms
    }

    pub async fn ping_heartbeat(&self, timeout: Duration) -> bool {
        let t0 = Instant::now();
        match self
            .transport
            .send_command(None, "Browser.getVersion", json!({}), Some(timeout))
            .await
        {
            Ok(_) => {
                self.last_cdp_rtt_us
                    .store(t0.elapsed().as_micros() as u64, Ordering::Release);
                true
            }
            Err(_) => false,
        }
    }

    pub fn spawn_tracked_cleanup<F>(self: &Arc<Self>, fut: F)
    where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        self.cleanup_tasks.fetch_add(1, Ordering::AcqRel);
        let guard = CleanupTaskGuard(Arc::clone(self));
        let handle = self.rt_handle.clone();
        handle.spawn(async move {
            let _keep = guard;
            fut.await;
        });
    }

    pub async fn await_cleanup_tasks(&self, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        loop {
            let notified = self.cleanup_done.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.cleanup_tasks.load(Ordering::Acquire) == 0 {
                break;
            }
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            let _ = tokio::time::timeout(deadline - now, notified).await;
        }
    }

    pub fn shutdown(&self) {
        self.pages.lock().clear();
        self.remote_objects.lock().clear();
        *self.target_inventory.lock() = TargetInventory::default();
        self.warm_pool.lock().clear();
        self.active_permits.lock().clear();
        self.created_permits.lock().clear();
        self.warm_notify.notify_waiters();
        self.target_destroyed_notify.notify_waiters();
        self.cleanup_done.notify_waiters();
        self.transport.shutdown();
    }

    /// Executes `Target.createBrowserContext` + `create_page_in_context` inside an engine-tracked
    /// transaction task independent of the caller's future (`R3-P1-04` & `R4-P1-03`).
    /// Sends an owning RAII `CreatedContextGuard` through the oneshot so even if the receiver
    /// future is cancelled AFTER `tx.send()` succeeds and before polling `rx`, `Drop` still
    /// cleans up and disposes the unclaimed context and permits!
    async fn create_raw_context_and_page(
        self: &Arc<Self>,
        created_permit: OwnedSemaphorePermit,
    ) -> Result<WarmEntry, CdpError> {
        struct CreatedContextGuard {
            mux: Arc<CdpBrowserMux>,
            entry: Option<WarmEntry>,
        }
        impl Drop for CreatedContextGuard {
            fn drop(&mut self) {
                if let Some(entry) = self.entry.take() {
                    let mux = Arc::clone(&self.mux);
                    self.mux.spawn_tracked_cleanup(async move {
                        mux.cleanup_partial_page_registration(
                            entry.page_id,
                            &entry.browser_context_id,
                            None,
                        );
                        let _ = mux
                            .dispose_context_internal(&entry.browser_context_id)
                            .await;
                    });
                }
            }
        }

        let mux = Arc::clone(self);
        let (tx, rx) = tokio::sync::oneshot::channel::<Result<CreatedContextGuard, CdpError>>();
        self.cleanup_tasks.fetch_add(1, Ordering::AcqRel);
        self.rt_handle.spawn(async move {
            struct TaskDone<'a>(&'a CdpBrowserMux);
            impl Drop for TaskDone<'_> {
                fn drop(&mut self) {
                    if self.0.cleanup_tasks.fetch_sub(1, Ordering::AcqRel) == 1 {
                        self.0.cleanup_done.notify_waiters();
                    }
                }
            }
            let _done = TaskDone(&mux);

            let res: Result<(WarmEntry, OwnedSemaphorePermit), CdpError> = async {
                let t0 = Instant::now();
                let ctx_res = mux
                    .transport
                    .send_command(
                        None,
                        "Target.createBrowserContext",
                        json!({ "disposeOnDetach": true }),
                        Some(Duration::from_secs(5)),
                    )
                    .await?;
                mux.last_cdp_rtt_us
                    .store(t0.elapsed().as_micros() as u64, Ordering::Release);
                let browser_context_id = ctx_res
                    .get("browserContextId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| CdpError::InvalidInput("missing browserContextId".into()))?
                    .to_string();

                let mut guard = RawContextCreationGuard {
                    mux: Arc::clone(&mux),
                    pending: Some((browser_context_id.clone(), created_permit)),
                };

                let page_id = mux.create_page_in_context(&browser_context_id).await?;
                let (cid, permit) = guard.disarm().ok_or(CdpError::ConnectionClosed)?;
                Ok((
                    WarmEntry {
                        browser_context_id: cid,
                        page_id,
                    },
                    permit,
                ))
            }
            .await;

            match res {
                Ok((entry, permit)) => {
                    let cid = entry.browser_context_id.clone();
                    mux.created_permits.lock().insert(cid, permit);
                    let owning_guard = CreatedContextGuard {
                        mux: Arc::clone(&mux),
                        entry: Some(entry),
                    };
                    // If `tx.send` fails OR if the receiver drops `owning_guard` unpolled,
                    // `CreatedContextGuard::drop` disposes the unclaimed context and permits!
                    let _ = tx.send(Ok(owning_guard));
                }
                Err(e) => {
                    let _ = tx.send(Err(e));
                }
            }
        });
        let mut guard = rx.await.map_err(|_| CdpError::ConnectionClosed)??;
        guard.entry.take().ok_or(CdpError::ConnectionClosed)
    }

    fn cleanup_partial_page_registration(
        &self,
        page_id: u64,
        browser_context_id: &str,
        fallback_target_id: Option<&str>,
    ) {
        if let Some(tid) = fallback_target_id {
            self.target_to_page.lock().remove(tid);
            let mut inv = self.target_inventory.lock();
            inv.target_to_context.remove(tid);
            inv.internal_targets.remove(tid);
            if let Some(set) = inv.context_to_targets.get_mut(browser_context_id) {
                set.remove(tid);
            }
        }
        if let Some(p) = { self.pages.lock().remove(&page_id) } {
            let (tid, sessions) = {
                let mut g = p.lock();
                g.closed = true;
                (
                    g.main_target_id.clone(),
                    g.sessions.iter().cloned().collect::<Vec<_>>(),
                )
            };
            self.target_to_page.lock().remove(&tid);
            {
                let mut inv = self.target_inventory.lock();
                inv.target_to_context.remove(&tid);
                inv.internal_targets.remove(&tid);
                if let Some(set) = inv.context_to_targets.get_mut(browser_context_id) {
                    set.remove(&tid);
                }
            }
            let mut s2p = self.session_to_page.lock();
            for s in &sessions {
                s2p.remove(s);
            }
            self.exec_contexts
                .lock()
                .retain(|k, _| !sessions.contains(&k.session_id));
            self.remote_objects
                .lock()
                .retain(|(pid, _), _| *pid != page_id);
        }
        if let Some(v) = self.context_to_pages.lock().get_mut(browser_context_id) {
            v.retain(|&p| p != page_id);
        }
        if let Some(n) = { self.page_notifies.lock().remove(&page_id) } {
            n.notify_waiters();
        }
        if let Some(n) = { self.wake_notifies.lock().remove(&page_id) } {
            n.notify_waiters();
        }
    }

    async fn create_unattached_page_target(
        &self,
        browser_context_id: &str,
    ) -> Result<(u64, String), CdpError> {
        let page_id = self.next_page_id.fetch_add(1, Ordering::Relaxed);
        let notify = Arc::new(Notify::new());
        let wake_notify = Arc::new(Notify::new());
        self.page_notifies
            .lock()
            .insert(page_id, Arc::clone(&notify));
        self.wake_notifies
            .lock()
            .insert(page_id, Arc::clone(&wake_notify));

        let init_res: Result<String, CdpError> = async {
            struct InternalCreateGuard<'a>(&'a CdpBrowserMux, String);
            impl Drop for InternalCreateGuard<'_> {
                fn drop(&mut self) {
                    self.0
                        .target_inventory
                        .lock()
                        .end_internal_creation(&self.1);
                }
            }
            self.target_inventory
                .lock()
                .begin_internal_creation(browser_context_id);
            let _create_guard = InternalCreateGuard(self, browser_context_id.to_string());
            let create_res = self
                .transport
                .send_command(
                    None,
                    "Target.createTarget",
                    json!({
                        "url": "about:blank",
                        "browserContextId": browser_context_id,
                    }),
                    Some(Duration::from_secs(5)),
                )
                .await?;
            let target_id = create_res
                .get("targetId")
                .and_then(Value::as_str)
                .ok_or_else(|| CdpError::InvalidInput("missing targetId".into()))?
                .to_string();

            self.target_inventory
                .lock()
                .reconcile_internal_target(browser_context_id, &target_id);
            Ok(target_id)
        }
        .await;

        match init_res {
            Ok(target_id) => Ok((page_id, target_id)),
            Err(err) => {
                self.cleanup_partial_page_registration(page_id, browser_context_id, None);
                Err(err)
            }
        }
    }

    async fn attach_page_target_only(
        &self,
        browser_context_id: &str,
        page_id: u64,
        target_id: &str,
    ) -> Result<String, CdpError> {
        let session_id = {
            let existing = self
                .get_page(page_id)
                .map(|p| p.lock().main_session_id.clone());
            if let Some(sid) = existing
                && !sid.is_empty()
            {
                sid
            } else {
                {
                    self.target_to_page
                        .lock()
                        .insert(target_id.to_string(), page_id);
                }
                let attach_res = self
                    .transport
                    .send_command(
                        None,
                        "Target.attachToTarget",
                        json!({
                            "targetId": target_id,
                            "flatten": true,
                        }),
                        Some(Duration::from_secs(5)),
                    )
                    .await?;
                attach_res
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| CdpError::InvalidInput("missing sessionId".into()))?
                    .to_string()
            }
        };

        let page_state = Arc::new(Mutex::new(PageState {
            browser_context_id: browser_context_id.to_string(),
            main_target_id: target_id.to_string(),
            main_session_id: session_id.clone(),
            main_frame_id: target_id.to_string(),
            sessions: HashSet::from([session_id.clone()]),
            initialized_sessions: HashSet::new(),
            isolated_contexts: HashMap::new(),
            injected_iso_contexts: HashSet::new(),
            manual_iso_creations_inflight: 0,
            main_contexts: HashMap::new(),
            current_url: "about:blank".to_string(),
            viewport_size: (1280, 720),
            viewport_dsf_bits: 1.0_f64.to_bits(),
            viewport_mobile: false,
            last_user_agent: None,
            last_timezone_id: None,
            last_color_scheme: None,
            bytes_loaded: 0,
            visited_origins: HashSet::new(),
            has_touch: false,
            extra_headers_dirty: false,
            media_dirty: false,
            offline_dirty: false,
            cdp_event_passthru: false,
            non_recyclable_state: false,
            route_enabled: false,
            route_epoch: 0,
            http_credentials: None,
            auth_attempted: HashSet::new(),
            init_scripts: Vec::new(),
            current_loader_id: None,
            current_doc_dcl: true,
            current_doc_load: true,
            doc_generation: 1,
            dom_content_loaded_seq: 1,
            load_seq: 1,
            within_doc_nav_seq: 0,
            dcl_loaders: HashSet::new(),
            load_loaders: HashSet::new(),
            active_hop_by_cdp_id: HashMap::new(),
            inflight_requests: HashMap::new(),
            last_network_activity: Instant::now(),
            next_event_seq: 1,
            events: VecDeque::with_capacity(64),
            network_tracks: HashMap::new(),
            completed_track_order: VecDeque::new(),
            fulfilled_bodies: HashMap::new(),
            fulfilled_bodies_order: VecDeque::new(),
            fulfilled_bodies_bytes: 0,
            paused_requests: HashMap::new(),
            next_pause_id: 1,
            recycle_count: 0,
            crashed: false,
            closed: false,
        }));

        self.pages.lock().insert(page_id, Arc::clone(&page_state));
        self.page_notifies
            .lock()
            .entry(page_id)
            .or_insert_with(|| Arc::new(Notify::new()));
        self.wake_notifies
            .lock()
            .entry(page_id)
            .or_insert_with(|| Arc::new(Notify::new()));
        self.session_to_page
            .lock()
            .insert(session_id.clone(), page_id);
        self.context_to_pages
            .lock()
            .entry(browser_context_id.to_string())
            .or_default()
            .push(page_id);

        Ok(session_id)
    }

    async fn attach_and_init_page_target(
        &self,
        browser_context_id: &str,
        page_id: u64,
        target_id: String,
    ) -> Result<u64, CdpError> {
        let init_res: Result<u64, CdpError> = async {
            let session_id = self
                .attach_page_target_only(browser_context_id, page_id, &target_id)
                .await?;
            self.initialize_target_session(
                &session_id,
                "page",
                Some(&target_id),
                Some(page_id),
                false,
            )
            .await?;
            Ok(page_id)
        }
        .await;

        if init_res.is_err() {
            self.cleanup_partial_page_registration(page_id, browser_context_id, Some(&target_id));
        }
        init_res
    }

    pub async fn create_page_in_context(&self, browser_context_id: &str) -> Result<u64, CdpError> {
        let (page_id, target_id) = self
            .create_unattached_page_target(browser_context_id)
            .await?;
        self.attach_and_init_page_target(browser_context_id, page_id, target_id)
            .await
    }

    pub async fn create_secondary_page_in_context(
        &self,
        browser_context_id: &str,
    ) -> Result<u64, CdpError> {
        self.target_inventory
            .lock()
            .mark_non_recyclable(browser_context_id);
        self.create_page_in_context(browser_context_id).await
    }

    pub fn current_page_url(&self, page_id: u64) -> String {
        self.get_page(page_id)
            .map(|p| p.lock().current_url.clone())
            .unwrap_or_else(|| "about:blank".to_string())
    }

    async fn attach_popup_target(
        self: &Arc<Self>,
        opener_pid: u64,
        popup_page_id: u64,
        bcid: String,
        target_id: String,
        initial_url: String,
    ) {
        if self
            .attach_and_init_page_target(&bcid, popup_page_id, target_id.clone())
            .await
            .is_err()
        {
            self.target_to_page.lock().remove(&target_id);
            return;
        }
        let mut live_url = initial_url;
        if let Ok(sid) = self.main_session_id(popup_page_id)
            && let Ok(tree) = self
                .transport
                .send_command(
                    Some(&sid),
                    "Page.getFrameTree",
                    json!({}),
                    Some(Duration::from_secs(2)),
                )
                .await
            && let Some(u) = tree.pointer("/frameTree/frame/url").and_then(Value::as_str)
            && !u.is_empty()
        {
            live_url = u.to_string();
        }
        if let Some(p) = self.get_page(popup_page_id) {
            let mut g = p.lock();
            if !live_url.is_empty() && g.current_url == "about:blank" {
                g.current_url = live_url.clone();
            } else {
                live_url = g.current_url.clone();
            }
            g.non_recyclable_state = true;
        }
        if let Some(opener) = self.get_page(opener_pid) {
            opener.lock().push_event(
                "popup",
                json!({
                    "pageId": popup_page_id,
                    "targetId": target_id,
                    "url": live_url,
                }),
            );
        }
        self.notify_page(opener_pid);
    }

    pub async fn close_secondary_page(self: &Arc<Self>, page_id: u64) -> Result<(), CdpError> {
        let removed = { self.pages.lock().remove(&page_id) };
        let Some(page) = removed else {
            return Ok(());
        };
        let (bcid, target_id, sessions) = {
            let mut g = page.lock();
            g.closed = true;
            g.paused_requests.clear();
            (
                g.browser_context_id.clone(),
                g.main_target_id.clone(),
                g.sessions.iter().cloned().collect::<Vec<_>>(),
            )
        };
        {
            if let Some(list) = self.context_to_pages.lock().get_mut(&bcid) {
                list.retain(|&id| id != page_id);
            }
        }
        {
            self.download_to_page.lock().retain(|_, p| *p != page_id);
        }
        {
            self.target_to_page.lock().remove(&target_id);
        }
        {
            let mut s2p = self.session_to_page.lock();
            for s in &sessions {
                s2p.remove(s);
            }
        }
        {
            let mut ec = self.exec_contexts.lock();
            ec.retain(|k, _| !sessions.contains(&k.session_id));
        }
        {
            let mut ro = self.remote_objects.lock();
            ro.retain(|(p, _), o| *p != page_id && !sessions.contains(&o.session_id));
        }
        if let Some(n) = self.page_notifies.lock().remove(&page_id) {
            n.notify_waiters();
        }
        if let Some(n) = self.wake_notifies.lock().remove(&page_id) {
            n.notify_waiters();
        }
        if !target_id.is_empty() && self.is_healthy() {
            let _ = self
                .transport
                .send_command(
                    None,
                    "Target.closeTarget",
                    json!({ "targetId": target_id }),
                    Some(Duration::from_secs(2)),
                )
                .await;
        }
        Ok(())
    }

    /// Initializes an attached CDP target strictly by `target_type` (`docs/03` §1.2),
    /// validating all mandatory domain capabilities (`P1-08`) and calling
    /// `Runtime.runIfWaitingForDebugger` whenever `waiting_for_debugger` is set.
    async fn initialize_target_session(
        &self,
        session_id: &str,
        target_type: &str,
        frame_or_target_id: Option<&str>,
        owner_page_id: Option<u64>,
        waiting_for_debugger: bool,
    ) -> Result<(), CdpError> {
        let timeout = Some(Duration::from_secs(5));
        let init_res: Result<(), CdpError> = async {
            match target_type {
                "page" | "iframe" => {
                    let f_page = self.transport.send_command(
                        Some(session_id),
                        "Page.enable",
                        json!({}),
                        timeout,
                    );
                    let f_life = self.transport.send_command(
                        Some(session_id),
                        "Page.setLifecycleEventsEnabled",
                        json!({ "enabled": true }),
                        timeout,
                    );
                    let f_rt = self.transport.send_command(
                        Some(session_id),
                        "Runtime.enable",
                        json!({}),
                        timeout,
                    );
                    let f_net = self.transport.send_command(
                        Some(session_id),
                        "Network.enable",
                        json!({
                            "maxTotalBufferSize": 40_000_000,
                            "maxResourceBufferSize": 15_000_000,
                        }),
                        timeout,
                    );
                    let f_bind = self.transport.send_command(
                        Some(session_id),
                        "Runtime.addBinding",
                        json!({
                            "name": WAKE_BINDING_NAME,
                            "executionContextName": ISOLATED_WORLD_NAME,
                        }),
                        timeout,
                    );
                    let f_auto = self.transport.send_command(
                        Some(session_id),
                        "Target.setAutoAttach",
                        json!({
                            "autoAttach": true,
                            "waitForDebuggerOnStart": false,
                            "flatten": true,
                        }),
                        timeout,
                    );
                    let f_vp = async {
                        if target_type == "page" {
                            self.transport
                                .send_command(
                                    Some(session_id),
                                    "Emulation.setFocusEmulationEnabled",
                                    json!({ "enabled": true }),
                                    timeout,
                                )
                                .await?;
                        }
                        Ok::<(), CdpError>(())
                    };
                    let f_mk = async {
                        if !self.microkernel_source.is_empty() {
                            let guarded_mk = format!(
                                "if (location.href !== \"about:blank\") {{\n{}\n}}",
                                self.microkernel_source
                            );
                            let guarded_raf = format!(
                                "if (location.href !== \"about:blank\") {{\n{}\n}}",
                                MAIN_WORLD_RAF_TRACKER
                            );
                            let f_iso_mk = self.transport.send_command(
                                Some(session_id),
                                "Page.addScriptToEvaluateOnNewDocument",
                                json!({
                                    "source": guarded_mk,
                                    "worldName": ISOLATED_WORLD_NAME,
                                }),
                                timeout,
                            );
                            let f_raf_trk = self.transport.send_command(
                                Some(session_id),
                                "Page.addScriptToEvaluateOnNewDocument",
                                json!({
                                    "source": guarded_raf,
                                    "runImmediately": false,
                                }),
                                timeout,
                            );
                            tokio::try_join!(f_iso_mk, f_raf_trk)?;
                            if let Some(pid) = owner_page_id
                                && let Some(p) = self.get_page(pid)
                            {
                                p.lock().initialized_sessions.insert(session_id.to_string());
                            }
                        }
                        Ok::<(), CdpError>(())
                    };
                    tokio::try_join!(f_page, f_life, f_rt, f_net, f_bind, f_auto, f_vp, f_mk)?;

                    // Inherit Page-scoped route interception, HTTP auth, and user init scripts if already set.
                    let (route_enabled, has_auth_creds, init_scripts) = owner_page_id
                        .and_then(|pid| self.get_page(pid))
                        .map(|p| {
                            let g = p.lock();
                            (
                                g.route_enabled,
                                g.http_credentials.is_some(),
                                g.init_scripts.clone(),
                            )
                        })
                        .unwrap_or((false, false, Vec::new()));

                    for script in init_scripts {
                        self.transport
                            .send_command(
                                Some(session_id),
                                "Page.addScriptToEvaluateOnNewDocument",
                                json!({ "source": script, "runImmediately": true }),
                                timeout,
                            )
                            .await?;
                    }

                    if route_enabled {
                        let f_cache = self.transport.send_command(
                            Some(session_id),
                            "Network.setCacheDisabled",
                            json!({ "cacheDisabled": true }),
                            timeout,
                        );
                        let f_fetch = self.transport.send_command(
                            Some(session_id),
                            "Fetch.enable",
                            json!({ "handleAuthRequests": true }),
                            timeout,
                        );
                        tokio::try_join!(f_cache, f_fetch)?;
                    } else if has_auth_creds {
                        self.transport
                            .send_command(
                                Some(session_id),
                                "Fetch.enable",
                                json!({ "handleAuthRequests": true }),
                                timeout,
                            )
                            .await?;
                    }

                    // Eagerly activate isolated world on OOPIF attachment; top-level `about:blank`
                    // activates lazily in `eval_in_world` or on first `goto` to avoid triple-compiling 35KB JS.
                    if target_type == "iframe"
                        && let Some(fid) = frame_or_target_id
                        && !self.microkernel_source.is_empty()
                    {
                        let has_iso = owner_page_id
                            .and_then(|pid| self.get_page(pid))
                            .map(|p| {
                                p.lock()
                                    .isolated_contexts
                                    .contains_key(&(session_id.to_string(), fid.to_string()))
                            })
                            .unwrap_or(false);
                        if !has_iso {
                            let _iso_guard = owner_page_id
                                .and_then(|pid| self.get_page(pid))
                                .map(ManualIsoCreationGuard::enter);
                            let world = self
                                .transport
                                .send_command(
                                    Some(session_id),
                                    "Page.createIsolatedWorld",
                                    json!({
                                        "frameId": fid,
                                        "worldName": ISOLATED_WORLD_NAME,
                                        "grantUniveralAccess": true,
                                    }),
                                    timeout,
                                )
                                .await?;
                            if let Some(ctx_id) =
                                world.get("executionContextId").and_then(Value::as_i64)
                            {
                                drop(_iso_guard);
                                self.transport
                                    .send_command(
                                        Some(session_id),
                                        "Runtime.evaluate",
                                        json!({
                                            "contextId": ctx_id,
                                            "expression": self.microkernel_source,
                                            "returnByValue": true,
                                        }),
                                        timeout,
                                    )
                                    .await?;
                                if let Some(pid) = owner_page_id {
                                    self.register_exec_context(
                                        session_id, ctx_id, pid, fid, true, true,
                                    );
                                    if let Some(p) = self.get_page(pid) {
                                        p.lock()
                                            .injected_iso_contexts
                                            .insert((session_id.to_string(), ctx_id));
                                    }
                                }
                            }
                        }
                    }
                }
                "worker" | "shared_worker" => {
                    // Strictly NO Page.* or Emulation.* on workers (`docs/03` §1.2)!
                    let f_rt = self.transport.send_command(
                        Some(session_id),
                        "Runtime.enable",
                        json!({}),
                        timeout,
                    );
                    let f_net = self.transport.send_command(
                        Some(session_id),
                        "Network.enable",
                        json!({
                            "maxTotalBufferSize": 40_000_000,
                            "maxResourceBufferSize": 15_000_000,
                        }),
                        timeout,
                    );
                    let f_auto = self.transport.send_command(
                        Some(session_id),
                        "Target.setAutoAttach",
                        json!({
                            "autoAttach": true,
                            "waitForDebuggerOnStart": false,
                            "flatten": true,
                        }),
                        timeout,
                    );
                    let _ = tokio::join!(f_rt, f_net, f_auto);
                }
                "service_worker" => {
                    let _ = self
                        .transport
                        .send_command(Some(session_id), "Runtime.enable", json!({}), timeout)
                        .await;
                }
                _ => {}
            }
            Ok(())
        }
        .await;

        if waiting_for_debugger {
            let _ = self
                .transport
                .send_command(
                    Some(session_id),
                    "Runtime.runIfWaitingForDebugger",
                    json!({}),
                    timeout,
                )
                .await;
        }
        init_res
    }

    fn register_exec_context(
        &self,
        session_id: &str,
        context_id: i64,
        page_id: u64,
        frame_id: &str,
        is_isolated: bool,
        auto_injected: bool,
    ) {
        let epoch = self.browser_epoch.load(Ordering::Acquire);
        self.exec_contexts.lock().insert(
            ContextIdentityKey {
                conn_id: self.conn_id,
                browser_epoch: epoch,
                session_id: session_id.to_string(),
                execution_context_id: context_id,
            },
            ContextOrigin {
                page_id,
                frame_id: frame_id.to_string(),
                is_isolated,
            },
        );
        if let Some(page) = self.get_page(page_id) {
            let mut g = page.lock();
            if is_isolated {
                g.isolated_contexts
                    .insert((session_id.to_string(), frame_id.to_string()), context_id);
                if auto_injected
                    && g.doc_generation > 1
                    && g.initialized_sessions.contains(session_id)
                    && g.manual_iso_creations_inflight == 0
                {
                    g.injected_iso_contexts
                        .insert((session_id.to_string(), context_id));
                }
            } else {
                g.main_contexts
                    .insert((session_id.to_string(), frame_id.to_string()), context_id);
            }
        }
    }

    pub async fn replenish_warm_pool(self: &Arc<Self>) {
        if !self.is_healthy() || self.warm_target == 0 {
            return;
        }
        if self
            .replenishing
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        while self.is_healthy() {
            let warm_len = self.warm_pool.lock().len();
            let need = self.warm_target.saturating_sub(warm_len);
            if need == 0 {
                break;
            }
            let mut permits = Vec::with_capacity(need);
            for _ in 0..need {
                match Arc::clone(&self.created_semaphore).try_acquire_owned() {
                    Ok(p) => permits.push(p),
                    Err(_) => break,
                }
            }
            if permits.is_empty() {
                break;
            }
            let mut join_set = tokio::task::JoinSet::new();
            for permit in permits {
                let mux_c = Arc::clone(self);
                join_set.spawn(async move { mux_c.create_raw_context_and_page(permit).await });
            }
            let mut any_err = false;
            while let Some(res) = join_set.join_next().await {
                match res {
                    Ok(Ok(entry)) => {
                        self.warm_pool.lock().push_back(entry);
                        self.warm_notify.notify_one();
                    }
                    _ => {
                        any_err = true;
                    }
                }
            }
            if any_err {
                break;
            }
        }
        self.replenishing.store(false, Ordering::Release);
    }

    /// Leases a genuinely isolated `BrowserContext` per test attempt (`docs/03` §2.1 & `P0-01`).
    /// Strictly enforces `N_creating + N_warm_ready + N_leased + N_disposing <= S_hard_cap`
    /// via `created_semaphore` + `slot_semaphore` and cancellation-safe `LeaseRollbackGuard` (`P1-05`).
    pub async fn lease_context(
        self: &Arc<Self>,
        opts: ContextLeaseOptions,
    ) -> Result<(String, u64), CdpError> {
        let permit = Arc::clone(&self.slot_semaphore)
            .acquire_owned()
            .await
            .map_err(|_| CdpError::ConnectionClosed)?;
        let acquire_deadline = Instant::now() + Duration::from_secs(15);
        let entry = loop {
            if !self.is_healthy() {
                return Err(CdpError::ConnectionClosed);
            }
            let notified = self.warm_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();

            if let Some(w) = { self.warm_pool.lock().pop_front() } {
                if self.is_page_crashed(w.page_id) {
                    let _ = self
                        .release_context_with_policy(&w.browser_context_id, false)
                        .await;
                    continue;
                }
                break w;
            }
            if let Ok(created_permit) = Arc::clone(&self.created_semaphore).try_acquire_owned() {
                break self.create_raw_context_and_page(created_permit).await?;
            }
            let now = Instant::now();
            if now >= acquire_deadline {
                return Err(CdpError::CommandTimeout {
                    method: "lease_context(S_hard_cap)".into(),
                    timeout_ms: 15_000,
                });
            }
            let _ = tokio::time::timeout(acquire_deadline - now, notified).await;
        };
        self.active_permits
            .lock()
            .insert(entry.browser_context_id.clone(), permit);
        let mut rollback = LeaseRollbackGuard {
            mux: Arc::clone(self),
            ctx_id: Some(entry.browser_context_id.clone()),
        };

        let mux_bg = Arc::clone(self);
        tokio::spawn(async move {
            mux_bg.replenish_warm_pool().await;
        });

        let sid = self.main_session_id(entry.page_id)?;
        let timeout = Some(Duration::from_secs(5));
        let vw = opts.viewport_width.unwrap_or(1280);
        let vh = opts.viewport_height.unwrap_or(720);
        let dsf = opts.device_scale_factor.unwrap_or(1.0);

        let (needs_vp, needs_ua, needs_tz, needs_cs) =
            if let Some(page) = self.get_page(entry.page_id) {
                let mut g = page.lock();
                g.has_touch = opts.has_touch;
                g.http_credentials = opts.http_credentials.clone();
                if opts.extra_http_headers.is_some() {
                    g.extra_headers_dirty = true;
                }
                if opts.color_scheme.is_some() {
                    g.media_dirty = true;
                }
                if opts.offline {
                    g.offline_dirty = true;
                }
                let dsf_bits = dsf.to_bits();
                let vp_changed = g.viewport_size != (vw, vh)
                    || g.viewport_dsf_bits != dsf_bits
                    || g.viewport_mobile != opts.is_mobile;
                g.viewport_size = (vw, vh);
                g.viewport_dsf_bits = dsf_bits;
                g.viewport_mobile = opts.is_mobile;

                let ua_changed = g.last_user_agent != opts.user_agent;
                if ua_changed {
                    g.last_user_agent = opts.user_agent.clone();
                }

                let tz_changed = g.last_timezone_id != opts.timezone_id;
                if tz_changed {
                    g.last_timezone_id = opts.timezone_id.clone();
                }

                let cs_changed = g.last_color_scheme != opts.color_scheme;
                if cs_changed {
                    g.last_color_scheme = opts.color_scheme.clone();
                }
                (vp_changed, ua_changed, tz_changed, cs_changed)
            } else {
                (
                    true,
                    opts.user_agent.is_some(),
                    opts.timezone_id.is_some(),
                    opts.color_scheme.is_some(),
                )
            };

        let f_vp = async {
            if needs_vp {
                self.transport
                    .send_command(
                        Some(&sid),
                        "Emulation.setDeviceMetricsOverride",
                        json!({
                            "width": vw,
                            "height": vh,
                            "deviceScaleFactor": dsf,
                            "mobile": opts.is_mobile,
                        }),
                        timeout,
                    )
                    .await?;
            }
            Ok::<(), CdpError>(())
        };
        let f_touch = async {
            if opts.has_touch {
                self.transport
                    .send_command(
                        Some(&sid),
                        "Emulation.setTouchEmulationEnabled",
                        json!({ "enabled": true }),
                        timeout,
                    )
                    .await?;
            }
            Ok::<(), CdpError>(())
        };
        let f_ua = async {
            if needs_ua {
                let ua_str = opts.user_agent.as_deref().unwrap_or("");
                self.transport
                    .send_command(
                        Some(&sid),
                        "Emulation.setUserAgentOverride",
                        json!({ "userAgent": ua_str }),
                        timeout,
                    )
                    .await?;
            }
            Ok::<(), CdpError>(())
        };
        let f_tz = async {
            if needs_tz {
                let tz_str = opts.timezone_id.as_deref().unwrap_or("");
                self.transport
                    .send_command(
                        Some(&sid),
                        "Emulation.setTimezoneOverride",
                        json!({ "timezoneId": tz_str }),
                        timeout,
                    )
                    .await?;
            }
            Ok::<(), CdpError>(())
        };
        let f_cs = async {
            if needs_cs {
                let cs_val = opts.color_scheme.as_deref().unwrap_or("");
                let features = if cs_val.is_empty() || cs_val == "no-preference" {
                    json!([{ "name": "prefers-color-scheme", "value": "no-preference" }])
                } else {
                    json!([{ "name": "prefers-color-scheme", "value": cs_val }])
                };
                self.transport
                    .send_command(
                        Some(&sid),
                        "Emulation.setEmulatedMedia",
                        json!({ "features": features }),
                        timeout,
                    )
                    .await?;
            }
            Ok::<(), CdpError>(())
        };
        let f_hdrs = async {
            if let Some(ref hdrs) = opts.extra_http_headers {
                self.transport
                    .send_command(
                        Some(&sid),
                        "Network.setExtraHTTPHeaders",
                        json!({ "headers": hdrs }),
                        timeout,
                    )
                    .await?;
            }
            Ok::<(), CdpError>(())
        };
        let f_off = async {
            if opts.offline {
                self.set_offline(entry.page_id, true).await?;
            }
            Ok::<(), CdpError>(())
        };
        let f_auth = async {
            if opts.http_credentials.is_some() {
                self.transport
                    .send_command(
                        Some(&sid),
                        "Fetch.enable",
                        json!({ "handleAuthRequests": true }),
                        timeout,
                    )
                    .await?;
            }
            Ok::<(), CdpError>(())
        };
        tokio::try_join!(f_vp, f_touch, f_ua, f_tz, f_cs, f_hdrs, f_off, f_auth)?;

        rollback.disarm();
        let active_now = self.current_active_leases.fetch_add(1, Ordering::AcqRel) + 1;
        let mut prev_peak = self.peak_active_leases.load(Ordering::Acquire);
        while active_now > prev_peak {
            match self.peak_active_leases.compare_exchange_weak(
                prev_peak,
                active_now,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => break,
                Err(cur) => prev_peak = cur,
            }
        }
        Ok((entry.browser_context_id, entry.page_id))
    }

    pub async fn release_context(
        self: &Arc<Self>,
        browser_context_id: &str,
    ) -> Result<(), CdpError> {
        self.release_context_with_policy(browser_context_id, true)
            .await
    }

    async fn wait_for_target_destroyed(&self, target_id: &str, timeout: Duration) -> bool {
        struct Cleanup<'a>(&'a CdpBrowserMux, String);
        impl Drop for Cleanup<'_> {
            fn drop(&mut self) {
                let mut inv = self.0.target_inventory.lock();
                inv.awaiting_target_destroy.remove(&self.1);
                inv.destroyed_targets.remove(&self.1);
            }
        }
        let _cleanup = Cleanup(self, target_id.to_string());
        let deadline = Instant::now() + timeout;
        loop {
            let notified = self.target_destroyed_notify.notified();
            if self
                .target_inventory
                .lock()
                .destroyed_targets
                .contains(target_id)
            {
                return true;
            }
            if !self.is_healthy() {
                return false;
            }
            let now = Instant::now();
            if now >= deadline {
                return false;
            }
            if tokio::time::timeout(deadline - now, notified)
                .await
                .is_err()
            {
                return self
                    .target_inventory
                    .lock()
                    .destroyed_targets
                    .contains(target_id);
            }
        }
    }

    async fn dispose_context_internal(&self, browser_context_id: &str) -> Result<(), CdpError> {
        self.target_inventory
            .lock()
            .dispose_context(browser_context_id);
        let res = self
            .transport
            .send_command(
                None,
                "Target.disposeBrowserContext",
                json!({ "browserContextId": browser_context_id }),
                Some(DISPOSE_ACK_TIMEOUT),
            )
            .await;

        if matches!(res, Err(CdpError::CommandTimeout { .. })) {
            self.draining_unhealthy.store(true, Ordering::Release);
        }
        self.active_permits.lock().remove(browser_context_id);
        self.created_permits.lock().remove(browser_context_id);
        self.warm_notify.notify_waiters();
        res.map(|_| ())
    }

    async fn freeze_and_detach_context(
        &self,
        browser_context_id: &str,
        allow_recycle: bool,
    ) -> (bool, u32, Vec<String>, Vec<String>, HashSet<String>) {
        if self.active_permits.lock().contains_key(browser_context_id) {
            let mut cur = self.current_active_leases.load(Ordering::Acquire);
            while cur > 0 {
                match self.current_active_leases.compare_exchange_weak(
                    cur,
                    cur - 1,
                    Ordering::AcqRel,
                    Ordering::Acquire,
                ) {
                    Ok(_) => break,
                    Err(actual) => cur = actual,
                }
            }
        }
        let page_ids = {
            self.context_to_pages
                .lock()
                .remove(browser_context_id)
                .unwrap_or_default()
        };
        let (tracked_ctx_targets, had_secondary) = {
            let inv = self.target_inventory.lock();
            (
                inv.context_to_targets
                    .get(browser_context_id)
                    .cloned()
                    .unwrap_or_default(),
                inv.has_unreconciled_or_secondary(browser_context_id),
            )
        };

        let max_pool = self.created_capacity.max(self.warm_target);
        let pool_len = { self.warm_pool.lock().len() };
        let max_recycles = std::env::var("PLAYWEFT_RECYCLE_CAP")
            .ok()
            .and_then(|s| s.parse::<u32>().ok())
            .unwrap_or(512);

        let mut old_targets = Vec::with_capacity(page_ids.len());
        let mut old_sessions = Vec::with_capacity(page_ids.len());
        let mut all_origins = HashSet::new();
        // Sticky historical secondary-target flag (`R4-P0-01` & `R5-P0-02`): independent of
        // `context_to_pages`, so any popup created before or during teardown forbids recycling!
        let mut can_recycle = allow_recycle
            && max_recycles > 0
            && self.is_healthy()
            && !had_secondary
            && page_ids.len() == 1
            && tracked_ctx_targets.len() <= 1
            && pool_len < max_pool;
        let mut next_recycle_count = 1u32;

        for pid in page_ids {
            let removed_page = { self.pages.lock().remove(&pid) };
            if let Some(page) = removed_page {
                let (
                    target_id,
                    sessions,
                    crashed,
                    bytes_loaded,
                    rcount,
                    has_auth,
                    non_recyclable,
                    origins,
                ) = {
                    let mut g = page.lock();
                    g.closed = true;
                    // Dropping `paused_requests` triggers `PausedRequestGuard::drop`, aborting pending interceptions.
                    g.paused_requests.clear();
                    (
                        g.main_target_id.clone(),
                        g.sessions.iter().cloned().collect::<Vec<_>>(),
                        g.crashed,
                        g.bytes_loaded,
                        g.recycle_count,
                        g.http_credentials.is_some() || !g.auth_attempted.is_empty(),
                        g.non_recyclable_state,
                        g.visited_origins.drain().collect::<Vec<_>>(),
                    )
                };
                next_recycle_count = rcount.saturating_add(1);
                if crashed
                    || has_auth
                    || non_recyclable
                    || bytes_loaded >= FAST_RECYCLE_MAX_BYTES
                    || rcount >= max_recycles
                {
                    can_recycle = false;
                }
                {
                    self.download_to_page.lock().retain(|_, p| *p != pid);
                }
                for o in origins {
                    all_origins.insert(o);
                }
                old_targets.push(target_id.clone());
                // Mark closing sessions BEFORE removing from `session_to_page` so any late
                // `Fetch.requestPaused` arriving during teardown is aborted rather than leaked (`P1-02`).
                {
                    let mut cs = self.closing_sessions.lock();
                    for s in &sessions {
                        cs.insert(s.clone());
                    }
                }
                old_sessions.extend(sessions.iter().cloned());
                {
                    self.target_to_page.lock().remove(&target_id);
                }
                {
                    let mut s2p = self.session_to_page.lock();
                    for s in &sessions {
                        s2p.remove(s);
                    }
                }
                {
                    let mut ec = self.exec_contexts.lock();
                    ec.retain(|k, _| !sessions.contains(&k.session_id));
                }
                {
                    let mut ro = self.remote_objects.lock();
                    ro.retain(|(p, _), o| *p != pid && !sessions.contains(&o.session_id));
                }
            } else {
                can_recycle = false;
            }
            let pn = { self.page_notifies.lock().remove(&pid) };
            if let Some(n) = pn {
                n.notify_waiters();
            }
            let wn = { self.wake_notifies.lock().remove(&pid) };
            if let Some(n) = wn {
                n.notify_waiters();
            }
        }

        if can_recycle {
            for t in &tracked_ctx_targets {
                if !old_targets.contains(t) {
                    can_recycle = false;
                    break;
                }
            }
        }

        if can_recycle
            && self
                .target_inventory
                .lock()
                .has_unreconciled_or_secondary(browser_context_id)
        {
            can_recycle = false;
        }

        (
            can_recycle,
            next_recycle_count,
            old_targets,
            old_sessions,
            all_origins,
        )
    }

    async fn close_and_verify_old_targets(&self, old_targets: &[String]) -> bool {
        let scrub_timeout = Some(Duration::from_secs(2));
        for old_tid in old_targets {
            self.target_inventory
                .lock()
                .awaiting_target_destroy
                .insert(old_tid.clone());
            let close_res = self
                .transport
                .send_command(
                    None,
                    "Target.closeTarget",
                    json!({ "targetId": old_tid }),
                    scrub_timeout,
                )
                .await;
            let ack_ok = close_res
                .ok()
                .and_then(|v| v.get("success").and_then(Value::as_bool))
                .unwrap_or(false);
            if !ack_ok
                || !self
                    .wait_for_target_destroyed(old_tid, Duration::from_secs(2))
                    .await
            {
                let mut inv = self.target_inventory.lock();
                inv.awaiting_target_destroy.remove(old_tid);
                inv.destroyed_targets.remove(old_tid);
                return false;
            }
        }
        true
    }

    async fn finish_recycle_after_close(
        self: &Arc<Self>,
        browser_context_id: &str,
        new_pid: u64,
        new_tid: String,
        next_recycle_count: u32,
        old_sessions: Vec<String>,
        all_origins: HashSet<String>,
    ) -> Result<(), CdpError> {
        let scrub_timeout = Some(Duration::from_secs(2));
        let (attach_res, r_ck) = tokio::join!(
            self.attach_page_target_only(browser_context_id, new_pid, &new_tid),
            self.transport.send_command(
                None,
                "Storage.clearCookies",
                json!({ "browserContextId": browser_context_id }),
                scrub_timeout,
            ),
        );
        if let Ok(new_sid) = attach_res {
            if let Some(new_page) = self.get_page(new_pid) {
                new_page.lock().recycle_count = next_recycle_count;
            }
            let close_ok = {
                let inv = self.target_inventory.lock();
                let remaining_targets = inv
                    .context_to_targets
                    .get(browser_context_id)
                    .map(|s| s.len())
                    .unwrap_or(0);
                remaining_targets <= 1 && !inv.has_unreconciled_or_secondary(browser_context_id)
            };

            let mut scrub_ok = close_ok && r_ck.is_ok() && !new_sid.is_empty();
            if scrub_ok {
                let f_init = self.initialize_target_session(
                    &new_sid,
                    "page",
                    Some(&new_tid),
                    Some(new_pid),
                    false,
                );
                let has_origins = !all_origins.is_empty();
                let f_cache = async {
                    if !has_origins {
                        return Ok(json!({}));
                    }
                    self.transport
                        .send_command(
                            Some(&new_sid),
                            "Network.clearBrowserCache",
                            json!({}),
                            scrub_timeout,
                        )
                        .await
                };
                let f_origins = async {
                    if all_origins.is_empty() {
                        return true;
                    }
                    let mut origin_tasks = tokio::task::JoinSet::new();
                    for origin in all_origins {
                        let tr = Arc::clone(&self.transport);
                        let sid_c = new_sid.clone();
                        origin_tasks.spawn(async move {
                            tr.send_command(
                                Some(&sid_c),
                                "Storage.clearDataForOrigin",
                                json!({
                                    "origin": origin,
                                    "storageTypes": "all",
                                }),
                                scrub_timeout,
                            )
                            .await
                            .is_ok()
                        });
                    }
                    while let Some(res) = origin_tasks.join_next().await {
                        if !matches!(res, Ok(true)) {
                            return false;
                        }
                    }
                    true
                };
                let f_gc = async {
                    if next_recycle_count.is_multiple_of(4) {
                        let _ = self
                            .transport
                            .send_command(
                                Some(&new_sid),
                                "HeapProfiler.collectGarbage",
                                json!({}),
                                scrub_timeout,
                            )
                            .await;
                    }
                };
                let (r_init, r_cache, origins_ok, ()) =
                    tokio::join!(f_init, f_cache, f_origins, f_gc);
                scrub_ok = r_init.is_ok() && r_cache.is_ok() && origins_ok;
            }

            if scrub_ok {
                {
                    let mut cs = self.closing_sessions.lock();
                    for s in &old_sessions {
                        cs.remove(s);
                    }
                }
                // Retire active permit BEFORE publishing warm entry (`P2-03`)!
                self.active_permits.lock().remove(browser_context_id);
                self.warm_pool.lock().push_back(WarmEntry {
                    browser_context_id: browser_context_id.to_string(),
                    page_id: new_pid,
                });
                self.warm_notify.notify_one();
                return Ok(());
            }
        }

        // Verification failed: clean up temporary `new_pid` and conclusively dispose the BrowserContext!
        self.cleanup_partial_page_registration(new_pid, browser_context_id, Some(&new_tid));
        self.dispose_and_replenish(browser_context_id, &old_sessions)
            .await
    }

    async fn dispose_and_replenish(
        self: &Arc<Self>,
        browser_context_id: &str,
        old_sessions: &[String],
    ) -> Result<(), CdpError> {
        let res = self.dispose_context_internal(browser_context_id).await;
        {
            let mut cs = self.closing_sessions.lock();
            for s in old_sessions {
                cs.remove(s);
            }
        }
        if res.is_ok() && self.is_healthy() && self.warm_target > 0 {
            let mux_bg = Arc::clone(self);
            tokio::spawn(async move {
                mux_bg.replenish_warm_pool().await;
            });
        }
        res
    }

    /// Releases an isolated `BrowserContext` synchronously (awaiting full shutdown barrier + disposal/scrub, `P1-01`).
    pub async fn release_context_with_policy(
        self: &Arc<Self>,
        browser_context_id: &str,
        allow_recycle: bool,
    ) -> Result<(), CdpError> {
        let (can_recycle, next_recycle_count, old_targets, old_sessions, all_origins) = self
            .freeze_and_detach_context(browser_context_id, allow_recycle)
            .await;
        if can_recycle {
            let (create_res, closed_ok) = tokio::join!(
                self.create_unattached_page_target(browser_context_id),
                self.close_and_verify_old_targets(&old_targets),
            );
            if let Ok((new_pid, new_tid)) = create_res {
                if closed_ok
                    && !self
                        .target_inventory
                        .lock()
                        .has_unreconciled_or_secondary(browser_context_id)
                {
                    return self
                        .finish_recycle_after_close(
                            browser_context_id,
                            new_pid,
                            new_tid,
                            next_recycle_count,
                            old_sessions,
                            all_origins,
                        )
                        .await;
                }
                self.cleanup_partial_page_registration(new_pid, browser_context_id, Some(&new_tid));
            }
        }
        self.dispose_and_replenish(browser_context_id, &old_sessions)
            .await
    }

    /// Foreground terminal shutdown barrier (`P1-01`) + background certified `"all"` storage scrub (`P0-02`):
    /// swaps clean single-target pages while keeping the warm `RenderProcessHost` alive (`0.3ms` vs `18ms`
    /// OS fork) and tearing down the old `WebContents`/`V8::Context` completely to bound RSS.
    pub async fn release_context_fast_async(
        self: &Arc<Self>,
        browser_context_id: &str,
        allow_recycle: bool,
    ) -> Result<(), CdpError> {
        let (can_recycle, next_recycle_count, old_targets, old_sessions, all_origins) = self
            .freeze_and_detach_context(browser_context_id, allow_recycle)
            .await;
        if can_recycle {
            let (create_res, closed_ok) = tokio::join!(
                self.create_unattached_page_target(browser_context_id),
                self.close_and_verify_old_targets(&old_targets),
            );
            if let Ok((new_pid, new_tid)) = create_res {
                if closed_ok
                    && !self
                        .target_inventory
                        .lock()
                        .has_unreconciled_or_secondary(browser_context_id)
                {
                    let mux = Arc::clone(self);
                    let cid = browser_context_id.to_string();
                    self.spawn_tracked_cleanup(async move {
                        let _ = mux
                            .finish_recycle_after_close(
                                &cid,
                                new_pid,
                                new_tid,
                                next_recycle_count,
                                old_sessions,
                                all_origins,
                            )
                            .await;
                    });
                    return Ok(());
                }
                self.cleanup_partial_page_registration(new_pid, browser_context_id, Some(&new_tid));
            }
        }
        self.dispose_and_replenish(browser_context_id, &old_sessions)
            .await
    }

    /// Reclaims idle V8/Blink memory and rotates aged warm `BrowserContext`s (`recycle_count >= 96`)
    /// while `playweftd` is idle between runs without holding `warm_pool` across `PageState` locks (`P2-03` & `P3-01`).
    pub async fn refresh_aged_warm_contexts(self: &Arc<Self>) {
        let _ = self.await_cleanup_tasks(Duration::from_millis(600)).await;
        if !self.is_healthy() || self.current_active_leases() > 0 {
            return;
        }
        let warm_pids: Vec<u64> = {
            let pool = self.warm_pool.lock();
            pool.iter().map(|e| e.page_id).collect()
        };
        let mut sids_to_gc = Vec::with_capacity(warm_pids.len());
        let mut has_aged = false;
        for pid in warm_pids {
            if let Some(p) = self.get_page(pid) {
                let g = p.lock();
                if g.recycle_count >= 48 {
                    has_aged = true;
                } else if !g.main_session_id.is_empty() {
                    sids_to_gc.push(g.main_session_id.clone());
                }
            } else {
                has_aged = true;
            }
        }
        let gc_timeout = Some(Duration::from_millis(500));
        for sid in sids_to_gc {
            let _ = self
                .transport
                .send_command(
                    Some(&sid),
                    "HeapProfiler.collectGarbage",
                    json!({}),
                    gc_timeout,
                )
                .await;
            let _ = self
                .transport
                .send_command(
                    Some(&sid),
                    "Runtime.discardConsoleEntries",
                    json!({}),
                    gc_timeout,
                )
                .await;
        }
        let _ = self
            .transport
            .send_command(
                None,
                "Memory.simulatePressureNotification",
                json!({ "level": "critical" }),
                gc_timeout,
            )
            .await;
        if !has_aged {
            return;
        }
        let entries: Vec<WarmEntry> = { self.warm_pool.lock().drain(..).collect() };
        let mut keep = VecDeque::with_capacity(entries.len());
        let mut to_dispose = Vec::new();
        for entry in entries {
            let is_aged = self
                .get_page(entry.page_id)
                .map(|p| p.lock().recycle_count >= 48)
                .unwrap_or(true);
            if is_aged {
                to_dispose.push(entry.browser_context_id);
            } else {
                keep.push_back(entry);
            }
        }
        if !keep.is_empty() {
            let mut pool = self.warm_pool.lock();
            for entry in keep {
                pool.push_back(entry);
            }
        }
        if !to_dispose.is_empty() {
            let mut tasks = tokio::task::JoinSet::new();
            for cid in to_dispose {
                let mux_c = Arc::clone(self);
                tasks.spawn(async move {
                    let _ = mux_c.release_context_with_policy(&cid, false).await;
                });
            }
            while tasks.join_next().await.is_some() {}
        }
        self.replenish_warm_pool().await;
    }

    pub fn browser_context_id(&self, page_id: u64) -> Result<String, CdpError> {
        let page = self
            .get_page(page_id)
            .ok_or_else(|| CdpError::InvalidInput(format!("unknown page_id {page_id}")))?;
        Ok(page.lock().browser_context_id.clone())
    }

    pub fn transport(&self) -> &Arc<CdpPipeTransport> {
        &self.transport
    }

    pub fn main_session_id(&self, page_id: u64) -> Result<String, CdpError> {
        let page = self
            .get_page(page_id)
            .ok_or_else(|| CdpError::InvalidInput(format!("unknown page_id {page_id}")))?;
        let g = page.lock();
        if g.closed || g.crashed {
            return Err(CdpError::ConnectionClosed);
        }
        Ok(g.main_session_id.clone())
    }

    pub fn is_page_crashed(&self, page_id: u64) -> bool {
        self.get_page(page_id)
            .map(|p| p.lock().crashed)
            .unwrap_or(false)
    }

    pub fn page_notify(&self, page_id: u64) -> Option<Arc<Notify>> {
        self.page_notifies.lock().get(&page_id).cloned()
    }

    pub fn wake_notify(&self, page_id: u64) -> Option<Arc<Notify>> {
        self.wake_notifies.lock().get(&page_id).cloned()
    }

    pub fn current_url(&self, page_id: u64) -> Result<String, CdpError> {
        let page = self
            .get_page(page_id)
            .ok_or_else(|| CdpError::InvalidInput(format!("unknown page_id {page_id}")))?;
        Ok(page.lock().current_url.clone())
    }

    pub fn current_event_seq(&self, page_id: u64) -> u64 {
        self.get_page(page_id)
            .map(|p| p.lock().next_event_seq.saturating_sub(1))
            .unwrap_or(0)
    }

    pub fn events_since(&self, page_id: u64, since_seq: u64) -> Vec<PageEventRecord> {
        let Some(page) = self.get_page(page_id) else {
            return Vec::new();
        };
        let g = page.lock();
        let mut out = Vec::new();
        if let Some(first) = g.events.front()
            && first.seq > since_seq.saturating_add(1)
        {
            out.push(PageEventRecord {
                seq: first.seq - 1,
                kind: "event_overrun".into(),
                data: json!({
                    "droppedFromSeq": since_seq + 1,
                    "droppedToSeq": first.seq - 1,
                }),
            });
        }
        out.extend(g.events.iter().filter(|ev| ev.seq > since_seq).cloned());
        out
    }

    pub async fn set_viewport(
        &self,
        page_id: u64,
        width: u32,
        height: u32,
    ) -> Result<(), CdpError> {
        let sid = self.main_session_id(page_id)?;
        if let Some(p) = self.get_page(page_id) {
            let mut g = p.lock();
            g.viewport_size = (width, height);
            g.viewport_dsf_bits = 1.0_f64.to_bits();
            g.viewport_mobile = false;
        }
        self.transport
            .send_command(
                Some(&sid),
                "Emulation.setDeviceMetricsOverride",
                json!({
                    "width": width,
                    "height": height,
                    "deviceScaleFactor": 1.0,
                    "mobile": false,
                }),
                Some(Duration::from_secs(5)),
            )
            .await
            .map(|_| ())
    }

    pub async fn set_offline(&self, page_id: u64, offline: bool) -> Result<(), CdpError> {
        let sid = self.main_session_id(page_id)?;
        if offline && let Some(p) = self.get_page(page_id) {
            p.lock().offline_dirty = true;
        }
        self.transport
            .send_command(
                Some(&sid),
                "Network.emulateNetworkConditions",
                json!({
                    "offline": offline,
                    "latency": 0,
                    "downloadThroughput": -1,
                    "uploadThroughput": -1,
                }),
                Some(Duration::from_secs(5)),
            )
            .await
            .map(|_| ())
    }

    pub async fn set_emulated_media(
        &self,
        page_id: u64,
        color_scheme: &str,
        timeout: Duration,
    ) -> Result<(), CdpError> {
        let sid = self.main_session_id(page_id)?;
        if !color_scheme.is_empty()
            && let Some(p) = self.get_page(page_id)
        {
            p.lock().media_dirty = true;
        }
        let features = if color_scheme.is_empty() {
            vec![]
        } else {
            vec![json!({ "name": "prefers-color-scheme", "value": color_scheme })]
        };
        self.transport
            .send_command(
                Some(&sid),
                "Emulation.setEmulatedMedia",
                json!({ "features": features }),
                Some(timeout),
            )
            .await
            .map(|_| ())
    }

    pub async fn set_extra_http_headers(
        &self,
        page_id: u64,
        headers: Value,
        timeout: Duration,
    ) -> Result<(), CdpError> {
        let sid = self.main_session_id(page_id)?;
        if let Some(p) = self.get_page(page_id) {
            p.lock().extra_headers_dirty = true;
        }
        self.transport
            .send_command(
                Some(&sid),
                "Network.setExtraHTTPHeaders",
                json!({ "headers": headers }),
                Some(timeout),
            )
            .await
            .map(|_| ())
    }

    pub async fn add_init_script(
        &self,
        page_id: u64,
        script: String,
        eval_immediately: bool,
    ) -> Result<(), CdpError> {
        let page = self
            .get_page(page_id)
            .ok_or_else(|| CdpError::InvalidInput(format!("unknown page_id {page_id}")))?;
        let sessions = {
            let mut g = page.lock();
            g.init_scripts.push(script.clone());
            g.sessions.iter().cloned().collect::<Vec<_>>()
        };
        for sid in sessions {
            self.transport
                .send_command(
                    Some(&sid),
                    "Page.addScriptToEvaluateOnNewDocument",
                    json!({ "source": script }),
                    Some(Duration::from_secs(5)),
                )
                .await?;
            if eval_immediately {
                let _ = self
                    .transport
                    .send_command(
                        Some(&sid),
                        "Runtime.evaluate",
                        json!({
                            "expression": script,
                            "returnByValue": true,
                        }),
                        Some(Duration::from_secs(5)),
                    )
                    .await;
            }
        }
        Ok(())
    }

    /// Page-scoped `Fetch.enable` + `Network.setCacheDisabled` (`docs/04` §3.2.1):
    /// modifies ONLY the target `Page`'s sessions, leaving sibling pages in the same context untouched!
    pub async fn set_page_route_enabled(
        &self,
        page_id: u64,
        enabled: bool,
    ) -> Result<(), CdpError> {
        let page = self
            .get_page(page_id)
            .ok_or_else(|| CdpError::InvalidInput(format!("unknown page_id {page_id}")))?;
        let (sessions, already, has_auth_creds) = {
            let g = page.lock();
            (
                g.sessions.iter().cloned().collect::<Vec<_>>(),
                g.route_enabled == enabled,
                g.http_credentials.is_some(),
            )
        };
        if already {
            return Ok(());
        }
        let timeout = Some(Duration::from_secs(5));
        for sid in sessions {
            let f_cache = self.transport.send_command(
                Some(&sid),
                "Network.setCacheDisabled",
                json!({ "cacheDisabled": enabled }),
                timeout,
            );
            if enabled {
                let f_fetch = self.transport.send_command(
                    Some(&sid),
                    "Fetch.enable",
                    json!({ "handleAuthRequests": true }),
                    timeout,
                );
                let (rc, rf) = tokio::join!(f_cache, f_fetch);
                rc?;
                rf?;
            } else if has_auth_creds {
                f_cache.await?;
            } else {
                let f_fetch =
                    self.transport
                        .send_command(Some(&sid), "Fetch.disable", json!({}), timeout);
                let (rc, rf) = tokio::join!(f_cache, f_fetch);
                rc?;
                rf?;
            }
        }
        let mut g = page.lock();
        g.route_enabled = enabled;
        if !enabled {
            g.route_epoch = g.route_epoch.saturating_add(1);
            g.paused_requests.clear();
        }
        Ok(())
    }

    pub async fn resolve_route(
        &self,
        page_id: u64,
        pause_id: u64,
        decision: RouteDecision,
    ) -> Result<(), CdpError> {
        self.resolve_route_with_guard(page_id, pause_id, decision, None)
            .await
    }

    pub async fn resolve_route_with_guard(
        &self,
        page_id: u64,
        pause_id: u64,
        decision: RouteDecision,
        budget_guard: Option<Box<dyn Send + 'static>>,
    ) -> Result<(), CdpError> {
        let page = self
            .pages
            .lock()
            .get(&page_id)
            .cloned()
            .ok_or_else(|| CdpError::InvalidInput(format!("unknown page_id {page_id}")))?;
        let guard = { page.lock().paused_requests.remove(&pause_id) };
        let Some(guard) = guard else {
            return Err(CdpError::InvalidInput(format!(
                "paused route request {pause_id} already expired or settled"
            )));
        };
        if guard
            .state
            .compare_exchange(0, 1, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return Err(CdpError::InvalidInput(format!(
                "paused route request {pause_id} already settled"
            )));
        }

        // Execute terminal CDP command inside a mux-owned spawned task (`R2-P1-10` & `R5-P1-03`),
        // carrying `_budget_guard` until the spawned task drops its large payload!
        let transport = Arc::clone(&self.transport);
        let page_arc = Arc::clone(&page);
        let notify_opt = self.page_notify(page_id);
        let (done_tx, done_rx) = tokio::sync::oneshot::channel();
        self.rt_handle.spawn(async move {
            let _budget_guard = budget_guard;
            let timeout = Some(Duration::from_secs(5));
            let res: Result<(), CdpError> = match decision {
                RouteDecision::Fulfill {
                    status,
                    headers,
                    body_b64,
                } => {
                    let decoded_body = base64_decode(&body_b64).unwrap_or_default();
                    let mut header_entries = Vec::with_capacity(headers.len());
                    let mut lower_headers = HashMap::with_capacity(headers.len());
                    for (k, v) in &headers {
                        header_entries.push(json!({ "name": k, "value": v }));
                        lower_headers.insert(k.to_ascii_lowercase(), v.clone());
                    }

                    match transport
                        .send_command(
                            Some(&guard.session_id),
                            "Fetch.fulfillRequest",
                            json!({
                                "requestId": guard.fetch_request_id,
                                "responseCode": status,
                                "responseHeaders": header_entries,
                                "body": body_b64,
                            }),
                            timeout,
                        )
                        .await
                    {
                        Ok(_) => {
                            guard.state.store(2, Ordering::Release);
                            if let Some(ref wire_id) = guard.logical_wire_id {
                                let mut g = page_arc.lock();
                                g.insert_fulfilled_body(
                                    wire_id.clone(),
                                    FulfilledBody {
                                        status,
                                        headers: lower_headers.clone(),
                                        body: decoded_body,
                                    },
                                );
                                let should_emit_resp = g
                                    .network_tracks
                                    .get(wire_id)
                                    .map(|t| !t.response_emitted)
                                    .unwrap_or(true);
                                if should_emit_resp {
                                    if let Some(t) = g.network_tracks.get_mut(wire_id) {
                                        t.status = Some(status);
                                        t.headers = lower_headers.clone();
                                        t.response_emitted = true;
                                    }
                                    g.push_event(
                                        "response",
                                        json!({
                                            "networkId": wire_id,
                                            "url": guard.url,
                                            "status": status,
                                            "headers": lower_headers,
                                        }),
                                    );
                                }
                                let should_emit_fin = g
                                    .network_tracks
                                    .get(wire_id)
                                    .map(|t| !t.finished_emitted)
                                    .unwrap_or(true);
                                if should_emit_fin {
                                    if let Some(t) = g.network_tracks.get_mut(wire_id) {
                                        t.finished_emitted = true;
                                    }
                                    if let Some(ref raw_net_id) = guard.network_id {
                                        g.inflight_requests.remove(&(
                                            guard.session_id.clone(),
                                            raw_net_id.clone(),
                                        ));
                                    }
                                    g.last_network_activity = Instant::now();
                                    g.push_event(
                                        "requestfinished",
                                        json!({ "networkId": wire_id }),
                                    );
                                    g.record_track_completed(wire_id);
                                }
                            }
                            if let Some(n) = notify_opt {
                                n.notify_waiters();
                            }
                            Ok(())
                        }
                        Err(e) => {
                            // Never mask a failed `Fulfill` as `Ok`: losing a mock during Fetch disable
                            // or target teardown must surface explicitly to the test (`P1-02`)!
                            let _ = transport
                                .send_command(
                                    Some(&guard.session_id),
                                    "Fetch.failRequest",
                                    json!({
                                        "requestId": guard.fetch_request_id,
                                        "errorReason": "Aborted",
                                    }),
                                    Some(Duration::from_secs(2)),
                                )
                                .await;
                            guard.state.store(4, Ordering::Release);
                            Err(e)
                        }
                    }
                }
                RouteDecision::Continue {
                    url,
                    method,
                    headers,
                    post_data_b64,
                } => {
                    let is_unmodified_passthrough = url.is_none()
                        && method.is_none()
                        && headers.is_none()
                        && post_data_b64.is_none();
                    let mut params = Map::new();
                    params.insert(
                        "requestId".into(),
                        Value::String(guard.fetch_request_id.clone()),
                    );
                    if let Some(u) = url {
                        params.insert("url".into(), Value::String(u));
                    }
                    if let Some(m) = method {
                        params.insert("method".into(), Value::String(m));
                    }
                    if let Some(hdrs) = headers {
                        let arr: Vec<Value> = hdrs
                            .into_iter()
                            .map(|(k, v)| json!({ "name": k, "value": v }))
                            .collect();
                        params.insert("headers".into(), Value::Array(arr));
                    }
                    if let Some(pd) = post_data_b64 {
                        params.insert("postData".into(), Value::String(pd));
                    }
                    match transport
                        .send_command(
                            Some(&guard.session_id),
                            "Fetch.continueRequest",
                            Value::Object(params),
                            timeout,
                        )
                        .await
                    {
                        Ok(_) => {
                            guard.state.store(2, Ordering::Release);
                            Ok(())
                        }
                        Err(e) => {
                            let msg = e.to_string();
                            let (page_closed, route_enabled, current_route_epoch) = {
                                let g = page_arc.lock();
                                (g.closed, g.route_enabled, g.route_epoch)
                            };
                            let disabled_after_pause = !page_closed
                                && (!route_enabled || guard.route_epoch < current_route_epoch);
                            if is_unmodified_passthrough
                                && (msg.contains("Invalid InterceptionId")
                                    || (disabled_after_pause
                                        && msg.contains("Fetch domain is not enabled")))
                            {
                                // Unmodified auto-passthrough whose request was already cancelled
                                // by Blink (`AbortController` / navigation) or resumed by `Fetch.disable` (`P1-02`).
                                guard.state.store(3, Ordering::Release);
                                Ok(())
                            } else {
                                let _ = transport
                                    .send_command(
                                        Some(&guard.session_id),
                                        "Fetch.failRequest",
                                        json!({
                                            "requestId": guard.fetch_request_id,
                                            "errorReason": "Aborted",
                                        }),
                                        Some(Duration::from_secs(2)),
                                    )
                                    .await;
                                guard.state.store(4, Ordering::Release);
                                Err(e)
                            }
                        }
                    }
                }
                RouteDecision::Abort { error_reason } => {
                    let reason = error_reason.unwrap_or_else(|| "Failed".to_string());
                    match transport
                        .send_command(
                            Some(&guard.session_id),
                            "Fetch.failRequest",
                            json!({
                                "requestId": guard.fetch_request_id,
                                "errorReason": reason,
                            }),
                            timeout,
                        )
                        .await
                    {
                        Ok(_) => {
                            guard.state.store(2, Ordering::Release);
                            Ok(())
                        }
                        Err(e) => {
                            let already_failed = guard
                                .logical_wire_id
                                .as_ref()
                                .and_then(|wid| {
                                    page_arc
                                        .lock()
                                        .network_tracks
                                        .get(wid)
                                        .and_then(|t| t.failed_error.clone())
                                })
                                .is_some();
                            if already_failed && e.to_string().contains("Invalid InterceptionId") {
                                guard.state.store(3, Ordering::Release);
                                Ok(())
                            } else {
                                guard.state.store(4, Ordering::Release);
                                Err(e)
                            }
                        }
                    }
                }
            };
            let _ = done_tx.send(res);
        });
        done_rx.await.map_err(|_| CdpError::ConnectionClosed)?
    }

    pub async fn get_response_body(
        &self,
        page_id: u64,
        network_id: &str,
    ) -> Result<Vec<u8>, CdpError> {
        let page = self
            .pages
            .lock()
            .get(&page_id)
            .cloned()
            .ok_or_else(|| CdpError::InvalidInput(format!("unknown page_id {page_id}")))?;
        let notify = self
            .page_notifies
            .lock()
            .get(&page_id)
            .cloned()
            .unwrap_or_else(|| Arc::new(Notify::new()));

        let wait_deadline = Instant::now() + Duration::from_secs(15);
        let untracked_deadline = Instant::now() + Duration::from_millis(300);

        let (sid, status_opt) = loop {
            let notified = notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let g = page.lock();
                if let Some(cached) = g.fulfilled_bodies.get(network_id) {
                    return Ok(cached.body.clone());
                }
                if g.closed || g.crashed {
                    return Err(CdpError::ConnectionClosed);
                }
                if let Some(track) = g.network_tracks.get(network_id) {
                    if let Some(ref err) = track.failed_error {
                        return Err(CdpError::ProtocolError {
                            code: -32000,
                            message: format!("Response body unavailable: {err}"),
                        });
                    }
                    if track.finished_emitted {
                        let use_sid = if track.session_id.is_empty() {
                            g.main_session_id.clone()
                        } else {
                            track.session_id.clone()
                        };
                        break (use_sid, track.status);
                    }
                } else if Instant::now() >= untracked_deadline {
                    break (g.main_session_id.clone(), None);
                }
            }

            let now = Instant::now();
            if now >= wait_deadline {
                let g = page.lock();
                break (g.main_session_id.clone(), None);
            }
            let _ = tokio::time::timeout(
                (wait_deadline - now).min(Duration::from_millis(50)),
                notified,
            )
            .await;
        };

        let (parsed_sid, raw_cdp_id) = parse_wire_net_id(network_id);
        let eff_sid = parsed_sid.map(ToOwned::to_owned).unwrap_or(sid);

        let res = match self
            .transport
            .send_command(
                Some(&eff_sid),
                "Network.getResponseBody",
                json!({ "requestId": raw_cdp_id }),
                Some(Duration::from_secs(5)),
            )
            .await
        {
            Ok(val) => val,
            Err(CdpError::ProtocolError {
                code: -32000,
                ref message,
            }) if message.contains("No data found")
                || message.contains("No resource with given identifier") =>
            {
                if matches!(status_opt, Some(204 | 301 | 302 | 303 | 304 | 307 | 308)) {
                    return Ok(Vec::new());
                }
                let late_notified = notify.notified();
                tokio::pin!(late_notified);
                late_notified.as_mut().enable();
                if let Some(failed) = page
                    .lock()
                    .network_tracks
                    .get(network_id)
                    .and_then(|t| t.failed_error.clone())
                {
                    return Err(CdpError::ProtocolError {
                        code: -32000,
                        message: format!("Response body unavailable: {failed}"),
                    });
                }
                let _ = tokio::time::timeout(Duration::from_millis(20), late_notified).await;
                let g = page.lock();
                if g.closed || g.crashed {
                    return Err(CdpError::ProtocolError {
                        code: -32000,
                        message: "Response body unavailable: net::ERR_ABORTED".into(),
                    });
                }
                if let Some(failed) = g
                    .network_tracks
                    .get(network_id)
                    .and_then(|t| t.failed_error.clone())
                {
                    return Err(CdpError::ProtocolError {
                        code: -32000,
                        message: format!("Response body unavailable: {failed}"),
                    });
                }
                return Err(CdpError::ProtocolError {
                    code: -32000,
                    message: message.clone(),
                });
            }
            Err(err) => return Err(err),
        };
        let body_str = res.get("body").and_then(Value::as_str).unwrap_or("");
        let is_b64 = res
            .get("base64Encoded")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if is_b64 {
            Ok(base64_decode(body_str).unwrap_or_default())
        } else {
            Ok(body_str.as_bytes().to_vec())
        }
    }

    pub async fn goto(
        &self,
        page_id: u64,
        url: &str,
        wait_until: &str,
        timeout: Duration,
    ) -> Result<Value, CdpError> {
        self.goto_inner(page_id, url, wait_until, timeout).await
    }

    async fn goto_inner(
        &self,
        page_id: u64,
        url: &str,
        wait_until: &str,
        timeout: Duration,
    ) -> Result<Value, CdpError> {
        let deadline = Instant::now() + timeout;
        let page = self
            .get_page(page_id)
            .ok_or_else(|| CdpError::InvalidInput(format!("unknown page_id {page_id}")))?;
        let notify = self
            .page_notify(page_id)
            .ok_or(CdpError::ConnectionClosed)?;
        let (sid, baseline_dcl, baseline_load, baseline_gen) = {
            let mut g = page.lock();
            for t in g.network_tracks.values_mut() {
                t.is_main_document = false;
            }
            (
                g.main_session_id.clone(),
                g.dom_content_loaded_seq,
                g.load_seq,
                g.doc_generation,
            )
        };

        let t0 = Instant::now();
        let nav_res = self
            .transport
            .send_command(
                Some(&sid),
                "Page.navigate",
                json!({ "url": url }),
                Some(deadline.saturating_duration_since(Instant::now())),
            )
            .await?;
        self.last_cdp_rtt_us
            .store(t0.elapsed().as_micros() as u64, Ordering::Release);

        if let Some(err_text) = nav_res.get("errorText").and_then(Value::as_str)
            && !err_text.is_empty()
            && err_text != "net::ERR_ABORTED"
        {
            return Err(CdpError::ProtocolError {
                code: -32000,
                message: format!("Page.navigate({url}) failed: {err_text}"),
            });
        }

        let loader_id = nav_res
            .get("loaderId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);

        if let Some(ref lid) = loader_id {
            self.wait_navigation_lifecycle(
                page_id,
                &notify,
                deadline,
                wait_until,
                Some(lid.as_str()),
                baseline_dcl,
                baseline_load,
                baseline_gen,
            )
            .await?;
        }

        Ok(self.collect_navigation_response(page_id, loader_id.as_deref()))
    }

    pub async fn reload(
        &self,
        page_id: u64,
        wait_until: &str,
        timeout: Duration,
    ) -> Result<Value, CdpError> {
        let deadline = Instant::now() + timeout;
        let page = self
            .get_page(page_id)
            .ok_or_else(|| CdpError::InvalidInput(format!("unknown page_id {page_id}")))?;
        let notify = self
            .page_notify(page_id)
            .ok_or(CdpError::ConnectionClosed)?;
        let (sid, baseline_dcl, baseline_load, baseline_gen) = {
            let mut g = page.lock();
            for t in g.network_tracks.values_mut() {
                t.is_main_document = false;
            }
            g.current_doc_dcl = false;
            g.current_doc_load = false;
            (
                g.main_session_id.clone(),
                g.dom_content_loaded_seq,
                g.load_seq,
                g.doc_generation,
            )
        };

        self.transport
            .send_command(
                Some(&sid),
                "Page.reload",
                json!({}),
                Some(deadline.saturating_duration_since(Instant::now())),
            )
            .await?;

        self.wait_navigation_lifecycle(
            page_id,
            &notify,
            deadline,
            wait_until,
            None,
            baseline_dcl,
            baseline_load,
            baseline_gen,
        )
        .await?;

        Ok(self.collect_navigation_response(page_id, None))
    }

    pub async fn wait_for_load_state(
        &self,
        page_id: u64,
        state: &str,
        timeout: Duration,
    ) -> Result<(), CdpError> {
        let deadline = Instant::now() + timeout;
        let notify = self
            .page_notify(page_id)
            .ok_or(CdpError::ConnectionClosed)?;
        match state {
            "domcontentloaded" => {
                self.wait_page_predicate(
                    page_id,
                    &notify,
                    deadline,
                    "waitForLoadState(domcontentloaded)",
                    |g| g.current_doc_dcl || g.current_doc_load,
                )
                .await
            }
            "networkidle" => {
                // Independent 500 ms quiet-window contract (`docs/04` §2.3, `R2-P2-03`)!
                self.wait_for_network_idle(page_id, deadline).await
            }
            _ => {
                self.wait_page_predicate(
                    page_id,
                    &notify,
                    deadline,
                    "waitForLoadState(load)",
                    |g| g.current_doc_load,
                )
                .await
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn wait_navigation_lifecycle(
        &self,
        page_id: u64,
        notify: &Notify,
        deadline: Instant,
        wait_until: &str,
        loader_id: Option<&str>,
        baseline_dcl: u64,
        baseline_load: u64,
        baseline_gen: u64,
    ) -> Result<(), CdpError> {
        // When `loader_id` is known, require exact loader matching; when `None` (reload), require a brand-new
        // document generation (`g.doc_generation > baseline_gen`) so stale prior-document counters never match (`R3-P2-03`)!
        let _ = (baseline_dcl, baseline_load);
        let has_dcl = |g: &PageState| match loader_id {
            Some(lid) => g.dcl_loaders.contains(lid) || g.load_loaders.contains(lid),
            None => g.doc_generation > baseline_gen && (g.current_doc_dcl || g.current_doc_load),
        };
        let has_load = |g: &PageState| match loader_id {
            Some(lid) => g.load_loaders.contains(lid),
            None => g.doc_generation > baseline_gen && g.current_doc_load,
        };
        match wait_until {
            "commit" => Ok(()),
            "domcontentloaded" => {
                self.wait_page_predicate(
                    page_id,
                    notify,
                    deadline,
                    "goto(domcontentloaded)",
                    has_dcl,
                )
                .await
            }
            "networkidle" => {
                self.wait_page_predicate(page_id, notify, deadline, "goto(load)", has_load)
                    .await?;
                self.wait_for_network_idle(page_id, deadline).await
            }
            _ => {
                self.wait_page_predicate(page_id, notify, deadline, "goto(load)", has_load)
                    .await
            }
        }
    }

    fn collect_navigation_response(&self, page_id: u64, loader_id: Option<&str>) -> Value {
        let Some(page) = self.get_page(page_id) else {
            return json!({ "url": "", "hasResponse": false, "networkId": null });
        };
        let g = page.lock();
        if g.current_url.starts_with("data:") || g.current_url.starts_with("about:") {
            return json!({
                "url": g.current_url,
                "hasResponse": false,
                "networkId": null,
            });
        }
        let mut doc_resp: Option<(&String, &NetworkTrack, u16)> = None;
        if let Some(lid) = loader_id {
            for (wid, t) in &g.network_tracks {
                if (wid == lid || t.loader_id.as_deref() == Some(lid))
                    && t.is_main_document
                    && let Some(st) = t.status
                    && doc_resp.is_none_or(|(_, prev_t, _)| t.hop_index >= prev_t.hop_index)
                {
                    doc_resp = Some((wid, t, st));
                }
            }
        }
        if doc_resp.is_none() {
            for (wid, t) in &g.network_tracks {
                if t.is_main_document
                    && let Some(st) = t.status
                    && doc_resp.is_none_or(|(_, prev_t, _)| t.hop_index >= prev_t.hop_index)
                {
                    doc_resp = Some((wid, t, st));
                }
            }
        }

        match doc_resp {
            Some((wid, track, status)) => {
                let resolved_url = if g.current_url.is_empty() {
                    track.url.clone()
                } else {
                    g.current_url.clone()
                };
                json!({
                    "url": resolved_url,
                    "hasResponse": true,
                    "status": status,
                    "headers": track.headers,
                    "networkId": wid,
                })
            }
            None => json!({
                "url": g.current_url,
                "hasResponse": false,
                "networkId": null,
            }),
        }
    }

    pub async fn navigate_history(
        &self,
        page_id: u64,
        delta: isize,
        timeout: Duration,
    ) -> Result<Value, CdpError> {
        let deadline = Instant::now() + timeout;
        let page = self
            .get_page(page_id)
            .ok_or_else(|| CdpError::InvalidInput(format!("unknown page_id {page_id}")))?;
        let notify = self
            .page_notify(page_id)
            .ok_or(CdpError::ConnectionClosed)?;
        let (sid, base_load, base_within) = {
            let g = page.lock();
            (g.main_session_id.clone(), g.load_seq, g.within_doc_nav_seq)
        };

        let hist = self
            .transport
            .send_command(
                Some(&sid),
                "Page.getNavigationHistory",
                json!({}),
                Some(Duration::from_secs(5)),
            )
            .await?;
        let cur = hist
            .get("currentIndex")
            .and_then(Value::as_i64)
            .unwrap_or(0) as isize;
        let entries = hist
            .get("entries")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let target_idx = cur + delta;
        if target_idx < 0 || (target_idx as usize) >= entries.len() {
            return Ok(Value::Null);
        }
        let entry_id = entries[target_idx as usize]
            .get("id")
            .and_then(Value::as_i64)
            .ok_or_else(|| CdpError::InvalidInput("missing history entry id".into()))?;

        {
            let mut g = page.lock();
            for t in g.network_tracks.values_mut() {
                t.is_main_document = false;
            }
        }

        self.transport
            .send_command(
                Some(&sid),
                "Page.navigateToHistoryEntry",
                json!({ "entryId": entry_id }),
                Some(Duration::from_secs(5)),
            )
            .await?;

        self.wait_page_predicate(page_id, &notify, deadline, "navigateHistory", |g| {
            g.within_doc_nav_seq > base_within || g.load_seq > base_load
        })
        .await?;

        let cross_doc = {
            let g = page.lock();
            g.load_seq > base_load
        };
        if cross_doc {
            Ok(self.collect_navigation_response(page_id, None))
        } else {
            Ok(json!({
                "url": self.current_url(page_id)?,
                "hasResponse": false,
                "networkId": null,
            }))
        }
    }

    pub async fn wait_for_network_idle(
        &self,
        page_id: u64,
        deadline: Instant,
    ) -> Result<(), CdpError> {
        let quiet = Duration::from_millis(500);
        let notify = self
            .page_notifies
            .lock()
            .get(&page_id)
            .cloned()
            .ok_or(CdpError::ConnectionClosed)?;
        loop {
            let now = Instant::now();
            if now >= deadline {
                return Err(CdpError::CommandTimeout {
                    method: "waitForLoadState(networkidle)".into(),
                    timeout_ms: 0,
                });
            }
            let notified = notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let wait_rem = {
                let page = self
                    .pages
                    .lock()
                    .get(&page_id)
                    .cloned()
                    .ok_or(CdpError::ConnectionClosed)?;
                let g = page.lock();
                if g.closed || g.crashed {
                    return Err(CdpError::ConnectionClosed);
                }
                if g.inflight_requests.is_empty() {
                    let elapsed = now.saturating_duration_since(g.last_network_activity);
                    if elapsed >= quiet {
                        return Ok(());
                    }
                    Some(quiet - elapsed)
                } else {
                    None
                }
            };
            let sleep_dur = match wait_rem {
                Some(rem) => rem.min(deadline.saturating_duration_since(now)),
                None => deadline
                    .saturating_duration_since(now)
                    .min(Duration::from_millis(50)),
            };
            let _ = tokio::time::timeout(sleep_dur, notified).await;
        }
    }

    async fn wait_page_predicate<F>(
        &self,
        page_id: u64,
        notify: &Notify,
        deadline: Instant,
        label: &str,
        mut pred: F,
    ) -> Result<(), CdpError>
    where
        F: FnMut(&PageState) -> bool,
    {
        loop {
            let notified = notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let page = self
                    .pages
                    .lock()
                    .get(&page_id)
                    .cloned()
                    .ok_or(CdpError::ConnectionClosed)?;
                let g = page.lock();
                if g.closed || g.crashed {
                    return Err(CdpError::ConnectionClosed);
                }
                if pred(&g) {
                    return Ok(());
                }
            }
            let now = Instant::now();
            if now >= deadline {
                return Err(CdpError::CommandTimeout {
                    method: label.to_string(),
                    timeout_ms: 0,
                });
            }
            let _ = tokio::time::timeout(deadline - now, notified).await;
        }
    }

    pub async fn eval_in_world(
        &self,
        page_id: u64,
        isolated: bool,
        expression: &str,
        return_by_value: bool,
        timeout: Duration,
    ) -> Result<Value, CdpError> {
        self.eval_in_frame(
            page_id,
            None,
            isolated,
            expression,
            return_by_value,
            timeout,
        )
        .await
    }

    pub async fn eval_in_frame(
        &self,
        page_id: u64,
        frame_id: Option<&str>,
        isolated: bool,
        expression: &str,
        return_by_value: bool,
        timeout: Duration,
    ) -> Result<Value, CdpError> {
        self.eval_in_frame_inner(
            page_id,
            frame_id,
            isolated,
            expression,
            return_by_value,
            timeout,
        )
        .await
    }

    async fn resolve_world_context(
        &self,
        page_id: u64,
        frame_id: Option<&str>,
        isolated: bool,
        timeout: Duration,
    ) -> Result<(String, Option<i64>), CdpError> {
        let page = self
            .get_page(page_id)
            .ok_or_else(|| CdpError::InvalidInput(format!("unknown page_id {page_id}")))?;
        let (sid, target_fid, is_child_frame, maybe_ctx) = {
            let g = page.lock();
            if g.closed || g.crashed {
                return Err(CdpError::ConnectionClosed);
            }
            match frame_id.filter(|f| !f.is_empty() && *f != g.main_frame_id) {
                None => {
                    let key = (g.main_session_id.clone(), g.main_frame_id.clone());
                    let ctx = if isolated {
                        g.isolated_contexts.get(&key).copied()
                    } else {
                        g.main_contexts.get(&key).copied()
                    };
                    (
                        g.main_session_id.clone(),
                        g.main_frame_id.clone(),
                        false,
                        ctx,
                    )
                }
                Some(fid) => {
                    let map = if isolated {
                        &g.isolated_contexts
                    } else {
                        &g.main_contexts
                    };
                    if let Some(((found_sid, _), &cid)) =
                        map.iter().find(|((_, f), _)| f.as_str() == fid)
                    {
                        (found_sid.clone(), fid.to_string(), true, Some(cid))
                    } else if let Some(((found_sid, _), _)) =
                        g.main_contexts.iter().find(|((_, f), _)| f.as_str() == fid)
                    {
                        (found_sid.clone(), fid.to_string(), true, None)
                    } else {
                        (g.main_session_id.clone(), fid.to_string(), true, None)
                    }
                }
            }
        };

        let ctx_id = if isolated {
            match maybe_ctx {
                Some(id) => Some(id),
                None => {
                    let world = {
                        let _iso_guard = ManualIsoCreationGuard::enter(Arc::clone(&page));
                        self.transport
                            .send_command(
                                Some(&sid),
                                "Page.createIsolatedWorld",
                                json!({
                                    "frameId": target_fid,
                                    "worldName": ISOLATED_WORLD_NAME,
                                    "grantUniveralAccess": true,
                                }),
                                Some(timeout),
                            )
                            .await?
                    };
                    let id = world
                        .get("executionContextId")
                        .and_then(Value::as_i64)
                        .ok_or_else(|| {
                            CdpError::InvalidInput("missing isolated contextId".into())
                        })?;
                    let _iso_reg_guard = ManualIsoCreationGuard::enter(Arc::clone(&page));
                    self.register_exec_context(&sid, id, page_id, &target_fid, true, false);
                    Some(id)
                }
            }
        } else if is_child_frame && maybe_ctx.is_none() {
            // Never fall back to evaluating without `contextId` on a child frame (`P2-06`)!
            let world = self
                .transport
                .send_command(
                    Some(&sid),
                    "Page.createIsolatedWorld",
                    json!({
                        "frameId": target_fid,
                        "worldName": format!("{ISOLATED_WORLD_NAME}_child"),
                        "grantUniveralAccess": true,
                    }),
                    Some(timeout),
                )
                .await
                .map_err(|e| {
                    CdpError::InvalidInput(format!(
                        "child frame {target_fid} execution context unavailable: {e}"
                    ))
                })?;
            let id = world
                .get("executionContextId")
                .and_then(Value::as_i64)
                .ok_or_else(|| {
                    CdpError::InvalidInput(format!(
                        "child frame {target_fid} execution context missing"
                    ))
                })?;
            Some(id)
        } else {
            maybe_ctx
        };

        if isolated
            && !self.microkernel_source.is_empty()
            && let Some(cid) = ctx_id
            && page.lock().injected_iso_contexts.insert((sid.clone(), cid))
        {
            // Evaluate as an identical fixed string so V8's per-Isolate CompilationCache
            // hits 100% across recycled navigations without allocating new bytecode!
            let _ = self
                .transport
                .send_command(
                    Some(&sid),
                    "Runtime.evaluate",
                    json!({
                        "contextId": cid,
                        "expression": self.microkernel_source,
                        "returnByValue": true,
                    }),
                    Some(timeout),
                )
                .await;
        }

        Ok((sid, ctx_id))
    }

    async fn eval_in_frame_inner(
        &self,
        page_id: u64,
        frame_id: Option<&str>,
        isolated: bool,
        expression: &str,
        return_by_value: bool,
        timeout: Duration,
    ) -> Result<Value, CdpError> {
        let (sid, ctx_id) = self
            .resolve_world_context(page_id, frame_id, isolated, timeout)
            .await?;

        let target_frame_id = frame_id
            .filter(|f| !f.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| {
                self.get_page(page_id)
                    .map(|p| p.lock().main_frame_id.clone())
            })
            .unwrap_or_default();

        let mut params = Map::new();
        params.insert("expression".into(), Value::String(expression.to_string()));
        params.insert("awaitPromise".into(), Value::Bool(true));
        params.insert("returnByValue".into(), Value::Bool(return_by_value));
        if let Some(cid) = ctx_id {
            params.insert("contextId".into(), Value::Number(cid.into()));
        }

        let res = self
            .transport
            .send_command(
                Some(&sid),
                "Runtime.evaluate",
                Value::Object(params),
                Some(timeout),
            )
            .await?;

        if !return_by_value
            && let Some(obj_id) = res.pointer("/result/objectId").and_then(Value::as_str)
        {
            let doc_gen = self
                .get_page(page_id)
                .map(|p| p.lock().doc_generation)
                .unwrap_or(0);
            self.remote_objects.lock().insert(
                (page_id, obj_id.to_string()),
                RemoteHandleOrigin {
                    page_id,
                    doc_generation: doc_gen,
                    session_id: sid,
                    frame_id: target_frame_id,
                },
            );
        }
        Ok(res)
    }

    /// Invokes a microkernel method inside `__playweft_world__` via `Runtime.callFunctionOn`
    /// with a single static `functionDeclaration` so V8 never parses/compiles per-call scripts.
    pub async fn call_pw_fn(
        &self,
        page_id: u64,
        fn_name: &str,
        fn_args: &[Value],
        return_by_value: bool,
        timeout: Duration,
    ) -> Result<Value, CdpError> {
        let (sid, ctx_id) = self
            .resolve_world_context(page_id, None, true, timeout)
            .await?;
        let cid =
            ctx_id.ok_or_else(|| CdpError::InvalidInput("missing isolated contextId".into()))?;

        let mut cdp_args = Vec::with_capacity(1 + fn_args.len());
        cdp_args.push(json!({ "value": fn_name }));
        for a in fn_args {
            cdp_args.push(json!({ "value": a }));
        }

        self.transport
            .send_command(
                Some(&sid),
                "Runtime.callFunctionOn",
                json!({
                    "executionContextId": cid,
                    "functionDeclaration": "function(fn, a, b, c, d) { return globalThis.__pw[fn](a, b, c, d); }",
                    "arguments": cdp_args,
                    "awaitPromise": true,
                    "returnByValue": return_by_value,
                }),
                Some(timeout),
            )
            .await
    }

    /// Evaluates a Locator callback (`evaluate`, `evaluateHandle`, or `evaluateAll`) in the page's
    /// main world while running selector resolution strictly inside the hidden isolated world.
    #[allow(clippy::too_many_arguments)]
    pub async fn eval_locator_in_main_world(
        &self,
        page_id: u64,
        steps: Value,
        function_declaration: &str,
        has_arg: bool,
        arg: Value,
        is_all: bool,
        return_by_value: bool,
        timeout: Duration,
    ) -> Result<Value, CdpError> {
        let query_res = self
            .call_pw_fn(page_id, "queryAll", &[steps], false, timeout)
            .await?;
        if query_res.get("exceptionDetails").is_some() {
            return Ok(query_res);
        }
        let Some(arr_obj_id) = query_res
            .pointer("/result/objectId")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
        else {
            return Err(CdpError::InvalidInput(
                "queryAll did not return an array objectId".into(),
            ));
        };

        let (sid, main_ctx_opt) = self
            .resolve_world_context(page_id, None, false, timeout)
            .await?;

        let props_res = self
            .transport
            .send_command(
                Some(&sid),
                "Runtime.getProperties",
                json!({ "objectId": arr_obj_id, "ownProperties": true }),
                Some(timeout),
            )
            .await;
        let _ = self
            .transport
            .send_command(
                Some(&sid),
                "Runtime.releaseObject",
                json!({ "objectId": arr_obj_id }),
                Some(Duration::from_secs(2)),
            )
            .await;
        let props_val = props_res?;

        let mut indexed_iso_ids: Vec<(usize, String)> = Vec::new();
        if let Some(arr) = props_val.get("result").and_then(Value::as_array) {
            for entry in arr {
                if let Some(name) = entry.get("name").and_then(Value::as_str)
                    && let Ok(idx) = name.parse::<usize>()
                    && let Some(oid) = entry.pointer("/value/objectId").and_then(Value::as_str)
                {
                    indexed_iso_ids.push((idx, oid.to_string()));
                }
            }
        }
        indexed_iso_ids.sort_by_key(|(idx, _)| *idx);

        if !is_all && indexed_iso_ids.len() != 1 {
            let matched_len = indexed_iso_ids.len();
            for (_, oid) in indexed_iso_ids.drain(..) {
                let _ = self
                    .transport
                    .send_command(
                        Some(&sid),
                        "Runtime.releaseObject",
                        json!({ "objectId": oid }),
                        Some(Duration::from_secs(2)),
                    )
                    .await;
            }
            return Err(CdpError::InvalidInput(format!(
                "StrictModeViolationError: strict mode violation: resolved to {matched_len} elements",
            )));
        }

        let mut main_obj_ids: Vec<String> = Vec::with_capacity(indexed_iso_ids.len());
        for (_, iso_id) in indexed_iso_ids {
            let desc = self
                .transport
                .send_command(
                    Some(&sid),
                    "DOM.describeNode",
                    json!({ "objectId": iso_id, "depth": 0 }),
                    Some(timeout),
                )
                .await;
            let _ = self
                .transport
                .send_command(
                    Some(&sid),
                    "Runtime.releaseObject",
                    json!({ "objectId": iso_id }),
                    Some(Duration::from_secs(2)),
                )
                .await;
            let backend_node_id = desc?
                .pointer("/node/backendNodeId")
                .and_then(Value::as_i64)
                .ok_or_else(|| {
                    CdpError::InvalidInput("DOM.describeNode missing backendNodeId".into())
                })?;
            let mut resolve_params = json!({ "backendNodeId": backend_node_id });
            if let Some(mc) = main_ctx_opt {
                resolve_params["executionContextId"] = json!(mc);
            }
            let resolved = self
                .transport
                .send_command(Some(&sid), "DOM.resolveNode", resolve_params, Some(timeout))
                .await?;
            if let Some(moid) = resolved.pointer("/object/objectId").and_then(Value::as_str) {
                main_obj_ids.push(moid.to_string());
            }
        }

        let call_res = if !is_all {
            let target_id = main_obj_ids
                .first()
                .cloned()
                .ok_or_else(|| CdpError::InvalidInput("resolved main element missing".into()))?;
            let wrapped_fn = if has_arg {
                format!("function(__arg) {{ return ({function_declaration})(this, __arg); }}")
            } else {
                format!("function() {{ return ({function_declaration})(this); }}")
            };
            let arguments = if has_arg {
                vec![json!({ "value": arg })]
            } else {
                vec![]
            };
            self.transport
                .send_command(
                    Some(&sid),
                    "Runtime.callFunctionOn",
                    json!({
                        "objectId": target_id,
                        "functionDeclaration": wrapped_fn,
                        "arguments": arguments,
                        "awaitPromise": true,
                        "returnByValue": return_by_value,
                    }),
                    Some(timeout),
                )
                .await
        } else {
            let wrapped_fn = if has_arg {
                format!(
                    "function(__arg, ...__els) {{ return ({function_declaration})(__els, __arg); }}"
                )
            } else {
                format!("function(...__els) {{ return ({function_declaration})(__els); }}")
            };
            let mut arguments = Vec::with_capacity(main_obj_ids.len() + usize::from(has_arg));
            if has_arg {
                arguments.push(json!({ "value": arg }));
            }
            for mid in &main_obj_ids {
                arguments.push(json!({ "objectId": mid }));
            }
            if let Some(mc) = main_ctx_opt {
                self.transport
                    .send_command(
                        Some(&sid),
                        "Runtime.callFunctionOn",
                        json!({
                            "executionContextId": mc,
                            "functionDeclaration": wrapped_fn,
                            "arguments": arguments,
                            "awaitPromise": true,
                            "returnByValue": return_by_value,
                        }),
                        Some(timeout),
                    )
                    .await
            } else {
                let win = self
                    .transport
                    .send_command(
                        Some(&sid),
                        "Runtime.evaluate",
                        json!({ "expression": "globalThis", "returnByValue": false }),
                        Some(timeout),
                    )
                    .await?;
                let win_id = win
                    .pointer("/result/objectId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        CdpError::InvalidInput("failed to resolve main globalThis".into())
                    })?
                    .to_string();
                let r = self
                    .transport
                    .send_command(
                        Some(&sid),
                        "Runtime.callFunctionOn",
                        json!({
                            "objectId": win_id,
                            "functionDeclaration": wrapped_fn,
                            "arguments": arguments,
                            "awaitPromise": true,
                            "returnByValue": return_by_value,
                        }),
                        Some(timeout),
                    )
                    .await;
                let _ = self
                    .transport
                    .send_command(
                        Some(&sid),
                        "Runtime.releaseObject",
                        json!({ "objectId": win_id }),
                        Some(Duration::from_secs(2)),
                    )
                    .await;
                r
            }
        };

        for mid in main_obj_ids {
            let _ = self
                .transport
                .send_command(
                    Some(&sid),
                    "Runtime.releaseObject",
                    json!({ "objectId": mid }),
                    Some(Duration::from_secs(2)),
                )
                .await;
        }

        let res = call_res?;
        if !return_by_value
            && let Some(new_obj_id) = res.pointer("/result/objectId").and_then(Value::as_str)
        {
            self.register_main_handle(page_id, new_obj_id.to_string());
        }
        Ok(res)
    }

    /// Registers a main-session remote handle (e.g. returned from `Runtime.getProperties`)
    /// bound to `(page_id, doc_generation)` (`R3-P1-10`).
    pub fn register_main_handle(&self, page_id: u64, object_id: String) {
        if let Some(page) = self.get_page(page_id) {
            let (doc_gen, sid, fid) = {
                let g = page.lock();
                if g.closed || g.crashed {
                    return;
                }
                (
                    g.doc_generation,
                    g.main_session_id.clone(),
                    g.main_frame_id.clone(),
                )
            };
            self.remote_objects.lock().insert(
                (page_id, object_id),
                RemoteHandleOrigin {
                    page_id,
                    doc_generation: doc_gen,
                    session_id: sid,
                    frame_id: fid,
                },
            );
        }
    }

    /// Resolves a remote handle strictly validating `(page_id, object_id)` ownership and document generation (`R3-P1-10`).
    fn resolve_handle_origin(
        &self,
        page_id: u64,
        object_id: &str,
    ) -> Result<RemoteHandleOrigin, CdpError> {
        let page = self
            .get_page(page_id)
            .ok_or_else(|| CdpError::InvalidInput(format!("unknown page_id {page_id}")))?;
        let cur_doc_gen = {
            let g = page.lock();
            if g.closed || g.crashed {
                return Err(CdpError::ConnectionClosed);
            }
            g.doc_generation
        };
        let Some(orig) = ({
            self.remote_objects
                .lock()
                .get(&(page_id, object_id.to_string()))
                .cloned()
        }) else {
            return Err(CdpError::InvalidInput(format!(
                "stale or foreign remote object handle for page_id {page_id}"
            )));
        };
        if orig.page_id != page_id || orig.doc_generation != cur_doc_gen {
            self.remote_objects
                .lock()
                .remove(&(page_id, object_id.to_string()));
            return Err(CdpError::InvalidInput(format!(
                "stale remote object handle (doc generation mismatch) for page_id {page_id}"
            )));
        }
        Ok(orig)
    }

    pub async fn call_function_on_handle(
        &self,
        page_id: u64,
        object_id: &str,
        function_declaration: &str,
        arg: Value,
        return_by_value: bool,
        timeout: Duration,
    ) -> Result<Value, CdpError> {
        let origin = self.resolve_handle_origin(page_id, object_id)?;
        let args = if arg.is_null() {
            vec![]
        } else {
            vec![json!({ "value": arg })]
        };
        let res = self
            .transport
            .send_command(
                Some(&origin.session_id),
                "Runtime.callFunctionOn",
                json!({
                    "objectId": object_id,
                    "functionDeclaration": function_declaration,
                    "arguments": args,
                    "awaitPromise": true,
                    "returnByValue": return_by_value,
                }),
                Some(timeout),
            )
            .await?;
        if !return_by_value
            && let Some(new_obj_id) = res.pointer("/result/objectId").and_then(Value::as_str)
        {
            self.remote_objects
                .lock()
                .insert((page_id, new_obj_id.to_string()), origin);
        }
        Ok(res)
    }

    /// Resolves `ownerFrameId` and `contentFrameId` through the handle's true originating CDP session (`R2-P2-06`).
    pub async fn describe_element_frames(
        &self,
        page_id: u64,
        object_id: &str,
        timeout: Duration,
    ) -> Result<Value, CdpError> {
        let origin = self.resolve_handle_origin(page_id, object_id)?;
        let desc = self
            .transport
            .send_command(
                Some(&origin.session_id),
                "DOM.describeNode",
                json!({
                    "objectId": object_id,
                    "depth": 0,
                    "pierce": true,
                }),
                Some(timeout),
            )
            .await?;
        let node = desc.get("node").cloned().unwrap_or(Value::Null);
        let node_name = node
            .get("nodeName")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_uppercase();
        let is_frame_el = node_name == "IFRAME" || node_name == "FRAME";
        let owner_fid = origin.frame_id.as_str();
        let content_fid = if is_frame_el {
            node.pointer("/contentDocument/frameId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    node.get("frameId")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty() && *s != owner_fid)
                })
        } else {
            None
        };
        Ok(json!({
            "ownerFrameId": owner_fid,
            "contentFrameId": content_fid,
            "sessionId": origin.session_id,
        }))
    }

    pub async fn release_handle(&self, page_id: u64, object_id: &str) -> Result<(), CdpError> {
        let Some(origin) = ({
            self.remote_objects
                .lock()
                .remove(&(page_id, object_id.to_string()))
        }) else {
            return Ok(());
        };
        self.transport
            .send_command(
                Some(&origin.session_id),
                "Runtime.releaseObject",
                json!({ "objectId": object_id }),
                Some(Duration::from_secs(2)),
            )
            .await
            .map(|_| ())
    }

    fn remaining_input_timeout(
        deadline: Option<Instant>,
        op_name: &str,
    ) -> Result<Option<Duration>, CdpError> {
        let Some(dl) = deadline else {
            return Ok(None);
        };
        let rem = dl.saturating_duration_since(Instant::now());
        if rem.is_zero() {
            return Err(CdpError::CommandTimeout {
                method: op_name.to_string(),
                timeout_ms: 0,
            });
        }
        Ok(Some(rem))
    }

    /// Dispatches physical CDP input strictly aligned with `docs/03` §4.1 and clamped to `deadline` (`R3-P1-08`).
    pub async fn dispatch_input(
        &self,
        page_id: u64,
        action: InputAction,
        deadline: Option<Instant>,
    ) -> Result<(), CdpError> {
        let page = self
            .get_page(page_id)
            .ok_or_else(|| CdpError::InvalidInput(format!("unknown page_id {page_id}")))?;
        let (sid, has_touch) = {
            let g = page.lock();
            (g.main_session_id.clone(), g.has_touch)
        };
        let timeout = Self::remaining_input_timeout(deadline, "Input.dispatch")?;

        match action {
            InputAction::Click { x, y, button } => {
                let btn_bit = mouse_button_bit(&button);
                let f_move = self.transport.send_command(
                    Some(&sid),
                    "Input.dispatchMouseEvent",
                    json!({ "type": "mouseMoved", "x": x, "y": y, "button": "none", "buttons": 0 }),
                    timeout,
                );
                let f_down = self.transport.send_command(
                    Some(&sid),
                    "Input.dispatchMouseEvent",
                    json!({ "type": "mousePressed", "x": x, "y": y, "button": button, "buttons": btn_bit, "clickCount": 1 }),
                    timeout,
                );
                let f_up = self.transport.send_command(
                    Some(&sid),
                    "Input.dispatchMouseEvent",
                    json!({ "type": "mouseReleased", "x": x, "y": y, "button": button, "buttons": 0, "clickCount": 1 }),
                    timeout,
                );
                let (r1, r2, r3) = tokio::join!(f_move, f_down, f_up);
                r1?;
                r2?;
                r3?;
            }
            InputAction::MousePressRelease { x, y, button } => {
                let btn_bit = mouse_button_bit(&button);
                let f_down = self.transport.send_command(
                    Some(&sid),
                    "Input.dispatchMouseEvent",
                    json!({ "type": "mousePressed", "x": x, "y": y, "button": button, "buttons": btn_bit, "clickCount": 1 }),
                    timeout,
                );
                let f_up = self.transport.send_command(
                    Some(&sid),
                    "Input.dispatchMouseEvent",
                    json!({ "type": "mouseReleased", "x": x, "y": y, "button": button, "buttons": 0, "clickCount": 1 }),
                    timeout,
                );
                let (r1, r2) = tokio::join!(f_down, f_up);
                r1?;
                r2?;
            }
            InputAction::DblClick { x, y, button } => {
                let t_move = Self::remaining_input_timeout(deadline, "Input.dispatchMouseEvent")?;
                self.transport
                    .send_command(
                        Some(&sid),
                        "Input.dispatchMouseEvent",
                        json!({ "type": "mouseMoved", "x": x, "y": y, "button": "none", "buttons": 0 }),
                        t_move,
                    )
                    .await?;
                let btn_bit = mouse_button_bit(&button);
                for count in [1, 2] {
                    let t_down =
                        Self::remaining_input_timeout(deadline, "Input.dispatchMouseEvent")?;
                    self.transport
                        .send_command(
                            Some(&sid),
                            "Input.dispatchMouseEvent",
                            json!({ "type": "mousePressed", "x": x, "y": y, "button": button, "buttons": btn_bit, "clickCount": count }),
                            t_down,
                        )
                        .await?;
                    let t_up = match Self::remaining_input_timeout(
                        deadline,
                        "Input.dispatchMouseEvent",
                    ) {
                        Ok(t) => t,
                        Err(e) => {
                            let _ = self
                                .transport
                                .send_command(
                                    Some(&sid),
                                    "Input.dispatchMouseEvent",
                                    json!({ "type": "mouseReleased", "x": x, "y": y, "button": button, "buttons": 0, "clickCount": count }),
                                    Some(Duration::from_millis(250)),
                                )
                                .await;
                            return Err(e);
                        }
                    };
                    self.transport
                        .send_command(
                            Some(&sid),
                            "Input.dispatchMouseEvent",
                            json!({ "type": "mouseReleased", "x": x, "y": y, "button": button, "buttons": 0, "clickCount": count }),
                            t_up,
                        )
                        .await?;
                }
            }
            InputAction::MouseDblPressRelease { x, y, button } => {
                let btn_bit = mouse_button_bit(&button);
                for count in [1, 2] {
                    let t_down =
                        Self::remaining_input_timeout(deadline, "Input.dispatchMouseEvent")?;
                    self.transport
                        .send_command(
                            Some(&sid),
                            "Input.dispatchMouseEvent",
                            json!({ "type": "mousePressed", "x": x, "y": y, "button": button, "buttons": btn_bit, "clickCount": count }),
                            t_down,
                        )
                        .await?;
                    let t_up = match Self::remaining_input_timeout(
                        deadline,
                        "Input.dispatchMouseEvent",
                    ) {
                        Ok(t) => t,
                        Err(e) => {
                            let _ = self
                                .transport
                                .send_command(
                                    Some(&sid),
                                    "Input.dispatchMouseEvent",
                                    json!({ "type": "mouseReleased", "x": x, "y": y, "button": button, "buttons": 0, "clickCount": count }),
                                    Some(Duration::from_millis(250)),
                                )
                                .await;
                            return Err(e);
                        }
                    };
                    self.transport
                        .send_command(
                            Some(&sid),
                            "Input.dispatchMouseEvent",
                            json!({ "type": "mouseReleased", "x": x, "y": y, "button": button, "buttons": 0, "clickCount": count }),
                            t_up,
                        )
                        .await?;
                }
            }
            InputAction::Tap { x, y } => {
                if !has_touch {
                    return Err(CdpError::InvalidInput(
                        "locator.tap requires BrowserContext with hasTouch: true".into(),
                    ));
                }
                let t_start = Self::remaining_input_timeout(deadline, "Input.dispatchTouchEvent")?;
                self.transport
                    .send_command(
                        Some(&sid),
                        "Input.dispatchTouchEvent",
                        json!({
                            "type": "touchStart",
                            "touchPoints": [{ "x": x, "y": y, "id": 0 }],
                        }),
                        t_start,
                    )
                    .await?;
                let t_end =
                    match Self::remaining_input_timeout(deadline, "Input.dispatchTouchEvent") {
                        Ok(t) => t,
                        Err(e) => {
                            let _ = self
                                .transport
                                .send_command(
                                    Some(&sid),
                                    "Input.dispatchTouchEvent",
                                    json!({ "type": "touchEnd", "touchPoints": [] }),
                                    Some(Duration::from_millis(250)),
                                )
                                .await;
                            return Err(e);
                        }
                    };
                self.transport
                    .send_command(
                        Some(&sid),
                        "Input.dispatchTouchEvent",
                        json!({
                            "type": "touchEnd",
                            "touchPoints": [],
                        }),
                        t_end,
                    )
                    .await?;
            }
            InputAction::Hover { x, y } => {
                self.transport
                    .send_command(
                        Some(&sid),
                        "Input.dispatchMouseEvent",
                        json!({ "type": "mouseMoved", "x": x, "y": y, "button": "none", "buttons": 0 }),
                        timeout,
                    )
                    .await?;
            }
            InputAction::FillText { text } => {
                if text.is_empty() {
                    // Playwright sends `Delete` key for empty string fill (`docs/03` §4.1).
                    self.send_key_descriptor(&sid, lookup_us_key("Delete").unwrap(), deadline)
                        .await?;
                } else {
                    let t = Self::remaining_input_timeout(deadline, "Input.insertText")?;
                    self.transport
                        .send_command(Some(&sid), "Input.insertText", json!({ "text": text }), t)
                        .await?;
                }
            }
            InputAction::Press { key } => {
                if let Some(desc) = lookup_us_key(&key) {
                    self.send_key_descriptor(&sid, desc, deadline).await?;
                } else if key.chars().count() == 1 {
                    let ch = key.chars().next().unwrap();
                    if let Some(desc) = lookup_us_char(ch) {
                        self.send_key_descriptor(&sid, desc, deadline).await?;
                    } else {
                        let t = Self::remaining_input_timeout(deadline, "Input.insertText")?;
                        self.transport
                            .send_command(Some(&sid), "Input.insertText", json!({ "text": key }), t)
                            .await?;
                    }
                } else {
                    return Err(CdpError::InvalidInput(format!("unknown key: {key}")));
                }
            }
            InputAction::TypeText { text } => {
                for ch in text.chars() {
                    let t = Self::remaining_input_timeout(deadline, "Input.type")?;
                    if let Some(desc) = lookup_us_char(ch) {
                        self.send_key_descriptor(&sid, desc, deadline).await?;
                    } else {
                        // Non-US-layout characters (CJK, Emoji, accented) use `Input.insertText` (`docs/03` §4.1).
                        let mut buf = [0u8; 4];
                        let s = ch.encode_utf8(&mut buf);
                        self.transport
                            .send_command(Some(&sid), "Input.insertText", json!({ "text": s }), t)
                            .await?;
                    }
                }
            }
        }
        Ok(())
    }

    async fn send_key_descriptor(
        &self,
        sid: &str,
        desc: KeyDescriptor,
        deadline: Option<Instant>,
    ) -> Result<(), CdpError> {
        let down_type = if desc.text.is_empty() {
            "rawKeyDown"
        } else {
            "keyDown"
        };
        let t_down = Self::remaining_input_timeout(deadline, "Input.dispatchKeyEvent")?;
        self.transport
            .send_command(
                Some(sid),
                "Input.dispatchKeyEvent",
                json!({
                    "type": down_type,
                    "key": desc.key,
                    "code": desc.code,
                    "windowsVirtualKeyCode": desc.vk,
                    "nativeVirtualKeyCode": desc.vk,
                    "text": desc.text,
                    "unmodifiedText": desc.text,
                }),
                t_down,
            )
            .await?;
        let t_up = Self::remaining_input_timeout(deadline, "Input.dispatchKeyEvent")?;
        self.transport
            .send_command(
                Some(sid),
                "Input.dispatchKeyEvent",
                json!({
                    "type": "keyUp",
                    "key": desc.key,
                    "code": desc.code,
                    "windowsVirtualKeyCode": desc.vk,
                    "nativeVirtualKeyCode": desc.vk,
                }),
                t_up,
            )
            .await?;
        Ok(())
    }

    async fn event_loop(self: Arc<Self>, mut rx: mpsc::UnboundedReceiver<CdpEvent>) {
        while let Some(ev) = rx.recv().await {
            self.handle_cdp_event(ev).await;
        }
    }

    pub fn set_cdp_event_passthrough(&self, page_id: u64, enabled: bool) {
        if let Some(page) = self.get_page(page_id) {
            let mut g = page.lock();
            g.cdp_event_passthru = enabled;
            if enabled {
                g.non_recyclable_state = true;
            }
        }
    }

    pub fn mark_page_non_recyclable(&self, page_id: u64) {
        if let Some(page) = self.get_page(page_id) {
            page.lock().non_recyclable_state = true;
        }
    }

    pub async fn grant_permissions(
        self: &Arc<Self>,
        page_id: u64,
        permissions: &[String],
        origin: Option<&str>,
        timeout: Option<Duration>,
    ) -> Result<(), CdpError> {
        let bcid = self.browser_context_id(page_id)?;
        self.mark_page_non_recyclable(page_id);
        let mapped: Vec<String> = permissions
            .iter()
            .map(|p| map_playwright_permission_to_cdp(p))
            .collect();
        let mut params = Map::new();
        params.insert("browserContextId".into(), json!(bcid));
        params.insert("permissions".into(), json!(mapped));
        if let Some(orig) = origin
            && !orig.is_empty()
        {
            params.insert("origin".into(), json!(orig));
        }
        self.transport
            .send_command(
                None,
                "Browser.grantPermissions",
                Value::Object(params),
                timeout,
            )
            .await?;
        Ok(())
    }

    pub async fn clear_permissions(
        self: &Arc<Self>,
        page_id: u64,
        timeout: Option<Duration>,
    ) -> Result<(), CdpError> {
        let bcid = self.browser_context_id(page_id)?;
        self.mark_page_non_recyclable(page_id);
        self.transport
            .send_command(
                None,
                "Browser.resetPermissions",
                json!({ "browserContextId": bcid }),
                timeout,
            )
            .await?;
        Ok(())
    }

    pub async fn capture_screenshot(
        self: &Arc<Self>,
        page_id: u64,
        opts: &Value,
        timeout: Option<Duration>,
    ) -> Result<Value, CdpError> {
        let sid = self.main_session_id(page_id)?;
        let format = match opts.get("type").and_then(Value::as_str) {
            Some("jpeg") => "jpeg",
            _ => "png",
        };
        let mut params = Map::new();
        params.insert("format".into(), json!(format));
        params.insert("fromSurface".into(), json!(true));
        if format == "jpeg"
            && let Some(q) = opts.get("quality").and_then(Value::as_u64)
        {
            params.insert("quality".into(), json!(q.min(100)));
        }
        if opts.get("fullPage").and_then(Value::as_bool) == Some(true) {
            params.insert("captureBeyondViewport".into(), json!(true));
        }
        if let Some(clip) = opts.get("clip").and_then(Value::as_object) {
            let x = clip.get("x").and_then(Value::as_f64).unwrap_or(0.0);
            let y = clip.get("y").and_then(Value::as_f64).unwrap_or(0.0);
            let width = clip.get("width").and_then(Value::as_f64).unwrap_or(0.0);
            let height = clip.get("height").and_then(Value::as_f64).unwrap_or(0.0);
            let scale = clip.get("scale").and_then(Value::as_f64).unwrap_or(1.0);
            params.insert(
                "clip".into(),
                json!({ "x": x, "y": y, "width": width, "height": height, "scale": scale }),
            );
            params.insert("captureBeyondViewport".into(), json!(true));
        }

        let omit_bg = opts.get("omitBackground").and_then(Value::as_bool) == Some(true);
        if omit_bg {
            self.transport
                .send_command(
                    Some(&sid),
                    "Emulation.setDefaultBackgroundColorOverride",
                    json!({ "color": { "r": 0, "g": 0, "b": 0, "a": 0 } }),
                    timeout,
                )
                .await?;
        }
        let res = self
            .transport
            .send_command(
                Some(&sid),
                "Page.captureScreenshot",
                Value::Object(params),
                timeout,
            )
            .await;
        if omit_bg {
            let _ = self
                .transport
                .send_command(
                    Some(&sid),
                    "Emulation.setDefaultBackgroundColorOverride",
                    json!({}),
                    Some(Duration::from_secs(2)),
                )
                .await;
        }
        res
    }

    fn lookup_page_by_frame(&self, frame_id: &str) -> Option<u64> {
        let entries: Vec<(u64, Arc<Mutex<PageState>>)> = {
            self.pages
                .lock()
                .iter()
                .map(|(&pid, page)| (pid, Arc::clone(page)))
                .collect()
        };
        for (pid, page) in entries {
            if page.lock().main_frame_id == frame_id {
                return Some(pid);
            }
        }
        None
    }

    async fn handle_cdp_event(self: &Arc<Self>, ev: CdpEvent) {
        if let Some(ref sid) = ev.session_id
            && let Some(pid) = self.lookup_session_page(sid)
            && let Some(page) = self.get_page(pid)
        {
            let should_emit = {
                let mut g = page.lock();
                if g.cdp_event_passthru {
                    g.push_event(
                        "cdp_event",
                        json!({
                            "method": ev.method,
                            "params": ev.params,
                        }),
                    );
                    true
                } else {
                    false
                }
            };
            if should_emit {
                self.notify_page(pid);
            }
        }
        match ev.method.as_str() {
            "Target.targetCreated" => {
                if let Some(ti) = ev.params.get("targetInfo") {
                    let tid = ti.get("targetId").and_then(Value::as_str).unwrap_or("");
                    let bcid = ti
                        .get("browserContextId")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let ttype = ti.get("type").and_then(Value::as_str).unwrap_or("");
                    if !tid.is_empty() && !bcid.is_empty() {
                        if ttype == "page" {
                            let is_external =
                                self.target_inventory.lock().on_target_created(bcid, tid);
                            if is_external {
                                let opener_tid =
                                    ti.get("openerId").and_then(Value::as_str).unwrap_or("");
                                let opener_pid = if !opener_tid.is_empty() {
                                    self.target_to_page.lock().get(opener_tid).copied()
                                } else {
                                    None
                                }
                                .or_else(|| {
                                    self.context_to_pages
                                        .lock()
                                        .get(bcid)
                                        .and_then(|v| v.first().copied())
                                });
                                if let Some(opener_pid) = opener_pid {
                                    let popup_page_id = {
                                        let mut t2p = self.target_to_page.lock();
                                        if t2p.contains_key(tid) {
                                            None
                                        } else {
                                            let pid =
                                                self.next_page_id.fetch_add(1, Ordering::Relaxed);
                                            t2p.insert(tid.to_string(), pid);
                                            Some(pid)
                                        }
                                    };
                                    if let Some(popup_pid) = popup_page_id {
                                        let mux_c = Arc::clone(self);
                                        let bcid_owned = bcid.to_string();
                                        let tid_owned = tid.to_string();
                                        let init_url = ti
                                            .get("url")
                                            .and_then(Value::as_str)
                                            .unwrap_or("about:blank")
                                            .to_string();
                                        tokio::spawn(async move {
                                            mux_c
                                                .attach_popup_target(
                                                    opener_pid, popup_pid, bcid_owned, tid_owned,
                                                    init_url,
                                                )
                                                .await;
                                        });
                                    }
                                }
                            }
                        } else if matches!(
                            ttype,
                            "service_worker" | "shared_worker" | "iframe" | "webview"
                        ) {
                            self.target_inventory.lock().mark_non_recyclable(bcid);
                        }
                    }
                }
            }
            "Target.targetDestroyed" => {
                if let Some(tid) = ev.params.get("targetId").and_then(Value::as_str) {
                    let destroyed_pid = { self.target_to_page.lock().get(tid).copied() };
                    if let Some(pid) = destroyed_pid
                        && let Some(page) = self.get_page(pid)
                    {
                        let became_closed = {
                            let mut g = page.lock();
                            if !g.closed {
                                g.closed = true;
                                g.push_event("close", json!({ "reason": "target_destroyed" }));
                                true
                            } else {
                                false
                            }
                        };
                        if became_closed {
                            self.notify_page(pid);
                            self.notify_wake(pid);
                        }
                    }
                    let should_notify = self.target_inventory.lock().on_target_destroyed(tid);
                    if should_notify {
                        self.target_destroyed_notify.notify_waiters();
                    }
                }
            }
            "Target.attachedToTarget" => {
                let Some(child_sid) = ev.params.get("sessionId").and_then(Value::as_str) else {
                    return;
                };
                let target_info = ev.params.get("targetInfo").cloned().unwrap_or(Value::Null);
                let target_type = target_info
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or("other")
                    .to_string();
                let target_id = target_info
                    .get("targetId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();

                let by_target = { self.target_to_page.lock().get(&target_id).copied() };
                let owner_page = if target_type == "page" {
                    by_target
                } else {
                    by_target.or_else(|| {
                        ev.session_id
                            .as_ref()
                            .and_then(|parent_sid| self.lookup_session_page(parent_sid))
                    })
                };

                if let Some(pid) = owner_page {
                    {
                        self.session_to_page
                            .lock()
                            .insert(child_sid.to_string(), pid);
                    }
                    if let Some(page) = self.get_page(pid) {
                        let bcid_for_non_recycle = {
                            let mut g = page.lock();
                            g.sessions.insert(child_sid.to_string());
                            if target_type == "page" && g.main_session_id.is_empty() {
                                g.main_session_id = child_sid.to_string();
                            }
                            matches!(
                                target_type.as_str(),
                                "service_worker" | "shared_worker" | "iframe" | "webview"
                            )
                            .then(|| g.browser_context_id.clone())
                        };
                        if let Some(bcid) = bcid_for_non_recycle {
                            self.target_inventory.lock().mark_non_recyclable(&bcid);
                        }
                    }
                }

                let waiting = ev
                    .params
                    .get("waitingForDebugger")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);

                if target_type != "page" || waiting {
                    let mux_clone = Arc::clone(self);
                    let sid_owned = child_sid.to_string();
                    let tid_opt = (!target_id.is_empty()).then_some(target_id);
                    tokio::spawn(async move {
                        let _ = mux_clone
                            .initialize_target_session(
                                &sid_owned,
                                &target_type,
                                tid_opt.as_deref(),
                                owner_page,
                                waiting,
                            )
                            .await;
                    });
                }
            }
            "Target.detachedFromTarget" => {
                let Some(child_sid) = ev.params.get("sessionId").and_then(Value::as_str) else {
                    return;
                };
                self.closing_sessions.lock().remove(child_sid);
                let removed_pid = { self.session_to_page.lock().remove(child_sid) };
                {
                    self.remote_objects
                        .lock()
                        .retain(|_, o| o.session_id != child_sid);
                }
                if let Some(pid) = removed_pid {
                    let mut main_closed = false;
                    if let Some(page) = self.get_page(pid) {
                        let mut g = page.lock();
                        g.sessions.remove(child_sid);
                        if g.main_session_id == child_sid {
                            let was_closed = std::mem::replace(&mut g.closed, true);
                            main_closed = true;
                            if !was_closed {
                                g.push_event("close", json!({ "reason": "target_detached" }));
                            }
                        }
                    }
                    if main_closed {
                        self.notify_page(pid);
                        self.notify_wake(pid);
                    }
                }
            }
            "Inspector.targetCrashed" => {
                let Some(ref sid) = ev.session_id else {
                    return;
                };
                if let Some(pid) = self.lookup_session_page(sid) {
                    if let Some(page) = self.get_page(pid) {
                        let mut g = page.lock();
                        let was_crashed = std::mem::replace(&mut g.crashed, true);
                        if !was_crashed {
                            g.push_event("crash", json!({ "reason": "target_crashed" }));
                        }
                    }
                    self.notify_page(pid);
                    self.notify_wake(pid);
                }
            }
            "Runtime.executionContextCreated" => {
                let Some(ref sid) = ev.session_id else {
                    return;
                };
                let Some(pid) = self.lookup_session_page(sid) else {
                    return;
                };
                let ctx = ev.params.get("context").cloned().unwrap_or(Value::Null);
                let Some(ctx_id) = ctx.get("id").and_then(Value::as_i64) else {
                    return;
                };
                let name = ctx.get("name").and_then(Value::as_str).unwrap_or("");
                let aux = ctx.get("auxData").cloned().unwrap_or(Value::Null);
                let frame_id = aux
                    .get("frameId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let is_default = aux
                    .get("isDefault")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let origin = ctx.get("origin").and_then(Value::as_str).unwrap_or("");
                let auto_injected = !origin.is_empty() && origin != "://";
                if name == ISOLATED_WORLD_NAME {
                    self.register_exec_context(sid, ctx_id, pid, &frame_id, true, auto_injected);
                } else if is_default {
                    self.register_exec_context(sid, ctx_id, pid, &frame_id, false, false);
                }
            }
            "Runtime.executionContextDestroyed" => {
                let Some(ref sid) = ev.session_id else {
                    return;
                };
                let Some(ctx_id) = ev.params.get("executionContextId").and_then(Value::as_i64)
                else {
                    return;
                };
                let key = ContextIdentityKey {
                    conn_id: self.conn_id,
                    browser_epoch: ev.browser_epoch,
                    session_id: sid.clone(),
                    execution_context_id: ctx_id,
                };
                let removed_origin = { self.exec_contexts.lock().remove(&key) };
                if let Some(origin) = removed_origin {
                    {
                        self.remote_objects.lock().retain(|(pid, _), o| {
                            !(*pid == origin.page_id
                                && o.session_id == *sid
                                && o.frame_id == origin.frame_id)
                        });
                    }
                    if let Some(page) = self.get_page(origin.page_id) {
                        let mut g = page.lock();
                        let map_key = (sid.clone(), origin.frame_id);
                        if origin.is_isolated {
                            if g.isolated_contexts.get(&map_key) == Some(&ctx_id) {
                                g.isolated_contexts.remove(&map_key);
                            }
                            g.injected_iso_contexts.remove(&(sid.clone(), ctx_id));
                        } else if g.main_contexts.get(&map_key) == Some(&ctx_id) {
                            g.main_contexts.remove(&map_key);
                        }
                    }
                }
            }
            "Runtime.executionContextsCleared" => {
                let Some(ref sid) = ev.session_id else {
                    return;
                };
                {
                    self.exec_contexts
                        .lock()
                        .retain(|k, _| k.session_id != *sid);
                }
                {
                    self.remote_objects
                        .lock()
                        .retain(|_, o| o.session_id != *sid);
                }
                if let Some(pid) = self.lookup_session_page(sid)
                    && let Some(page) = self.get_page(pid)
                {
                    let mut g = page.lock();
                    g.isolated_contexts.retain(|(s, _), _| s != sid);
                    g.injected_iso_contexts.retain(|(s, _)| s != sid);
                    g.main_contexts.retain(|(s, _), _| s != sid);
                }
            }
            "Runtime.bindingCalled" => {
                let Some(ref sid) = ev.session_id else {
                    return;
                };
                let name = ev.params.get("name").and_then(Value::as_str).unwrap_or("");
                if name != WAKE_BINDING_NAME {
                    return;
                }
                let Some(ctx_id) = ev.params.get("executionContextId").and_then(Value::as_i64)
                else {
                    return;
                };
                let key = ContextIdentityKey {
                    conn_id: self.conn_id,
                    browser_epoch: ev.browser_epoch,
                    session_id: sid.clone(),
                    execution_context_id: ctx_id,
                };
                let verified_page = {
                    self.exec_contexts
                        .lock()
                        .get(&key)
                        .filter(|o| o.is_isolated)
                        .map(|o| o.page_id)
                };
                if let Some(pid) = verified_page {
                    self.notify_wake(pid);
                }
            }
            "Page.frameNavigated" => {
                let Some(ref sid) = ev.session_id else {
                    return;
                };
                let Some(pid) = self.lookup_session_page(sid) else {
                    return;
                };
                let frame = ev.params.get("frame").cloned().unwrap_or(Value::Null);
                let is_main = frame.get("parentId").is_none();
                let mut url = frame
                    .get("url")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let fid = frame
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                if !url.contains('#')
                    && let Some(frag) = frame.get("urlFragment").and_then(Value::as_str)
                    && !frag.is_empty()
                {
                    url.push_str(frag);
                }
                let loader_id = frame
                    .get("loaderId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned);
                if let Some(page) = self.get_page(pid) {
                    let mut g = page.lock();
                    if let Some(origin) = extract_http_origin(&url) {
                        g.visited_origins.insert(origin);
                    }
                    if let Some(sec_orig) = frame
                        .get("securityOrigin")
                        .and_then(Value::as_str)
                        .and_then(extract_http_origin)
                    {
                        g.visited_origins.insert(sec_orig);
                    }
                    let is_top_main = is_main && *sid == g.main_session_id;
                    if is_top_main {
                        if !fid.is_empty() {
                            g.main_frame_id = fid;
                        }
                        g.current_url = url.clone();
                        if loader_id != g.current_loader_id {
                            g.doc_generation = g.doc_generation.saturating_add(1);
                            g.current_doc_dcl = loader_id
                                .as_deref()
                                .is_some_and(|l| g.dcl_loaders.contains(l));
                            g.current_doc_load = loader_id
                                .as_deref()
                                .is_some_and(|l| g.load_loaders.contains(l));
                            g.current_loader_id = loader_id;
                        }
                    }
                    g.push_event(
                        "framenavigated",
                        json!({ "url": url, "isMainFrame": is_top_main }),
                    );
                }
                self.notify_page(pid);
                self.notify_wake(pid);
            }
            "Page.navigatedWithinDocument" => {
                let Some(ref sid) = ev.session_id else {
                    return;
                };
                let Some(pid) = self.lookup_session_page(sid) else {
                    return;
                };
                let url = ev
                    .params
                    .get("url")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let fid = ev
                    .params
                    .get("frameId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if let Some(page) = self.get_page(pid) {
                    let mut g = page.lock();
                    let is_main = *sid == g.main_session_id
                        && (fid == g.main_frame_id || g.main_frame_id.is_empty());
                    if is_main {
                        g.current_url = url.clone();
                        g.within_doc_nav_seq += 1;
                    }
                    g.push_event(
                        "framenavigated",
                        json!({ "url": url, "isMainFrame": is_main, "withinDocument": true }),
                    );
                }
                self.notify_page(pid);
                self.notify_wake(pid);
            }
            "Page.lifecycleEvent" => {
                let Some(ref sid) = ev.session_id else {
                    return;
                };
                let Some(pid) = self.lookup_session_page(sid) else {
                    return;
                };
                let name = ev.params.get("name").and_then(Value::as_str).unwrap_or("");
                let fid = ev
                    .params
                    .get("frameId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let loader_id = ev
                    .params
                    .get("loaderId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if let Some(page) = self.get_page(pid) {
                    let mut g = page.lock();
                    if *sid == g.main_session_id
                        && (fid == g.main_frame_id || g.main_frame_id.is_empty())
                    {
                        let matches_cur_loader = loader_id.is_empty()
                            || g.current_loader_id.as_deref() == Some(loader_id)
                            || g.current_loader_id.is_none();
                        match name {
                            "DOMContentLoaded" => {
                                g.dom_content_loaded_seq += 1;
                                if matches_cur_loader {
                                    g.current_doc_dcl = true;
                                }
                                if !loader_id.is_empty() {
                                    g.dcl_loaders.insert(loader_id.to_string());
                                }
                            }
                            "load" => {
                                g.load_seq += 1;
                                if matches_cur_loader {
                                    g.current_doc_dcl = true;
                                    g.current_doc_load = true;
                                }
                                if !loader_id.is_empty() {
                                    g.load_loaders.insert(loader_id.to_string());
                                }
                            }
                            _ => {}
                        }
                    }
                }
                if matches!(name, "DOMContentLoaded" | "load" | "networkIdle") {
                    self.notify_page(pid);
                }
            }
            "Page.loadEventFired" | "Page.domContentEventFired" => {
                let Some(ref sid) = ev.session_id else {
                    return;
                };
                if let Some(pid) = self.lookup_session_page(sid) {
                    self.notify_page(pid);
                }
            }
            "Network.requestWillBeSent" => {
                let Some(ref sid) = ev.session_id else {
                    return;
                };
                let Some(pid) = self.lookup_session_page(sid) else {
                    return;
                };
                let net_id = ev
                    .params
                    .get("requestId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let loader_id = ev
                    .params
                    .get("loaderId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned);
                let req = ev.params.get("request").cloned().unwrap_or(Value::Null);
                let url = req
                    .get("url")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let method = req
                    .get("method")
                    .and_then(Value::as_str)
                    .unwrap_or("GET")
                    .to_string();
                let post_data = req
                    .get("postData")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                let headers = extract_lowercase_headers(req.get("headers"));
                let raw_type = ev
                    .params
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or("Other");
                let resource_type = normalize_resource_type(raw_type);
                let frame_id = ev
                    .params
                    .get("frameId")
                    .and_then(Value::as_str)
                    .unwrap_or("");

                if let Some(page) = self.get_page(pid) {
                    let mut g = page.lock();
                    let hop_key = (sid.clone(), net_id.clone());
                    let mut cur_hop = g.active_hop_by_cdp_id.get(&hop_key).copied().unwrap_or(0);
                    let mut redirected_from: Option<String> = None;

                    if let Some(redirect_resp) = ev.params.get("redirectResponse") {
                        // Use explicit `provisional_fetch_hop` flag instead of inferring from emission flags (`R3-P2-04`)!
                        let cur_wire = hop_wire_id(sid, &net_id, cur_hop);
                        let fetch_already_advanced = g
                            .network_tracks
                            .get(&cur_wire)
                            .is_some_and(|t| t.provisional_fetch_hop);
                        if let Some(cur_track) = g.network_tracks.get_mut(&cur_wire) {
                            cur_track.provisional_fetch_hop = false;
                        }
                        let prev_hop = if fetch_already_advanced && cur_hop > 0 {
                            cur_hop - 1
                        } else {
                            cur_hop
                        };
                        let prev_wire = hop_wire_id(sid, &net_id, prev_hop);
                        let redir_status = redirect_resp
                            .get("status")
                            .and_then(Value::as_u64)
                            .unwrap_or(302) as u16;
                        let redir_url = redirect_resp
                            .get("url")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let redir_headers = extract_lowercase_headers(redirect_resp.get("headers"));
                        let prev_already_resp = g
                            .network_tracks
                            .get(&prev_wire)
                            .is_some_and(|t| t.response_emitted);
                        if let Some(prev_track) = g.network_tracks.get_mut(&prev_wire) {
                            prev_track.status = Some(redir_status);
                            prev_track.headers = redir_headers.clone();
                            prev_track.response_emitted = true;
                            prev_track.finished_emitted = true;
                        }
                        if !prev_already_resp {
                            g.push_event(
                                "response",
                                json!({
                                    "networkId": prev_wire,
                                    "url": redir_url,
                                    "status": redir_status,
                                    "headers": redir_headers,
                                }),
                            );
                            g.push_event("requestfinished", json!({ "networkId": prev_wire }));
                            g.record_track_completed(&prev_wire);
                        }
                        if !fetch_already_advanced {
                            cur_hop = prev_hop.saturating_add(1);
                            g.active_hop_by_cdp_id.insert(hop_key.clone(), cur_hop);
                        }
                        redirected_from = Some(prev_wire);
                    }

                    let wire_id = hop_wire_id(sid, &net_id, cur_hop);
                    let is_main_doc = *sid == g.main_session_id
                        && resource_type == "document"
                        && (frame_id == g.main_frame_id || g.main_frame_id.is_empty());
                    if let Some(origin) = extract_http_origin(&url) {
                        g.visited_origins.insert(origin);
                    }
                    g.inflight_requests.insert(hop_key, Instant::now());
                    g.last_network_activity = Instant::now();

                    let already_emitted = g
                        .network_tracks
                        .get(&wire_id)
                        .map(|t| t.request_emitted)
                        .unwrap_or(false);
                    if already_emitted {
                        if let Some(existing) = g.network_tracks.get_mut(&wire_id) {
                            existing.is_main_document |= is_main_doc;
                            if existing.loader_id.is_none() {
                                existing.loader_id = loader_id;
                            }
                        }
                    } else {
                        g.network_tracks.insert(
                            wire_id.clone(),
                            NetworkTrack {
                                session_id: sid.clone(),
                                url: url.clone(),
                                is_main_document: is_main_doc,
                                loader_id,
                                hop_index: cur_hop,
                                provisional_fetch_hop: false,
                                request_emitted: true,
                                status: None,
                                headers: HashMap::new(),
                                response_emitted: false,
                                finished_emitted: false,
                                failed_error: None,
                            },
                        );
                        g.push_event(
                            "request",
                            json!({
                                "networkId": wire_id,
                                "redirectedFrom": redirected_from,
                                "url": url,
                                "method": method,
                                "headers": headers,
                                "postData": post_data,
                                "resourceType": resource_type,
                            }),
                        );
                    }
                }
                self.notify_page(pid);
            }
            "Network.responseReceived" => {
                let Some(ref sid) = ev.session_id else {
                    return;
                };
                let Some(pid) = self.lookup_session_page(sid) else {
                    return;
                };
                let net_id = ev
                    .params
                    .get("requestId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let loader_id = ev
                    .params
                    .get("loaderId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned);
                let resp = ev.params.get("response").cloned().unwrap_or(Value::Null);
                let url = resp
                    .get("url")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let status = resp.get("status").and_then(Value::as_u64).unwrap_or(200) as u16;
                let headers = extract_lowercase_headers(resp.get("headers"));
                if (url.starts_with("http://") || url.starts_with("https://"))
                    && let Some(timing) = resp.get("timing")
                {
                    let send_end = timing
                        .get("sendEnd")
                        .and_then(Value::as_f64)
                        .unwrap_or(-1.0);
                    let recv_hdr = timing
                        .get("receiveHeadersStart")
                        .or_else(|| timing.get("receiveHeadersEnd"))
                        .and_then(Value::as_f64)
                        .unwrap_or(-1.0);
                    if send_end >= 0.0 && recv_hdr >= send_end {
                        self.ttfb_tracker
                            .lock()
                            .record((recv_hdr - send_end).max(0.05));
                    }
                }

                if let Some(page) = self.get_page(pid) {
                    let mut g = page.lock();
                    let hop_key = (sid.clone(), net_id.clone());
                    let cur_hop = g.active_hop_by_cdp_id.get(&hop_key).copied().unwrap_or(0);
                    let wire_id = hop_wire_id(sid, &net_id, cur_hop);
                    let already = g
                        .network_tracks
                        .get(&wire_id)
                        .map(|t| t.response_emitted)
                        .unwrap_or(false);
                    if !already {
                        let track = g.network_tracks.entry(wire_id.clone()).or_insert_with(|| {
                            NetworkTrack {
                                session_id: sid.clone(),
                                url: url.clone(),
                                is_main_document: false,
                                loader_id: loader_id.clone(),
                                hop_index: cur_hop,
                                provisional_fetch_hop: false,
                                request_emitted: false,
                                status: Some(status),
                                headers: headers.clone(),
                                response_emitted: true,
                                finished_emitted: false,
                                failed_error: None,
                            }
                        });
                        track.session_id = sid.clone();
                        if track.loader_id.is_none() {
                            track.loader_id = loader_id;
                        }
                        track.status = Some(status);
                        track.headers = headers.clone();
                        track.response_emitted = true;
                        g.push_event(
                            "response",
                            json!({
                                "networkId": wire_id,
                                "url": url,
                                "status": status,
                                "headers": headers,
                            }),
                        );
                    }
                }
                self.notify_page(pid);
            }
            "Network.loadingFinished" => {
                let Some(ref sid) = ev.session_id else {
                    return;
                };
                let Some(pid) = self.lookup_session_page(sid) else {
                    return;
                };
                let net_id = ev
                    .params
                    .get("requestId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let encoded_bytes = ev
                    .params
                    .get("encodedDataLength")
                    .and_then(Value::as_f64)
                    .unwrap_or(0.0)
                    .max(0.0) as u64;
                if let Some(page) = self.get_page(pid) {
                    let mut g = page.lock();
                    g.bytes_loaded = g.bytes_loaded.saturating_add(encoded_bytes);
                    let hop_key = (sid.clone(), net_id.clone());
                    g.inflight_requests.remove(&hop_key);
                    g.last_network_activity = Instant::now();
                    let cur_hop = g.active_hop_by_cdp_id.remove(&hop_key).unwrap_or(0);
                    let wire_id = hop_wire_id(sid, &net_id, cur_hop);
                    let already = g
                        .network_tracks
                        .get(&wire_id)
                        .map(|t| t.finished_emitted)
                        .unwrap_or(false);
                    if !already {
                        let track = g.network_tracks.entry(wire_id.clone()).or_insert_with(|| {
                            NetworkTrack {
                                session_id: sid.clone(),
                                url: String::new(),
                                is_main_document: false,
                                loader_id: None,
                                hop_index: cur_hop,
                                provisional_fetch_hop: false,
                                request_emitted: false,
                                status: None,
                                headers: HashMap::new(),
                                response_emitted: false,
                                finished_emitted: true,
                                failed_error: None,
                            }
                        });
                        track.finished_emitted = true;
                        g.push_event("requestfinished", json!({ "networkId": wire_id }));
                        g.record_track_completed(&wire_id);
                    }
                }
                self.notify_page(pid);
            }
            "Network.loadingFailed" => {
                let Some(ref sid) = ev.session_id else {
                    return;
                };
                let Some(pid) = self.lookup_session_page(sid) else {
                    return;
                };
                let net_id = ev
                    .params
                    .get("requestId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let error_text = ev
                    .params
                    .get("errorText")
                    .and_then(Value::as_str)
                    .unwrap_or("net::ERR_FAILED")
                    .to_string();
                let canceled = ev
                    .params
                    .get("canceled")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let final_err = if canceled {
                    "net::ERR_ABORTED".to_string()
                } else {
                    error_text
                };
                if let Some(page) = self.get_page(pid) {
                    let mut g = page.lock();
                    let hop_key = (sid.clone(), net_id.clone());
                    g.inflight_requests.remove(&hop_key);
                    g.last_network_activity = Instant::now();
                    let cur_hop = g.active_hop_by_cdp_id.remove(&hop_key).unwrap_or(0);
                    let wire_id = hop_wire_id(sid, &net_id, cur_hop);
                    let track =
                        g.network_tracks
                            .entry(wire_id.clone())
                            .or_insert_with(|| NetworkTrack {
                                session_id: sid.clone(),
                                url: String::new(),
                                is_main_document: false,
                                loader_id: None,
                                hop_index: cur_hop,
                                provisional_fetch_hop: false,
                                request_emitted: false,
                                status: None,
                                headers: HashMap::new(),
                                response_emitted: false,
                                finished_emitted: true,
                                failed_error: Some(final_err.clone()),
                            });
                    track.finished_emitted = true;
                    track.failed_error = Some(final_err.clone());
                    g.push_event(
                        "requestfailed",
                        json!({
                            "networkId": wire_id,
                            "errorText": final_err,
                        }),
                    );
                    g.record_track_completed(&wire_id);
                }
                self.notify_page(pid);
            }
            "Fetch.requestPaused" => {
                let Some(ref sid) = ev.session_id else {
                    return;
                };
                let Some(pid) = self.lookup_session_page(sid) else {
                    if let Some(fid) = ev.params.get("requestId").and_then(Value::as_str) {
                        let is_closing = self.closing_sessions.lock().contains(sid);
                        let transport = Arc::clone(&self.transport);
                        let sid_c = sid.clone();
                        let fid_c = fid.to_string();
                        tokio::spawn(async move {
                            if is_closing {
                                let _ = transport
                                    .send_command(
                                        Some(&sid_c),
                                        "Fetch.failRequest",
                                        json!({
                                            "requestId": fid_c,
                                            "errorReason": "Aborted",
                                        }),
                                        Some(Duration::from_secs(2)),
                                    )
                                    .await;
                            } else {
                                let _ = transport
                                    .send_command(
                                        Some(&sid_c),
                                        "Fetch.continueRequest",
                                        json!({ "requestId": fid_c }),
                                        Some(Duration::from_secs(2)),
                                    )
                                    .await;
                            }
                        });
                    }
                    return;
                };

                let fetch_id = ev
                    .params
                    .get("requestId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let network_id = ev
                    .params
                    .get("networkId")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                let req = ev.params.get("request").cloned().unwrap_or(Value::Null);
                let url = req
                    .get("url")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let method = req
                    .get("method")
                    .and_then(Value::as_str)
                    .unwrap_or("GET")
                    .to_string();
                let post_data = req
                    .get("postData")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                let headers = extract_lowercase_headers(req.get("headers"));
                let raw_type = ev
                    .params
                    .get("resourceType")
                    .and_then(Value::as_str)
                    .unwrap_or("Other");
                let resource_type = normalize_resource_type(raw_type);
                let frame_id = ev
                    .params
                    .get("frameId")
                    .and_then(Value::as_str)
                    .unwrap_or("");

                let is_fetch_redirect = ev.params.get("redirectedRequestId").is_some();

                let mut registered_pause_id: Option<u64> = None;
                let mut abort_closing = false;
                let auto_continue = if let Some(page) = self.get_page(pid) {
                    let mut g = page.lock();
                    if g.closed {
                        abort_closing = true;
                        false
                    } else if !g.route_enabled {
                        true
                    } else {
                        let (wire_net_id, redirected_from) = if let Some(ref nid) = network_id {
                            let hop_key = (sid.clone(), nid.clone());
                            let mut cur_hop =
                                g.active_hop_by_cdp_id.get(&hop_key).copied().unwrap_or(0);
                            let cur_wid = hop_wire_id(sid, nid, cur_hop);
                            let mut redir_from = None;
                            // Handle Fetch-first redirect (`Fetch.requestPaused` arriving before `Network.requestWillBeSent`, `R2-P2-04`)!
                            let prior_completed = g.network_tracks.get(&cur_wid).is_some_and(|t| {
                                t.response_emitted || (is_fetch_redirect && t.url != url)
                            });
                            let mut created_provisional_hop = false;
                            if prior_completed {
                                redir_from = Some(cur_wid);
                                cur_hop = cur_hop.saturating_add(1);
                                g.active_hop_by_cdp_id.insert(hop_key.clone(), cur_hop);
                                created_provisional_hop = true;
                            }
                            let wid = hop_wire_id(sid, nid, cur_hop);
                            let is_main_doc = *sid == g.main_session_id
                                && resource_type == "document"
                                && (frame_id == g.main_frame_id || g.main_frame_id.is_empty());
                            if !g.network_tracks.contains_key(&wid) {
                                g.inflight_requests.insert(hop_key, Instant::now());
                                g.network_tracks.insert(
                                    wid.clone(),
                                    NetworkTrack {
                                        session_id: sid.clone(),
                                        url: url.clone(),
                                        is_main_document: is_main_doc,
                                        loader_id: None,
                                        hop_index: cur_hop,
                                        provisional_fetch_hop: created_provisional_hop,
                                        request_emitted: true,
                                        status: None,
                                        headers: HashMap::new(),
                                        response_emitted: false,
                                        finished_emitted: false,
                                        failed_error: None,
                                    },
                                );
                                g.push_event(
                                    "request",
                                    json!({
                                        "networkId": wid,
                                        "redirectedFrom": redir_from,
                                        "url": url,
                                        "method": method,
                                        "headers": headers,
                                        "postData": post_data,
                                        "resourceType": resource_type,
                                    }),
                                );
                            }
                            (Some(wid), redir_from)
                        } else {
                            (None, None)
                        };
                        let guard = Arc::new(PausedRequestGuard {
                            transport: Arc::clone(&self.transport),
                            rt_handle: self.rt_handle.clone(),
                            session_id: sid.clone(),
                            fetch_request_id: fetch_id.clone(),
                            route_epoch: g.route_epoch,
                            network_id: network_id.clone(),
                            logical_wire_id: wire_net_id.clone(),
                            url: url.clone(),
                            state: AtomicU8::new(0),
                        });
                        let pause_id = g.next_pause_id;
                        g.next_pause_id += 1;
                        g.paused_requests.insert(pause_id, Arc::clone(&guard));
                        registered_pause_id = Some(pause_id);
                        g.push_event(
                            "route_paused",
                            json!({
                                "pauseId": pause_id,
                                "networkId": wire_net_id,
                                "redirectedFrom": redirected_from,
                                "url": url,
                                "method": method,
                                "headers": headers,
                                "postData": post_data,
                                "resourceType": resource_type,
                            }),
                        );
                        false
                    }
                } else {
                    self.closing_sessions.lock().contains(sid) && {
                        abort_closing = true;
                        false
                    } || !abort_closing
                };

                if abort_closing {
                    let transport = Arc::clone(&self.transport);
                    let sid_c = sid.clone();
                    tokio::spawn(async move {
                        let _ = transport
                            .send_command(
                                Some(&sid_c),
                                "Fetch.failRequest",
                                json!({
                                    "requestId": fetch_id,
                                    "errorReason": "Aborted",
                                }),
                                Some(Duration::from_secs(2)),
                            )
                            .await;
                    });
                } else if auto_continue {
                    let transport = Arc::clone(&self.transport);
                    let sid_c = sid.clone();
                    tokio::spawn(async move {
                        let _ = transport
                            .send_command(
                                Some(&sid_c),
                                "Fetch.continueRequest",
                                json!({ "requestId": fetch_id }),
                                Some(Duration::from_secs(2)),
                            )
                            .await;
                    });
                } else {
                    if let Some(pause_id) = registered_pause_id {
                        let mux_pause = Arc::clone(self);
                        tokio::spawn(async move {
                            tokio::time::sleep(PAUSE_DEADLINE).await;
                            let expired = mux_pause
                                .get_page(pid)
                                .and_then(|p| p.lock().paused_requests.remove(&pause_id));
                            if expired.is_some() {
                                mux_pause.notify_page(pid);
                            }
                        });
                    }
                    self.notify_page(pid);
                }
            }
            "Fetch.authRequired" => {
                let Some(ref sid) = ev.session_id else {
                    return;
                };
                let Some(fetch_id) = ev
                    .params
                    .get("requestId")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
                else {
                    return;
                };
                let creds = self
                    .lookup_session_page(sid)
                    .and_then(|pid| self.get_page(pid))
                    .and_then(|page| {
                        let mut g = page.lock();
                        if g.auth_attempted.insert(fetch_id.clone()) {
                            g.http_credentials.clone()
                        } else {
                            None
                        }
                    });

                let auth_resp = match creds {
                    Some((user, pass)) => json!({
                        "response": "ProvideCredentials",
                        "username": user,
                        "password": pass,
                    }),
                    None => json!({ "response": "CancelAuth" }),
                };
                let transport = Arc::clone(&self.transport);
                let sid_c = sid.clone();
                tokio::spawn(async move {
                    let _ = transport
                        .send_command(
                            Some(&sid_c),
                            "Fetch.continueWithAuth",
                            json!({
                                "requestId": fetch_id,
                                "authChallengeResponse": auth_resp,
                            }),
                            Some(Duration::from_secs(2)),
                        )
                        .await;
                });
            }
            "Runtime.exceptionThrown" => {
                let Some(ref sid) = ev.session_id else {
                    return;
                };
                let Some(pid) = self.lookup_session_page(sid) else {
                    return;
                };
                let details = ev
                    .params
                    .get("exceptionDetails")
                    .cloned()
                    .unwrap_or(Value::Null);
                let msg = details
                    .get("exception")
                    .and_then(|e| e.get("description"))
                    .and_then(Value::as_str)
                    .or_else(|| details.get("text").and_then(Value::as_str))
                    .unwrap_or("Uncaught page error")
                    .to_string();
                if let Some(page) = self.get_page(pid) {
                    page.lock()
                        .push_event("pageerror", json!({ "message": msg }));
                }
                self.notify_page(pid);
            }
            "Page.javascriptDialogOpening" => {
                let Some(ref sid) = ev.session_id else {
                    return;
                };
                let Some(pid) = self.lookup_session_page(sid) else {
                    return;
                };
                if let Some(page) = self.get_page(pid) {
                    page.lock().push_event(
                        "dialog",
                        json!({
                            "type": ev.params.get("type").and_then(Value::as_str).unwrap_or("alert"),
                            "message": ev.params.get("message").and_then(Value::as_str).unwrap_or(""),
                            "defaultPrompt": ev.params.get("defaultPrompt").and_then(Value::as_str).unwrap_or(""),
                            "url": ev.params.get("url").and_then(Value::as_str).unwrap_or(""),
                        }),
                    );
                }
                self.notify_page(pid);
            }
            "Page.fileChooserOpened" => {
                let Some(ref sid) = ev.session_id else {
                    return;
                };
                let Some(pid) = self.lookup_session_page(sid) else {
                    return;
                };
                if let Some(page) = self.get_page(pid) {
                    page.lock().push_event(
                        "filechooser",
                        json!({
                            "frameId": ev.params.get("frameId").and_then(Value::as_str).unwrap_or(""),
                            "mode": ev.params.get("mode").and_then(Value::as_str).unwrap_or("selectSingle"),
                            "backendNodeId": ev.params.get("backendNodeId").and_then(Value::as_i64),
                        }),
                    );
                }
                self.notify_page(pid);
            }
            "Browser.downloadWillBegin" => {
                let guid = ev
                    .params
                    .get("guid")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let frame_id = ev
                    .params
                    .get("frameId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if guid.is_empty() || frame_id.is_empty() {
                    return;
                }
                let Some(pid) = self.lookup_page_by_frame(frame_id) else {
                    return;
                };
                self.download_to_page.lock().insert(guid.clone(), pid);
                if let Some(page) = self.get_page(pid) {
                    page.lock().push_event(
                        "download_begin",
                        json!({
                            "guid": guid,
                            "url": ev.params.get("url").and_then(Value::as_str).unwrap_or(""),
                            "suggestedFilename": ev.params.get("suggestedFilename").and_then(Value::as_str).unwrap_or(""),
                        }),
                    );
                }
                self.notify_page(pid);
            }
            "Browser.downloadProgress" => {
                let guid = ev.params.get("guid").and_then(Value::as_str).unwrap_or("");
                if guid.is_empty() {
                    return;
                }
                let state = ev
                    .params
                    .get("state")
                    .and_then(Value::as_str)
                    .unwrap_or("inProgress");
                let pid = if state == "completed" || state == "canceled" {
                    self.download_to_page.lock().remove(guid)
                } else {
                    self.download_to_page.lock().get(guid).copied()
                };
                let Some(pid) = pid else {
                    return;
                };
                if let Some(page) = self.get_page(pid) {
                    page.lock().push_event(
                        "download_progress",
                        json!({
                            "guid": guid,
                            "state": state,
                            "totalBytes": ev.params.get("totalBytes").and_then(Value::as_f64).unwrap_or(0.0),
                            "receivedBytes": ev.params.get("receivedBytes").and_then(Value::as_f64).unwrap_or(0.0),
                        }),
                    );
                }
                self.notify_page(pid);
            }
            "Runtime.consoleAPICalled" => {
                let Some(ref sid) = ev.session_id else {
                    return;
                };
                let Some(pid) = self.lookup_session_page(sid) else {
                    return;
                };
                let kind = ev
                    .params
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or("log")
                    .to_string();
                let text = ev
                    .params
                    .get("args")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|a| {
                                a.get("value")
                                    .and_then(Value::as_str)
                                    .map(ToOwned::to_owned)
                                    .or_else(|| {
                                        a.get("description")
                                            .and_then(Value::as_str)
                                            .map(ToOwned::to_owned)
                                    })
                            })
                            .collect::<Vec<_>>()
                            .join(" ")
                    })
                    .unwrap_or_default();
                if let Some(page) = self.get_page(pid) {
                    page.lock()
                        .push_event("console", json!({ "type": kind, "text": text }));
                }
                self.notify_page(pid);
            }
            _ => {}
        }
    }
}

fn map_playwright_permission_to_cdp(perm: &str) -> String {
    match perm {
        "clipboard-read" => "clipboardReadWrite".to_string(),
        "clipboard-write" => "clipboardSanitizedWrite".to_string(),
        "geolocation" => "geolocation".to_string(),
        "notifications" => "notifications".to_string(),
        "midi" => "midi".to_string(),
        "midi-sysex" => "midiSysex".to_string(),
        "background-sync" => "backgroundSync".to_string(),
        "accelerometer" | "gyroscope" | "magnetometer" | "ambient-light-sensor" => {
            "sensors".to_string()
        }
        "accessibility-events" => "accessibilityEvents".to_string(),
        "payment-handler" => "paymentHandler".to_string(),
        "camera" => "videoCapture".to_string(),
        "microphone" => "audioCapture".to_string(),
        "local-fonts" => "localFonts".to_string(),
        "storage-access" => "storageAccess".to_string(),
        other => {
            let mut out = String::with_capacity(other.len());
            let mut upper_next = false;
            for ch in other.chars() {
                if ch == '-' {
                    upper_next = true;
                } else if upper_next {
                    out.push(ch.to_ascii_uppercase());
                    upper_next = false;
                } else {
                    out.push(ch);
                }
            }
            out
        }
    }
}

fn extract_http_origin(url: &str) -> Option<String> {
    let scheme_end = url.find("://")?;
    let scheme = &url[..scheme_end];
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return None;
    }
    let rest = &url[scheme_end + 3..];
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    if authority_end == 0 {
        return None;
    }
    Some(format!("{scheme}://{}", &rest[..authority_end]))
}

fn mouse_button_bit(button: &str) -> u8 {
    match button {
        "right" => 2,
        "middle" => 4,
        _ => 1,
    }
}

fn normalize_resource_type(cdp_type: &str) -> String {
    match cdp_type {
        "Document" => "document",
        "Stylesheet" => "stylesheet",
        "Image" => "image",
        "Media" => "media",
        "Font" => "font",
        "Script" => "script",
        "TextTrack" => "texttrack",
        "XHR" => "xhr",
        "Fetch" => "fetch",
        "Prefetch" => "prefetch",
        "EventSource" => "eventsource",
        "WebSocket" => "websocket",
        "Manifest" => "manifest",
        _ => "other",
    }
    .to_string()
}

fn extract_lowercase_headers(val: Option<&Value>) -> HashMap<String, String> {
    let mut out = HashMap::new();
    if let Some(obj) = val.and_then(Value::as_object) {
        for (k, v) in obj {
            if let Some(s) = v.as_str() {
                out.insert(k.to_ascii_lowercase(), s.to_string());
            } else {
                out.insert(k.to_ascii_lowercase(), v.to_string());
            }
        }
    }
    out
}

pub fn lookup_us_key(key: &str) -> Option<KeyDescriptor> {
    Some(match key {
        "Escape" => KeyDescriptor {
            key: "Escape",
            code: "Escape",
            vk: 27,
            text: "",
        },
        "Enter" => KeyDescriptor {
            key: "Enter",
            code: "Enter",
            vk: 13,
            text: "\r",
        },
        "Tab" => KeyDescriptor {
            key: "Tab",
            code: "Tab",
            vk: 9,
            text: "",
        },
        "Backspace" => KeyDescriptor {
            key: "Backspace",
            code: "Backspace",
            vk: 8,
            text: "",
        },
        "Delete" => KeyDescriptor {
            key: "Delete",
            code: "Delete",
            vk: 46,
            text: "",
        },
        "Space" | " " => KeyDescriptor {
            key: " ",
            code: "Space",
            vk: 32,
            text: " ",
        },
        "ArrowUp" => KeyDescriptor {
            key: "ArrowUp",
            code: "ArrowUp",
            vk: 38,
            text: "",
        },
        "ArrowDown" => KeyDescriptor {
            key: "ArrowDown",
            code: "ArrowDown",
            vk: 40,
            text: "",
        },
        "ArrowLeft" => KeyDescriptor {
            key: "ArrowLeft",
            code: "ArrowLeft",
            vk: 37,
            text: "",
        },
        "ArrowRight" => KeyDescriptor {
            key: "ArrowRight",
            code: "ArrowRight",
            vk: 39,
            text: "",
        },
        "Home" => KeyDescriptor {
            key: "Home",
            code: "Home",
            vk: 36,
            text: "",
        },
        "End" => KeyDescriptor {
            key: "End",
            code: "End",
            vk: 35,
            text: "",
        },
        _ => return None,
    })
}

pub fn lookup_us_char(ch: char) -> Option<KeyDescriptor> {
    if !ch.is_ascii() {
        return None;
    }
    Some(match ch {
        'a' => KeyDescriptor {
            key: "a",
            code: "KeyA",
            vk: 65,
            text: "a",
        },
        'b' => KeyDescriptor {
            key: "b",
            code: "KeyB",
            vk: 66,
            text: "b",
        },
        'c' => KeyDescriptor {
            key: "c",
            code: "KeyC",
            vk: 67,
            text: "c",
        },
        'd' => KeyDescriptor {
            key: "d",
            code: "KeyD",
            vk: 68,
            text: "d",
        },
        'e' => KeyDescriptor {
            key: "e",
            code: "KeyE",
            vk: 69,
            text: "e",
        },
        'f' => KeyDescriptor {
            key: "f",
            code: "KeyF",
            vk: 70,
            text: "f",
        },
        'g' => KeyDescriptor {
            key: "g",
            code: "KeyG",
            vk: 71,
            text: "g",
        },
        'h' => KeyDescriptor {
            key: "h",
            code: "KeyH",
            vk: 72,
            text: "h",
        },
        'i' => KeyDescriptor {
            key: "i",
            code: "KeyI",
            vk: 73,
            text: "i",
        },
        'j' => KeyDescriptor {
            key: "j",
            code: "KeyJ",
            vk: 74,
            text: "j",
        },
        'k' => KeyDescriptor {
            key: "k",
            code: "KeyK",
            vk: 75,
            text: "k",
        },
        'l' => KeyDescriptor {
            key: "l",
            code: "KeyL",
            vk: 76,
            text: "l",
        },
        'm' => KeyDescriptor {
            key: "m",
            code: "KeyM",
            vk: 77,
            text: "m",
        },
        'n' => KeyDescriptor {
            key: "n",
            code: "KeyN",
            vk: 78,
            text: "n",
        },
        'o' => KeyDescriptor {
            key: "o",
            code: "KeyO",
            vk: 79,
            text: "o",
        },
        'p' => KeyDescriptor {
            key: "p",
            code: "KeyP",
            vk: 80,
            text: "p",
        },
        'q' => KeyDescriptor {
            key: "q",
            code: "KeyQ",
            vk: 81,
            text: "q",
        },
        'r' => KeyDescriptor {
            key: "r",
            code: "KeyR",
            vk: 82,
            text: "r",
        },
        's' => KeyDescriptor {
            key: "s",
            code: "KeyS",
            vk: 83,
            text: "s",
        },
        't' => KeyDescriptor {
            key: "t",
            code: "KeyT",
            vk: 84,
            text: "t",
        },
        'u' => KeyDescriptor {
            key: "u",
            code: "KeyU",
            vk: 85,
            text: "u",
        },
        'v' => KeyDescriptor {
            key: "v",
            code: "KeyV",
            vk: 86,
            text: "v",
        },
        'w' => KeyDescriptor {
            key: "w",
            code: "KeyW",
            vk: 87,
            text: "w",
        },
        'x' => KeyDescriptor {
            key: "x",
            code: "KeyX",
            vk: 88,
            text: "x",
        },
        'y' => KeyDescriptor {
            key: "y",
            code: "KeyY",
            vk: 89,
            text: "y",
        },
        'z' => KeyDescriptor {
            key: "z",
            code: "KeyZ",
            vk: 90,
            text: "z",
        },
        '0' => KeyDescriptor {
            key: "0",
            code: "Digit0",
            vk: 48,
            text: "0",
        },
        '1' => KeyDescriptor {
            key: "1",
            code: "Digit1",
            vk: 49,
            text: "1",
        },
        '2' => KeyDescriptor {
            key: "2",
            code: "Digit2",
            vk: 50,
            text: "2",
        },
        '3' => KeyDescriptor {
            key: "3",
            code: "Digit3",
            vk: 51,
            text: "3",
        },
        '4' => KeyDescriptor {
            key: "4",
            code: "Digit4",
            vk: 52,
            text: "4",
        },
        '5' => KeyDescriptor {
            key: "5",
            code: "Digit5",
            vk: 53,
            text: "5",
        },
        '6' => KeyDescriptor {
            key: "6",
            code: "Digit6",
            vk: 54,
            text: "6",
        },
        '7' => KeyDescriptor {
            key: "7",
            code: "Digit7",
            vk: 55,
            text: "7",
        },
        '8' => KeyDescriptor {
            key: "8",
            code: "Digit8",
            vk: 56,
            text: "8",
        },
        '9' => KeyDescriptor {
            key: "9",
            code: "Digit9",
            vk: 57,
            text: "9",
        },
        '-' => KeyDescriptor {
            key: "-",
            code: "Minus",
            vk: 189,
            text: "-",
        },
        '/' => KeyDescriptor {
            key: "/",
            code: "Slash",
            vk: 191,
            text: "/",
        },
        '.' => KeyDescriptor {
            key: ".",
            code: "Period",
            vk: 190,
            text: ".",
        },
        ' ' => KeyDescriptor {
            key: " ",
            code: "Space",
            vk: 32,
            text: " ",
        },
        _ => return None,
    })
}

pub fn base64_decode(input: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity((input.len() * 3) / 4);
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;
    for b in input.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            break;
        }
        let val: u32 = match b {
            b'A'..=b'Z' => (b - b'A') as u32,
            b'a'..=b'z' => (b - b'a' + 26) as u32,
            b'0'..=b'9' => (b - b'0' + 52) as u32,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };
        buf = (buf << 6) | val;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xFF) as u8);
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_decoder_and_us_keymap_handle_boundaries() {
        assert_eq!(base64_decode("SGVsbG8=").unwrap(), b"Hello");
        assert_eq!(base64_decode("").unwrap(), b"");
        assert!(lookup_us_key("Escape").is_some());
        assert!(lookup_us_key("Delete").is_some());
        assert!(lookup_us_char('a').is_some());
        assert!(lookup_us_char('中').is_none());
    }

    #[tokio::test]
    async fn single_browser_multiplexes_isolated_contexts_and_enforces_physical_events() {
        let bin = match resolve_headless_shell_binary() {
            Ok(b) => b,
            Err(_) if std::env::var_os("PLAYWEFT_ALLOW_NO_BROWSER").is_some() => return,
            Err(e) => panic!(
                "chromium_headless_shell required for real browser test (set PLAYWEFT_ALLOW_NO_BROWSER=1 to skip): {e}"
            ),
        };
        let mux = CdpBrowserMux::launch(
            Some(bin),
            2,
            2,
            "globalThis.__iso_marker = 'isolated_only';".to_string(),
        )
        .await
        .expect("launch mux");

        let (ctx_a, page_a) = mux
            .lease_context(ContextLeaseOptions::default())
            .await
            .expect("lease A");
        let (ctx_b, page_b) = mux
            .lease_context(ContextLeaseOptions {
                has_touch: true,
                ..ContextLeaseOptions::default()
            })
            .await
            .expect("lease B");
        assert_ne!(ctx_a, ctx_b);

        // Main world has zero isolated-world leakage; isolated world has marker!
        let main_eval = mux
            .eval_in_world(
                page_a,
                false,
                "typeof window.__pw_wake === 'undefined' && typeof window.__iso_marker === 'undefined'",
                true,
                Duration::from_secs(3),
            )
            .await
            .expect("main eval");
        assert_eq!(
            main_eval.pointer("/result/value").and_then(Value::as_bool),
            Some(true)
        );

        let iso_eval = mux
            .eval_in_world(
                page_a,
                true,
                "globalThis.__iso_marker",
                true,
                Duration::from_secs(3),
            )
            .await
            .expect("iso eval");
        assert_eq!(
            iso_eval.pointer("/result/value").and_then(Value::as_str),
            Some("isolated_only")
        );

        // `tap` without `hasTouch: true` must fail deterministically; with `hasTouch: true` succeeds!
        assert!(
            mux.dispatch_input(page_a, InputAction::Tap { x: 10.0, y: 10.0 }, None)
                .await
                .is_err()
        );
        mux.dispatch_input(page_b, InputAction::Tap { x: 10.0, y: 10.0 }, None)
            .await
            .expect("tap on hasTouch context");

        // Verify dblclick dispatches 2 mousedown/mouseup/click pairs + dblclick.detail === 2,
        // fill("") sends Delete key, and CJK type uses insertText!
        mux.goto(
            page_a,
            "data:text/html,<button id='b'>btn</button><input id='i' value='abc'>",
            "load",
            Duration::from_secs(5),
        )
        .await
        .expect("goto data url");
        mux.eval_in_world(
            page_a,
            false,
            r#"
            window.__clicks = 0;
            window.__dblDetail = 0;
            window.__keys = [];
            const b = document.getElementById('b');
            b.addEventListener('click', () => { window.__clicks++; });
            b.addEventListener('dblclick', (e) => { window.__dblDetail = e.detail; });
            const inp = document.getElementById('i');
            inp.addEventListener('keydown', (e) => { window.__keys.push(e.key); });
            "#,
            true,
            Duration::from_secs(3),
        )
        .await
        .unwrap();

        mux.dispatch_input(
            page_a,
            InputAction::DblClick {
                x: 20.0,
                y: 20.0,
                button: "left".into(),
            },
            None,
        )
        .await
        .unwrap();

        mux.eval_in_world(
            page_a,
            false,
            "const i = document.getElementById('i'); i.focus(); i.select(); true",
            true,
            Duration::from_secs(3),
        )
        .await
        .unwrap();
        mux.dispatch_input(
            page_a,
            InputAction::FillText {
                text: String::new(),
            },
            None,
        )
        .await
        .unwrap();
        mux.dispatch_input(
            page_a,
            InputAction::TypeText {
                text: "a中".into()
            },
            None,
        )
        .await
        .unwrap();

        let check = mux
            .eval_in_world(
                page_a,
                false,
                "({ clicks: window.__clicks, dblDetail: window.__dblDetail, keys: window.__keys, val: document.getElementById('i').value })",
                true,
                Duration::from_secs(3),
            )
            .await
            .unwrap();
        let val = check.pointer("/result/value").cloned().unwrap();
        assert_eq!(val["clicks"], 2);
        assert_eq!(val["dblDetail"], 2);
        assert_eq!(val["keys"], json!(["Delete", "a"]));
        assert_eq!(val["val"], "a中");

        mux.release_context(&ctx_a).await.expect("release A");
        mux.release_context(&ctx_b).await.expect("release B");
        mux.shutdown();
    }

    #[tokio::test]
    async fn concurrent_detach_crash_clear_and_release_never_deadlocks() {
        let epoch = Arc::new(AtomicU64::new(1));
        let (ev_tx, ev_rx) = mpsc::unbounded_channel();
        let transport = CdpPipeTransport::spawn(
            std::path::Path::new("/bin/sh"),
            &["-c".into(), "sleep 1".into()],
            Arc::clone(&epoch),
            ev_tx,
        )
        .expect("spawn sh");

        let mux = Arc::new(CdpBrowserMux {
            conn_id: NEXT_MUX_CONN_ID.fetch_add(1, Ordering::Relaxed),
            browser_epoch: Arc::clone(&epoch),
            draining_unhealthy: AtomicBool::new(false),
            transport,
            rt_handle: tokio::runtime::Handle::current(),
            microkernel_source: String::new(),
            next_page_id: AtomicU64::new(1),
            pages: Mutex::new(HashMap::new()),
            page_notifies: Mutex::new(HashMap::new()),
            wake_notifies: Mutex::new(HashMap::new()),
            session_to_page: Mutex::new(HashMap::new()),
            closing_sessions: Mutex::new(HashSet::new()),
            target_to_page: Mutex::new(HashMap::new()),
            context_to_pages: Mutex::new(HashMap::new()),
            target_inventory: Mutex::new(TargetInventory::default()),
            target_destroyed_notify: Notify::new(),
            exec_contexts: Mutex::new(HashMap::new()),
            remote_objects: Mutex::new(HashMap::new()),
            download_to_page: Mutex::new(HashMap::new()),
            warm_pool: Mutex::new(VecDeque::new()),
            warm_notify: Notify::new(),
            slot_semaphore: Arc::new(Semaphore::new(2)),
            created_semaphore: Arc::new(Semaphore::new(2)),
            active_permits: Mutex::new(HashMap::new()),
            created_permits: Mutex::new(HashMap::new()),
            current_active_leases: AtomicUsize::new(0),
            peak_active_leases: AtomicUsize::new(0),
            cleanup_tasks: AtomicUsize::new(0),
            cleanup_done: Notify::new(),
            last_cdp_rtt_us: AtomicU64::new(1000),
            ttfb_tracker: Mutex::new(TtfbTracker::default()),
            renderer_limit: 2,
            created_capacity: 2,
            warm_target: 0,
            replenishing: AtomicBool::new(false),
        });
        let mux_ev = Arc::clone(&mux);
        tokio::spawn(async move {
            mux_ev.event_loop(ev_rx).await;
        });

        let stress = async {
            for idx in 1u64..=64 {
                let ctx_id = format!("ctx-{idx}");
                let sid = format!("sid-{idx}");
                let tid = format!("tid-{idx}");
                let st = Arc::new(Mutex::new(PageState {
                    browser_context_id: ctx_id.clone(),
                    main_target_id: tid.clone(),
                    main_session_id: sid.clone(),
                    main_frame_id: tid.clone(),
                    sessions: HashSet::from([sid.clone()]),
                    initialized_sessions: HashSet::new(),
                    isolated_contexts: HashMap::new(),
                    injected_iso_contexts: HashSet::new(),
                    manual_iso_creations_inflight: 0,
                    main_contexts: HashMap::new(),
                    current_url: "about:blank".into(),
                    viewport_size: (1280, 720),
                    viewport_dsf_bits: 1.0_f64.to_bits(),
                    viewport_mobile: false,
                    last_user_agent: None,
                    last_timezone_id: None,
                    last_color_scheme: None,
                    bytes_loaded: 0,
                    visited_origins: HashSet::new(),
                    has_touch: false,
                    extra_headers_dirty: false,
                    media_dirty: false,
                    offline_dirty: false,
                    cdp_event_passthru: false,
                    non_recyclable_state: false,
                    route_enabled: false,
                    route_epoch: 0,
                    http_credentials: None,
                    auth_attempted: HashSet::new(),
                    init_scripts: Vec::new(),
                    current_loader_id: None,
                    current_doc_dcl: true,
                    current_doc_load: true,
                    doc_generation: 1,
                    dom_content_loaded_seq: 1,
                    load_seq: 1,
                    within_doc_nav_seq: 0,
                    dcl_loaders: HashSet::new(),
                    load_loaders: HashSet::new(),
                    active_hop_by_cdp_id: HashMap::new(),
                    inflight_requests: HashMap::new(),
                    last_network_activity: Instant::now(),
                    next_event_seq: 1,
                    events: VecDeque::new(),
                    network_tracks: HashMap::new(),
                    completed_track_order: VecDeque::new(),
                    fulfilled_bodies: HashMap::new(),
                    fulfilled_bodies_order: VecDeque::new(),
                    fulfilled_bodies_bytes: 0,
                    paused_requests: HashMap::new(),
                    next_pause_id: 1,
                    recycle_count: 32,
                    crashed: true,
                    closed: false,
                }));
                mux.pages.lock().insert(idx, st);
                mux.session_to_page.lock().insert(sid.clone(), idx);
                mux.target_to_page.lock().insert(tid, idx);
                mux.context_to_pages
                    .lock()
                    .insert(ctx_id.clone(), vec![idx]);
                mux.register_exec_context(&sid, 100 + idx as i64, idx, "f1", true, true);

                let m1 = Arc::clone(&mux);
                let sid1 = sid.clone();
                let t1 = tokio::spawn(async move {
                    m1.handle_cdp_event(CdpEvent {
                        browser_epoch: 1,
                        session_id: Some(sid1.clone()),
                        method: "Runtime.executionContextsCleared".into(),
                        params: json!({}),
                    })
                    .await;
                    m1.handle_cdp_event(CdpEvent {
                        browser_epoch: 1,
                        session_id: Some(sid1.clone()),
                        method: "Inspector.targetCrashed".into(),
                        params: json!({}),
                    })
                    .await;
                    m1.handle_cdp_event(CdpEvent {
                        browser_epoch: 1,
                        session_id: None,
                        method: "Target.detachedFromTarget".into(),
                        params: json!({ "sessionId": sid1 }),
                    })
                    .await;
                });

                let m2 = Arc::clone(&mux);
                let t2 = tokio::spawn(async move {
                    let removed = { m2.pages.lock().remove(&idx) };
                    if let Some(p) = removed {
                        let (fid, sids) = {
                            let mut g = p.lock();
                            g.closed = true;
                            (
                                g.main_frame_id.clone(),
                                g.sessions.iter().cloned().collect::<Vec<_>>(),
                            )
                        };
                        m2.target_to_page.lock().remove(&fid);
                        let mut s2p = m2.session_to_page.lock();
                        for s in sids {
                            s2p.remove(&s);
                        }
                    }
                    m2.context_to_pages.lock().remove(&ctx_id);
                });
                let _ = tokio::join!(t1, t2);
            }
        };

        tokio::time::timeout(Duration::from_secs(3), stress)
            .await
            .expect("concurrent mux event and cleanup stress must not deadlock");
        mux.shutdown();
    }

    #[tokio::test]
    async fn single_slot_sequential_set_content_destroys_old_document_and_cancels_creation_cleanly()
    {
        let bin = match resolve_headless_shell_binary() {
            Ok(b) => b,
            Err(e) if std::env::var("PLAYWEFT_ALLOW_NO_BROWSER").as_deref() == Ok("1") => {
                eprintln!("skipping real browser test: {e}");
                return;
            }
            Err(e) => panic!("chromium_headless_shell required: {e}"),
        };
        let mux = CdpBrowserMux::launch(Some(bin), 1, 1, String::new())
            .await
            .expect("launch 1-slot mux");

        // Test 1 mutates DOM, window globals, and starts an interval timer on `about:blank` without `goto` (`R2-P0-01`)!
        let (ctx_1, page_1) = mux
            .lease_context(ContextLeaseOptions::default())
            .await
            .expect("lease 1");
        mux.eval_in_world(
            page_1,
            false,
            r#"
            document.open();
            document.write("<h1 id='dirty'>Dirty DOM</h1>");
            document.close();
            window.__dirty_global = "leaked";
            setInterval(() => { window.__dirty_timer = (window.__dirty_timer || 0) + 1; }, 2);
            true
            "#,
            true,
            Duration::from_secs(3),
        )
        .await
        .expect("mutate about:blank");
        mux.release_context(&ctx_1).await.expect("release 1");

        // Test 2 on the 1-slot mux MUST receive a brand-new `page_id` and pristine `about:blank` document!
        let (ctx_2, page_2) = mux
            .lease_context(ContextLeaseOptions::default())
            .await
            .expect("lease 2");
        assert_ne!(page_1, page_2);
        let check = mux
            .eval_in_world(
                page_2,
                false,
                "typeof window.__dirty_global === 'undefined' && typeof window.__dirty_timer === 'undefined' && document.getElementById('dirty') === null",
                true,
                Duration::from_secs(3),
            )
            .await
            .expect("verify pristine about:blank");
        assert_eq!(
            check.pointer("/result/value").and_then(Value::as_bool),
            Some(true)
        );
        mux.release_context(&ctx_2).await.expect("release 2");

        // Exercise cancellation during context creation / warmup (`R2-P1-03`) and verify clean drain + subsequent lease!
        for _ in 0..4 {
            let m = Arc::clone(&mux);
            let h =
                tokio::spawn(async move { m.lease_context(ContextLeaseOptions::default()).await });
            tokio::time::sleep(Duration::from_micros(50)).await;
            h.abort();
            if let Ok(Ok((c, _))) = h.await {
                let _ = mux.release_context(&c).await;
            }
        }
        mux.await_cleanup_tasks(Duration::from_secs(3)).await;

        let (ctx_3, _page_3) = mux
            .lease_context(ContextLeaseOptions::default())
            .await
            .expect("lease after aborted creations");
        assert_eq!(mux.peak_active_leases(), 1);
        mux.release_context(&ctx_3).await.expect("release 3");
        mux.await_cleanup_tasks(Duration::from_secs(3)).await;
        mux.shutdown();
    }

    #[test]
    fn target_inventory_concurrent_dispose_and_destroy_never_deadlocks() {
        // R6-P0-01 & R6-P2-03:
        // 1. Deterministically inject an external popup `targetCreated` + `targetDestroyed` pair
        //    WHILE an internal creation is pending; verify the external popup is NEVER classified
        //    as internal and permanently disqualifies the context via `had_secondary_target`.
        {
            let mut inv = TargetInventory::default();
            inv.begin_internal_creation("ctx-race");
            inv.on_target_created("ctx-race", "ext-popup-1");
            assert!(!inv.internal_targets.contains("ext-popup-1"));
            assert!(inv.has_unreconciled_or_secondary("ctx-race"));
            // External popup self-closes BEFORE `Target.createTarget` returns!
            inv.on_target_destroyed("ext-popup-1");
            // Internal target arrives and reconciles its exact ID
            inv.on_target_created("ctx-race", "internal-page-1");
            inv.reconcile_internal_target("ctx-race", "internal-page-1");
            inv.end_internal_creation("ctx-race");
            assert!(inv.internal_targets.contains("internal-page-1"));
            assert!(!inv.internal_targets.contains("ext-popup-1"));
            assert!(
                inv.had_secondary_target.contains("ctx-race"),
                "unmatched external popup destroyed during internal creation must permanently disqualify context"
            );
        }

        // 2. Concurrent hammer of production `TargetInventory` transitions under a hard external deadline.
        let inv = Arc::new(Mutex::new(TargetInventory::default()));
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        for worker in 0..4 {
            let inv_c = Arc::clone(&inv);
            let tx = done_tx.clone();
            std::thread::spawn(move || {
                for i in 0..500 {
                    let bcid = format!("ctx-{}", (i + worker) % 8);
                    let tid = format!("tgt-{worker}-{i}");
                    if i % 4 == 0 {
                        inv_c.lock().begin_internal_creation(&bcid);
                        inv_c.lock().on_target_created(&bcid, &tid);
                        inv_c.lock().reconcile_internal_target(&bcid, &tid);
                        inv_c.lock().end_internal_creation(&bcid);
                    } else {
                        inv_c.lock().on_target_created(&bcid, &tid);
                    }
                    if i % 3 == 0 {
                        inv_c.lock().on_target_destroyed(&tid);
                    } else if i % 5 == 0 {
                        inv_c.lock().dispose_context(&bcid);
                    }
                }
                let _ = tx.send(worker);
            });
        }
        drop(done_tx);
        for _ in 0..4 {
            done_rx
                .recv_timeout(Duration::from_secs(5))
                .expect("TargetInventory concurrent hammer exceeded hard 5s deadlock deadline");
        }
    }

    #[tokio::test]
    async fn inplace_recycle_reuses_same_context_and_clears_history_and_storage() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let bin = match resolve_headless_shell_binary() {
            Ok(b) => b,
            Err(_) if std::env::var_os("PLAYWEFT_ALLOW_NO_BROWSER").is_some() => return,
            Err(e) => panic!("chromium_headless_shell required: {e}"),
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let mut buf = [0u8; 1024];
                    let _ = stream.read(&mut buf).await;
                    let body = "<html><body><h1>ok</h1></body></html>";
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });

        let mux = CdpBrowserMux::launch(
            Some(bin),
            1,
            1,
            "globalThis.__pw = { ping: () => 'ok' };".to_string(),
        )
        .await
        .expect("launch 1-slot mux");

        let mut first_ctx = String::new();
        for i in 0..5 {
            let (ctx_id, pid) = mux
                .lease_context(ContextLeaseOptions::default())
                .await
                .expect("lease");
            if i == 0 {
                first_ctx = ctx_id.clone();
            }
            let pre_state = mux
                .eval_in_world(
                    pid,
                    false,
                    "JSON.stringify({ wn: window.name, hl: history.length })",
                    true,
                    Duration::from_secs(3),
                )
                .await
                .expect("eval pre state");
            assert_eq!(
                pre_state.pointer("/result/value").and_then(Value::as_str),
                Some("{\"wn\":\"\",\"hl\":1}")
            );
            mux.goto(
                pid,
                &format!("http://127.0.0.1:{port}/page-{i}"),
                "load",
                Duration::from_secs(5),
            )
            .await
            .expect("goto");
            let prev_ls = mux
                .eval_in_world(
                    pid,
                    false,
                    "JSON.stringify({ ls: localStorage.getItem('k'), wn: window.name })",
                    true,
                    Duration::from_secs(3),
                )
                .await
                .expect("eval state");
            assert_eq!(
                prev_ls.pointer("/result/value").and_then(Value::as_str),
                Some("{\"ls\":null,\"wn\":\"\"}")
            );
            mux.eval_in_world(
                pid,
                false,
                "localStorage.setItem('k', 'dirty'); window.name = 'dirty'; history.pushState({}, '', '/pushed');",
                true,
                Duration::from_secs(3),
            )
            .await
            .expect("mutate state");
            mux.release_context(&ctx_id).await.expect("release");
            assert_eq!(
                ctx_id, first_ctx,
                "expected in-place context reuse on cycle {i}"
            );
        }
        mux.shutdown();
    }
}
