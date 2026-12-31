//! Single-browser multi-context CDP multiplexer, target capability matrix, and physical input (`docs/03`).

use crate::pipe::{CdpError, CdpEvent, CdpPipeTransport, resolve_headless_shell_binary};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tokio::sync::{Notify, mpsc};

pub const ISOLATED_WORLD_NAME: &str = "__playweft_world__";
pub const WAKE_BINDING_NAME: &str = "__pw_wake";
const PAGE_EVENT_RING_CAP: usize = 1024;
const DISPOSE_ACK_TIMEOUT: Duration = Duration::from_secs(3);
const SHARED_GEN_ROTATE_BYTES: u64 = 2_500_000;
const SHARED_GEN_HEAVY_THRESHOLD: u64 = 1_500_000;
const SHARED_TAB_MAX_BYTES: u64 = 1_500_000;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ContextLeaseOptions {
    pub viewport_width: Option<u32>,
    pub viewport_height: Option<u32>,
    pub device_scale_factor: Option<f64>,
    pub is_mobile: bool,
    pub has_touch: bool,
    pub user_agent: Option<String>,
    pub timezone_id: Option<String>,
    pub offline: bool,
    pub extra_http_headers: Option<HashMap<String, String>>,
    pub http_credentials: Option<(String, String)>,
    #[serde(default)]
    pub shared_pool: bool,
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
    DblClick { x: f64, y: f64, button: String },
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

/// RAII single-decision guarantee for `Fetch.requestPaused` (`docs/04` §3.2.2).
/// If dropped without explicit settlement, automatically sends `Fetch.failRequest(Aborted)`.
struct PausedRequestGuard {
    transport: Arc<CdpPipeTransport>,
    rt_handle: tokio::runtime::Handle,
    session_id: String,
    fetch_request_id: String,
    pub network_id: Option<String>,
    pub url: String,
    pub settled: AtomicBool,
}

impl Drop for PausedRequestGuard {
    fn drop(&mut self) {
        if !self.settled.swap(true, Ordering::AcqRel) && !self.transport.is_closed() {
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

struct NetworkTrack {
    session_id: String,
    url: String,
    is_main_document: bool,
    status: Option<u16>,
    headers: HashMap<String, String>,
    response_emitted: bool,
    finished_emitted: bool,
    failed_error: Option<String>,
}

struct PageState {
    browser_context_id: String,
    main_session_id: String,
    main_frame_id: String,
    sessions: HashSet<String>,
    isolated_contexts: HashMap<(String, String), i64>, // (session_id, frame_id) -> contextId
    main_contexts: HashMap<(String, String), i64>,
    current_url: String,
    viewport_size: (u32, u32),
    last_user_agent: Option<String>,
    last_timezone_id: Option<String>,
    bytes_loaded: u64,
    visited_origins: HashSet<String>,
    has_touch: bool,
    extra_headers_dirty: bool,
    media_dirty: bool,
    offline_dirty: bool,
    route_enabled: bool,
    http_credentials: Option<(String, String)>,
    auth_attempted: HashSet<String>,
    init_scripts: Vec<String>,
    dom_content_loaded_seq: u64,
    load_seq: u64,
    within_doc_nav_seq: u64,
    inflight_requests: HashSet<String>,
    last_network_activity: Instant,
    next_event_seq: u64,
    events: VecDeque<PageEventRecord>,
    network_tracks: HashMap<String, NetworkTrack>,
    fulfilled_bodies: HashMap<String, FulfilledBody>,
    paused_requests: HashMap<u64, Arc<PausedRequestGuard>>,
    next_pause_id: u64,
    recycle_count: u32,
    crashed: bool,
    closed: bool,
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
}

struct WarmEntry {
    browser_context_id: String,
    page_id: u64,
}

struct SharedContextGen {
    browser_context_id: String,
    active_leases: AtomicU64,
    bytes_loaded: AtomicU64,
    nav_count: AtomicU64,
    idle_pages: Mutex<VecDeque<u64>>,
    retired: AtomicBool,
    disposed: AtomicBool,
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
    target_to_page: Mutex<HashMap<String, u64>>,
    context_to_pages: Mutex<HashMap<String, Vec<u64>>>,
    exec_contexts: Mutex<HashMap<ContextIdentityKey, ContextOrigin>>,
    warm_pool: Mutex<VecDeque<WarmEntry>>,
    active_shared_gen: tokio::sync::Mutex<Option<Arc<SharedContextGen>>>,
    shared_generations: Mutex<HashMap<String, Arc<SharedContextGen>>>,
    renderer_limit: usize,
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
        let bin = match executable {
            Some(p) => p,
            None => resolve_headless_shell_binary()?,
        };
        let browser_epoch = Arc::new(AtomicU64::new(1));
        let (ev_tx, ev_rx) = mpsc::unbounded_channel();
        let args = CdpPipeTransport::default_chromium_args(renderer_limit);
        let transport = CdpPipeTransport::spawn(&bin, &args, Arc::clone(&browser_epoch), ev_tx)?;

        let mux = Arc::new(Self {
            conn_id: 1,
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
            target_to_page: Mutex::new(HashMap::new()),
            context_to_pages: Mutex::new(HashMap::new()),
            exec_contexts: Mutex::new(HashMap::new()),
            warm_pool: Mutex::new(VecDeque::new()),
            active_shared_gen: tokio::sync::Mutex::new(None),
            shared_generations: Mutex::new(HashMap::new()),
            renderer_limit: renderer_limit.max(1),
            warm_target,
            replenishing: AtomicBool::new(false),
        });

        let mux_events = Arc::clone(&mux);
        tokio::spawn(async move {
            mux_events.event_loop(ev_rx).await;
        });

        mux.replenish_warm_pool().await;
        Ok(mux)
    }

    pub fn is_healthy(&self) -> bool {
        !self.transport.is_closed() && !self.draining_unhealthy.load(Ordering::Acquire)
    }

    pub fn child_pid(&self) -> Option<u32> {
        self.transport.child_pid()
    }

    pub fn shutdown(&self) {
        self.pages.lock().clear();
        self.warm_pool.lock().clear();
        self.transport.shutdown();
    }

    async fn create_raw_context_and_page(&self) -> Result<WarmEntry, CdpError> {
        let ctx_res = self
            .transport
            .send_command(
                None,
                "Target.createBrowserContext",
                json!({ "disposeOnDetach": true }),
                Some(Duration::from_secs(5)),
            )
            .await?;
        let browser_context_id = ctx_res
            .get("browserContextId")
            .and_then(Value::as_str)
            .ok_or_else(|| CdpError::InvalidInput("missing browserContextId".into()))?
            .to_string();

        let page_id = self.create_page_in_context(&browser_context_id).await?;
        Ok(WarmEntry {
            browser_context_id,
            page_id,
        })
    }

    pub async fn create_page_in_context(&self, browser_context_id: &str) -> Result<u64, CdpError> {
        let page_id = self.next_page_id.fetch_add(1, Ordering::Relaxed);
        let notify = Arc::new(Notify::new());
        let wake_notify = Arc::new(Notify::new());
        self.page_notifies
            .lock()
            .insert(page_id, Arc::clone(&notify));
        self.wake_notifies
            .lock()
            .insert(page_id, Arc::clone(&wake_notify));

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

        // Check if auto-attach already attached it, else attach explicitly.
        let session_id = {
            let existing = self
                .pages
                .lock()
                .get(&page_id)
                .map(|p| p.lock().main_session_id.clone());
            if let Some(sid) = existing
                && !sid.is_empty()
            {
                sid
            } else {
                self.target_to_page
                    .lock()
                    .insert(target_id.clone(), page_id);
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
            main_session_id: session_id.clone(),
            main_frame_id: target_id.clone(),
            sessions: HashSet::from([session_id.clone()]),
            isolated_contexts: HashMap::new(),
            main_contexts: HashMap::new(),
            current_url: "about:blank".to_string(),
            viewport_size: (1280, 720),
            last_user_agent: None,
            last_timezone_id: None,
            bytes_loaded: 0,
            visited_origins: HashSet::new(),
            has_touch: false,
            extra_headers_dirty: false,
            media_dirty: false,
            offline_dirty: false,
            route_enabled: false,
            http_credentials: None,
            auth_attempted: HashSet::new(),
            init_scripts: Vec::new(),
            dom_content_loaded_seq: 0,
            load_seq: 0,
            within_doc_nav_seq: 0,
            inflight_requests: HashSet::new(),
            last_network_activity: Instant::now(),
            next_event_seq: 1,
            events: VecDeque::with_capacity(64),
            network_tracks: HashMap::new(),
            fulfilled_bodies: HashMap::new(),
            paused_requests: HashMap::new(),
            next_pause_id: 1,
            recycle_count: 0,
            crashed: false,
            closed: false,
        }));

        self.pages.lock().insert(page_id, Arc::clone(&page_state));
        self.session_to_page
            .lock()
            .insert(session_id.clone(), page_id);
        self.context_to_pages
            .lock()
            .entry(browser_context_id.to_string())
            .or_default()
            .push(page_id);

        self.initialize_target_session(&session_id, "page", Some(&target_id), Some(page_id))
            .await;
        Ok(page_id)
    }

    /// Initializes an attached CDP target strictly by `target_type` (`docs/03` §1.2),
    /// ALWAYS calling `Runtime.runIfWaitingForDebugger` before returning so no target hangs.
    async fn initialize_target_session(
        &self,
        session_id: &str,
        target_type: &str,
        frame_or_target_id: Option<&str>,
        owner_page_id: Option<u64>,
    ) {
        let timeout = Some(Duration::from_secs(5));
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
                        "maxTotalBufferSize": 32_000_000,
                        "maxResourceBufferSize": 16_000_000,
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
                let _ = tokio::join!(f_page, f_life, f_rt, f_net, f_bind, f_auto);

                if target_type == "page" {
                    let f_vp = self.transport.send_command(
                        Some(session_id),
                        "Emulation.setDeviceMetricsOverride",
                        json!({
                            "width": 1280,
                            "height": 720,
                            "deviceScaleFactor": 1.0,
                            "mobile": false,
                        }),
                        timeout,
                    );
                    let f_focus = self.transport.send_command(
                        Some(session_id),
                        "Emulation.setFocusEmulationEnabled",
                        json!({ "enabled": true }),
                        timeout,
                    );
                    let _ = tokio::join!(f_vp, f_focus);
                }

                if !self.microkernel_source.is_empty() {
                    let _ = self
                        .transport
                        .send_command(
                            Some(session_id),
                            "Page.addScriptToEvaluateOnNewDocument",
                            json!({
                                "source": self.microkernel_source,
                                "worldName": ISOLATED_WORLD_NAME,
                                "runImmediately": target_type == "iframe",
                            }),
                            timeout,
                        )
                        .await;
                }

                // Inherit Page-scoped route interception and user init scripts if already set.
                let (route_enabled, init_scripts) = owner_page_id
                    .and_then(|pid| self.pages.lock().get(&pid).cloned())
                    .map(|p| {
                        let g = p.lock();
                        (g.route_enabled, g.init_scripts.clone())
                    })
                    .unwrap_or((false, Vec::new()));

                for script in init_scripts {
                    let _ = self
                        .transport
                        .send_command(
                            Some(session_id),
                            "Page.addScriptToEvaluateOnNewDocument",
                            json!({ "source": script, "runImmediately": true }),
                            timeout,
                        )
                        .await;
                }

                if route_enabled {
                    let _ = self
                        .transport
                        .send_command(
                            Some(session_id),
                            "Network.setCacheDisabled",
                            json!({ "cacheDisabled": true }),
                            timeout,
                        )
                        .await;
                    let _ = self
                        .transport
                        .send_command(
                            Some(session_id),
                            "Fetch.enable",
                            json!({ "handleAuthRequests": true }),
                            timeout,
                        )
                        .await;
                }

                // Eagerly activate isolated world on OOPIF attachment; top-level `about:blank`
                // activates lazily in `eval_in_world` or on first `goto` to avoid triple-compiling 35KB JS.
                if target_type == "iframe"
                    && let Some(fid) = frame_or_target_id
                    && !self.microkernel_source.is_empty()
                {
                    let has_iso = owner_page_id
                        .and_then(|pid| self.pages.lock().get(&pid).cloned())
                        .map(|p| {
                            p.lock()
                                .isolated_contexts
                                .contains_key(&(session_id.to_string(), fid.to_string()))
                        })
                        .unwrap_or(false);
                    if !has_iso
                        && let Ok(world) = self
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
                            .await
                        && let Some(ctx_id) =
                            world.get("executionContextId").and_then(Value::as_i64)
                    {
                        if let Some(pid) = owner_page_id {
                            self.register_exec_context(session_id, ctx_id, pid, fid, true);
                        }
                        let _ = self
                            .transport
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
                            .await;
                    }
                }
            }
            "worker" | "shared_worker" => {
                // Strictly NO Page.* or Emulation.* on workers (`docs/03` §1.2)!
                let _ = self
                    .transport
                    .send_command(Some(session_id), "Runtime.enable", json!({}), timeout)
                    .await;
                let _ = self
                    .transport
                    .send_command(
                        Some(session_id),
                        "Network.enable",
                        json!({
                            "maxTotalBufferSize": 100_000_000,
                            "maxResourceBufferSize": 50_000_000,
                        }),
                        timeout,
                    )
                    .await;
                let _ = self
                    .transport
                    .send_command(
                        Some(session_id),
                        "Target.setAutoAttach",
                        json!({
                            "autoAttach": true,
                            "waitForDebuggerOnStart": false,
                            "flatten": true,
                        }),
                        timeout,
                    )
                    .await;
            }
            "service_worker" => {
                let _ = self
                    .transport
                    .send_command(Some(session_id), "Runtime.enable", json!({}), timeout)
                    .await;
            }
            _ => {}
        }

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

    fn register_exec_context(
        &self,
        session_id: &str,
        context_id: i64,
        page_id: u64,
        frame_id: &str,
        is_isolated: bool,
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
        if let Some(page) = self.pages.lock().get(&page_id).cloned() {
            let mut g = page.lock();
            if is_isolated {
                g.isolated_contexts
                    .insert((session_id.to_string(), frame_id.to_string()), context_id);
            } else {
                g.main_contexts
                    .insert((session_id.to_string(), frame_id.to_string()), context_id);
            }
        }
    }

    async fn replenish_warm_pool(self: &Arc<Self>) {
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
            let current = self.warm_pool.lock().len();
            if current >= self.warm_target {
                break;
            }
            match self.create_raw_context_and_page().await {
                Ok(entry) => {
                    self.warm_pool.lock().push_back(entry);
                }
                Err(_) => break,
            }
        }
        self.replenishing.store(false, Ordering::Release);
    }

    pub async fn lease_context(
        self: &Arc<Self>,
        opts: ContextLeaseOptions,
    ) -> Result<(String, u64), CdpError> {
        let can_share = opts.shared_pool
            && !opts.is_mobile
            && !opts.has_touch
            && !opts.offline
            && opts.extra_http_headers.is_none()
            && opts.http_credentials.is_none();

        let entry = if can_share {
            let sgen = {
                let mut guard = self.active_shared_gen.lock().await;
                let existing_valid = guard
                    .as_ref()
                    .filter(|g| {
                        !g.retired.load(Ordering::Acquire) && !g.disposed.load(Ordering::Acquire)
                    })
                    .cloned();
                match existing_valid {
                    Some(g) => {
                        g.active_leases.fetch_add(1, Ordering::AcqRel);
                        g
                    }
                    None => {
                        let ctx_res = self
                            .transport
                            .send_command(
                                None,
                                "Target.createBrowserContext",
                                json!({ "disposeOnDetach": true }),
                                Some(Duration::from_secs(5)),
                            )
                            .await?;
                        let id = ctx_res
                            .get("browserContextId")
                            .and_then(Value::as_str)
                            .ok_or_else(|| {
                                CdpError::InvalidInput("missing browserContextId".into())
                            })?
                            .to_string();
                        let fresh = Arc::new(SharedContextGen {
                            browser_context_id: id.clone(),
                            active_leases: AtomicU64::new(1),
                            bytes_loaded: AtomicU64::new(0),
                            nav_count: AtomicU64::new(0),
                            idle_pages: Mutex::new(VecDeque::new()),
                            retired: AtomicBool::new(false),
                            disposed: AtomicBool::new(false),
                        });
                        self.shared_generations
                            .lock()
                            .insert(id, Arc::clone(&fresh));
                        *guard = Some(Arc::clone(&fresh));
                        fresh
                    }
                }
            };

            let reused_pid = { sgen.idle_pages.lock().pop_front() };
            let page_id = match reused_pid {
                Some(pid) if self.pages.lock().contains_key(&pid) => pid,
                _ => match self.create_page_in_context(&sgen.browser_context_id).await {
                    Ok(pid) => pid,
                    Err(e) => {
                        sgen.active_leases.fetch_sub(1, Ordering::AcqRel);
                        return Err(e);
                    }
                },
            };
            WarmEntry {
                browser_context_id: sgen.browser_context_id.clone(),
                page_id,
            }
        } else {
            let popped = { self.warm_pool.lock().pop_front() };
            let w = match popped {
                Some(w) => w,
                None => self.create_raw_context_and_page().await?,
            };
            let mux_bg = Arc::clone(self);
            tokio::spawn(async move {
                mux_bg.replenish_warm_pool().await;
            });
            w
        };

        let sid = self.main_session_id(entry.page_id)?;
        let timeout = Some(Duration::from_secs(5));

        if let Some(page) = self.pages.lock().get(&entry.page_id).cloned() {
            let mut g = page.lock();
            g.has_touch = opts.has_touch;
            g.http_credentials = opts.http_credentials.clone();
            if opts.extra_http_headers.is_some() {
                g.extra_headers_dirty = true;
            }
            if opts.offline {
                g.offline_dirty = true;
            }
        }

        let vw = opts.viewport_width.unwrap_or(1280);
        let vh = opts.viewport_height.unwrap_or(720);
        let dsf = opts.device_scale_factor.unwrap_or(1.0);
        let needs_vp = self
            .pages
            .lock()
            .get(&entry.page_id)
            .map(|p| {
                let mut g = p.lock();
                let changed = g.viewport_size != (vw, vh)
                    || (dsf - 1.0).abs() > f64::EPSILON
                    || opts.is_mobile;
                g.viewport_size = (vw, vh);
                changed
            })
            .unwrap_or(true);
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

        let needs_ua = self
            .pages
            .lock()
            .get(&entry.page_id)
            .map(|p| {
                let mut g = p.lock();
                if g.last_user_agent != opts.user_agent {
                    g.last_user_agent = opts.user_agent.clone();
                    true
                } else {
                    false
                }
            })
            .unwrap_or(opts.user_agent.is_some());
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

        let needs_tz = self
            .pages
            .lock()
            .get(&entry.page_id)
            .map(|p| {
                let mut g = p.lock();
                if g.last_timezone_id != opts.timezone_id {
                    g.last_timezone_id = opts.timezone_id.clone();
                    true
                } else {
                    false
                }
            })
            .unwrap_or(opts.timezone_id.is_some());
        if needs_tz {
            let tz_str = opts.timezone_id.as_deref().unwrap_or("");
            let _ = self
                .transport
                .send_command(
                    Some(&sid),
                    "Emulation.setTimezoneOverride",
                    json!({ "timezoneId": tz_str }),
                    timeout,
                )
                .await;
        }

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

        if opts.offline {
            self.set_offline(entry.page_id, true).await?;
        }

        Ok((entry.browser_context_id, entry.page_id))
    }

    pub async fn release_leased_slot(
        &self,
        page_id: u64,
        browser_context_id: &str,
    ) -> Result<(), CdpError> {
        let shared_gen = {
            self.shared_generations
                .lock()
                .get(browser_context_id)
                .cloned()
        };
        let Some(sgen) = shared_gen else {
            return self.release_context(browser_context_id).await;
        };

        let is_retired = sgen.retired.load(Ordering::Acquire);
        if is_retired {
            let mut active_guard = self.active_shared_gen.lock().await;
            if active_guard
                .as_ref()
                .is_some_and(|cur| cur.browser_context_id == sgen.browser_context_id)
            {
                *active_guard = None;
            }
        }

        let page_opt = { self.pages.lock().get(&page_id).cloned() };
        if !is_retired && let Some(page_arc) = page_opt {
            let candidate = {
                let mut g = page_arc.lock();
                g.paused_requests.clear();
                g.visited_origins.clear();
                let heavy = g.bytes_loaded >= SHARED_TAB_MAX_BYTES;
                g.bytes_loaded = 0;
                let clean = self.is_healthy()
                    && !g.crashed
                    && !heavy
                    && !g.has_touch
                    && g.init_scripts.is_empty()
                    && g.sessions.len() == 1;
                if clean {
                    g.recycle_count += 1;
                    let do_gc = g.recycle_count.is_multiple_of(4);
                    let hdr_dirty = std::mem::replace(&mut g.extra_headers_dirty, false);
                    let media_dirty = std::mem::replace(&mut g.media_dirty, false);
                    let off_dirty = std::mem::replace(&mut g.offline_dirty, false);
                    Some((
                        g.main_session_id.clone(),
                        g.route_enabled,
                        do_gc,
                        hdr_dirty,
                        media_dirty,
                        off_dirty,
                        g.current_url.clone(),
                    ))
                } else {
                    None
                }
            };

            if let Some((sid, was_routed, do_gc, hdr_dirty, media_dirty, off_dirty, was_url)) =
                candidate
            {
                let scrub_timeout = Some(Duration::from_secs(2));
                if hdr_dirty {
                    let _ = self
                        .transport
                        .send_command(
                            Some(&sid),
                            "Network.setExtraHTTPHeaders",
                            json!({ "headers": {} }),
                            scrub_timeout,
                        )
                        .await;
                }
                if media_dirty {
                    let _ = self
                        .transport
                        .send_command(
                            Some(&sid),
                            "Emulation.setEmulatedMedia",
                            json!({ "features": [] }),
                            scrub_timeout,
                        )
                        .await;
                }
                if off_dirty {
                    let _ = self.set_offline(page_id, false).await;
                }
                if was_routed {
                    let f_fetch = self.transport.send_command(
                        Some(&sid),
                        "Fetch.disable",
                        json!({}),
                        scrub_timeout,
                    );
                    let f_cache = self.transport.send_command(
                        Some(&sid),
                        "Network.setCacheDisabled",
                        json!({ "cacheDisabled": false }),
                        scrub_timeout,
                    );
                    let _ = tokio::join!(f_fetch, f_cache);
                }

                let nav_ok = if was_url != "about:blank" {
                    let ok = self
                        .goto(page_id, "about:blank", "load", Duration::from_secs(3))
                        .await
                        .is_ok();
                    if ok {
                        let f_reset = self.transport.send_command(
                            Some(&sid),
                            "Page.resetNavigationHistory",
                            json!({}),
                            scrub_timeout,
                        );
                        if do_gc {
                            let f_gc = self.transport.send_command(
                                Some(&sid),
                                "HeapProfiler.collectGarbage",
                                json!({}),
                                scrub_timeout,
                            );
                            let _ = tokio::join!(f_reset, f_gc);
                        } else {
                            let _ = f_reset.await;
                        }
                    }
                    ok
                } else {
                    true
                };

                if nav_ok {
                    {
                        let mut g = page_arc.lock();
                        g.closed = false;
                        g.route_enabled = false;
                        g.current_url = "about:blank".to_string();
                        g.inflight_requests.clear();
                        g.network_tracks.clear();
                        g.fulfilled_bodies.clear();
                        g.events.clear();
                    }
                    // Re-verify generation was not retired while scrubbing!
                    if !sgen.retired.load(Ordering::Acquire) {
                        sgen.idle_pages.lock().push_back(page_id);
                        sgen.active_leases.fetch_sub(1, Ordering::AcqRel);
                        return Ok(());
                    }
                    let mut active_guard = self.active_shared_gen.lock().await;
                    if active_guard
                        .as_ref()
                        .is_some_and(|cur| cur.browser_context_id == sgen.browser_context_id)
                    {
                        *active_guard = None;
                    }
                }
            }
        }

        // Either tab is dirty/heavy OR shared generation is retired: close tab or dispose retired context!
        let prev_active = sgen.active_leases.fetch_sub(1, Ordering::AcqRel);
        if sgen.retired.load(Ordering::Acquire) && prev_active <= 1 {
            if !sgen.disposed.swap(true, Ordering::AcqRel) {
                self.shared_generations.lock().remove(browser_context_id);
                sgen.idle_pages.lock().clear();
                return self.dispose_context_now(browser_context_id).await;
            }
            return Ok(());
        }

        self.close_single_page(page_id, browser_context_id).await;
        Ok(())
    }

    async fn close_single_page(&self, page_id: u64, browser_context_id: &str) {
        let target_id = if let Some(removed_page) = self.pages.lock().remove(&page_id) {
            let mut g = removed_page.lock();
            g.closed = true;
            g.paused_requests.clear();
            let tid = g.main_frame_id.clone();
            let sessions: Vec<String> = g.sessions.iter().cloned().collect();
            drop(g);
            let mut s2p = self.session_to_page.lock();
            for s in sessions {
                s2p.remove(&s);
            }
            Some(tid)
        } else {
            None
        };
        if let Some(ref tid) = target_id {
            self.target_to_page.lock().remove(tid);
        }
        if let Some(list) = self.context_to_pages.lock().get_mut(browser_context_id) {
            list.retain(|&p| p != page_id);
        }
        if let Some(n) = self.page_notifies.lock().remove(&page_id) {
            n.notify_waiters();
        }
        if let Some(n) = self.wake_notifies.lock().remove(&page_id) {
            n.notify_waiters();
        }
        if let Some(tid) = target_id {
            let _ = self
                .transport
                .send_command(
                    None,
                    "Target.closeTarget",
                    json!({ "targetId": tid }),
                    Some(Duration::from_secs(2)),
                )
                .await;
        }
    }

    async fn dispose_context_now(&self, browser_context_id: &str) -> Result<(), CdpError> {
        let page_ids = self
            .context_to_pages
            .lock()
            .remove(browser_context_id)
            .unwrap_or_default();
        for pid in page_ids {
            if let Some(page) = self.pages.lock().remove(&pid) {
                let mut g = page.lock();
                g.closed = true;
                g.paused_requests.clear();
                self.target_to_page.lock().remove(&g.main_frame_id);
                let sessions: Vec<String> = g.sessions.iter().cloned().collect();
                drop(g);
                let mut s2p = self.session_to_page.lock();
                for s in sessions {
                    s2p.remove(&s);
                }
            }
            if let Some(n) = self.page_notifies.lock().remove(&pid) {
                n.notify_waiters();
            }
            if let Some(n) = self.wake_notifies.lock().remove(&pid) {
                n.notify_waiters();
            }
        }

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
        res.map(|_| ())
    }

    /// Releases or recycles an isolated `BrowserContext` with full storage/cookie scrub and 3s ACK breaker (`docs/03` §2.1).
    pub async fn release_context(&self, browser_context_id: &str) -> Result<(), CdpError> {
        let page_ids = self
            .context_to_pages
            .lock()
            .remove(browser_context_id)
            .unwrap_or_default();

        let max_pool = self.renderer_limit.max(self.warm_target);

        if self.is_healthy() && page_ids.len() == 1 && self.warm_pool.lock().len() < max_pool {
            let pid = page_ids[0];
            let fast_candidate = self.pages.lock().get(&pid).cloned().and_then(|page| {
                let mut g = page.lock();
                if !g.crashed
                    && g.bytes_loaded < 1_500_000
                    && g.recycle_count < 32
                    && g.init_scripts.is_empty()
                    && !g.has_touch
                    && g.http_credentials.is_none()
                    && g.auth_attempted.is_empty()
                    && g.sessions.len() == 1
                {
                    g.recycle_count += 1;
                    g.paused_requests.clear();
                    let origins: Vec<String> = g.visited_origins.drain().collect();
                    let hdr_dirty = std::mem::replace(&mut g.extra_headers_dirty, false);
                    let media_dirty = std::mem::replace(&mut g.media_dirty, false);
                    let off_dirty = std::mem::replace(&mut g.offline_dirty, false);
                    Some((
                        page.clone(),
                        g.main_session_id.clone(),
                        g.route_enabled,
                        hdr_dirty,
                        media_dirty,
                        off_dirty,
                        g.current_url.clone(),
                        origins,
                    ))
                } else {
                    None
                }
            });

            if let Some((
                page_arc,
                sid,
                was_routed,
                hdr_dirty,
                media_dirty,
                off_dirty,
                was_url,
                origins,
            )) = fast_candidate
            {
                let scrub_timeout = Some(Duration::from_secs(2));
                let _ = self
                    .transport
                    .send_command(
                        None,
                        "Storage.clearCookies",
                        json!({ "browserContextId": browser_context_id }),
                        scrub_timeout,
                    )
                    .await;

                if hdr_dirty {
                    let _ = self
                        .transport
                        .send_command(
                            Some(&sid),
                            "Network.setExtraHTTPHeaders",
                            json!({ "headers": {} }),
                            scrub_timeout,
                        )
                        .await;
                }
                if media_dirty {
                    let _ = self
                        .transport
                        .send_command(
                            Some(&sid),
                            "Emulation.setEmulatedMedia",
                            json!({ "features": [] }),
                            scrub_timeout,
                        )
                        .await;
                }
                if off_dirty {
                    let _ = self.set_offline(pid, false).await;
                }

                if was_routed {
                    let f_fetch = self.transport.send_command(
                        Some(&sid),
                        "Fetch.disable",
                        json!({}),
                        scrub_timeout,
                    );
                    let f_cache = self.transport.send_command(
                        Some(&sid),
                        "Network.setCacheDisabled",
                        json!({ "cacheDisabled": false }),
                        scrub_timeout,
                    );
                    let _ = tokio::join!(f_fetch, f_cache);
                }

                for origin in &origins {
                    let _ = self
                        .transport
                        .send_command(
                            Some(&sid),
                            "Storage.clearDataForOrigin",
                            json!({ "origin": origin, "storageTypes": "all" }),
                            scrub_timeout,
                        )
                        .await;
                }

                if was_url != "about:blank"
                    && self
                        .goto(pid, "about:blank", "load", Duration::from_secs(3))
                        .await
                        .is_err()
                {
                    // Fall through to full disposal if navigation failed
                } else {
                    let _ = self
                        .transport
                        .send_command(
                            Some(&sid),
                            "Page.resetNavigationHistory",
                            json!({}),
                            scrub_timeout,
                        )
                        .await;
                    {
                        let mut g = page_arc.lock();
                        g.closed = false;
                        g.route_enabled = false;
                        g.current_url = "about:blank".to_string();
                        g.inflight_requests.clear();
                        g.network_tracks.clear();
                        g.fulfilled_bodies.clear();
                        g.events.clear();
                    }
                    self.context_to_pages
                        .lock()
                        .entry(browser_context_id.to_string())
                        .or_default()
                        .push(pid);
                    self.warm_pool.lock().push_back(WarmEntry {
                        browser_context_id: browser_context_id.to_string(),
                        page_id: pid,
                    });
                    return Ok(());
                }
            }
        }

        for pid in page_ids {
            if let Some(page) = self.pages.lock().remove(&pid) {
                let mut g = page.lock();
                g.closed = true;
                g.paused_requests.clear();
                self.target_to_page.lock().remove(&g.main_frame_id);
                let sessions: Vec<String> = g.sessions.iter().cloned().collect();
                drop(g);
                let mut s2p = self.session_to_page.lock();
                for s in sessions {
                    s2p.remove(&s);
                }
            }
            if let Some(n) = self.page_notifies.lock().remove(&pid) {
                n.notify_waiters();
            }
            if let Some(n) = self.wake_notifies.lock().remove(&pid) {
                n.notify_waiters();
            }
        }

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
        res.map(|_| ())
    }

    pub fn browser_context_id(&self, page_id: u64) -> Result<String, CdpError> {
        let page = self
            .pages
            .lock()
            .get(&page_id)
            .cloned()
            .ok_or_else(|| CdpError::InvalidInput(format!("unknown page_id {page_id}")))?;
        Ok(page.lock().browser_context_id.clone())
    }

    pub fn transport(&self) -> &Arc<CdpPipeTransport> {
        &self.transport
    }

    pub fn main_session_id(&self, page_id: u64) -> Result<String, CdpError> {
        let page = self
            .pages
            .lock()
            .get(&page_id)
            .cloned()
            .ok_or_else(|| CdpError::InvalidInput(format!("unknown page_id {page_id}")))?;
        let g = page.lock();
        if g.closed || g.crashed {
            return Err(CdpError::ConnectionClosed);
        }
        Ok(g.main_session_id.clone())
    }

    pub fn page_notify(&self, page_id: u64) -> Option<Arc<Notify>> {
        self.page_notifies.lock().get(&page_id).cloned()
    }

    pub fn wake_notify(&self, page_id: u64) -> Option<Arc<Notify>> {
        self.wake_notifies.lock().get(&page_id).cloned()
    }

    pub fn current_url(&self, page_id: u64) -> Result<String, CdpError> {
        let page = self
            .pages
            .lock()
            .get(&page_id)
            .cloned()
            .ok_or_else(|| CdpError::InvalidInput(format!("unknown page_id {page_id}")))?;
        Ok(page.lock().current_url.clone())
    }

    pub fn current_event_seq(&self, page_id: u64) -> u64 {
        self.pages
            .lock()
            .get(&page_id)
            .map(|p| p.lock().next_event_seq.saturating_sub(1))
            .unwrap_or(0)
    }

    pub fn events_since(&self, page_id: u64, since_seq: u64) -> Vec<PageEventRecord> {
        let Some(page) = self.pages.lock().get(&page_id).cloned() else {
            return Vec::new();
        };
        let g = page.lock();
        g.events
            .iter()
            .filter(|ev| ev.seq > since_seq)
            .cloned()
            .collect()
    }

    pub async fn set_viewport(
        &self,
        page_id: u64,
        width: u32,
        height: u32,
    ) -> Result<(), CdpError> {
        let sid = self.main_session_id(page_id)?;
        if let Some(p) = self.pages.lock().get(&page_id) {
            p.lock().viewport_size = (width, height);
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
        if offline && let Some(p) = self.pages.lock().get(&page_id) {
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
            && let Some(p) = self.pages.lock().get(&page_id)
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
        if let Some(p) = self.pages.lock().get(&page_id) {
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
        let sessions =
            {
                let page =
                    self.pages.lock().get(&page_id).cloned().ok_or_else(|| {
                        CdpError::InvalidInput(format!("unknown page_id {page_id}"))
                    })?;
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
        let (sessions, changed) =
            {
                let page =
                    self.pages.lock().get(&page_id).cloned().ok_or_else(|| {
                        CdpError::InvalidInput(format!("unknown page_id {page_id}"))
                    })?;
                let mut g = page.lock();
                if g.route_enabled == enabled {
                    (Vec::new(), false)
                } else {
                    g.route_enabled = enabled;
                    if !enabled {
                        g.paused_requests.clear();
                    }
                    (g.sessions.iter().cloned().collect::<Vec<_>>(), true)
                }
            };
        if !changed {
            return Ok(());
        }
        let timeout = Some(Duration::from_secs(5));
        for sid in sessions {
            let _ = self
                .transport
                .send_command(
                    Some(&sid),
                    "Network.setCacheDisabled",
                    json!({ "cacheDisabled": enabled }),
                    timeout,
                )
                .await;
            if enabled {
                let _ = self
                    .transport
                    .send_command(
                        Some(&sid),
                        "Fetch.enable",
                        json!({ "handleAuthRequests": true }),
                        timeout,
                    )
                    .await;
            } else {
                let _ = self
                    .transport
                    .send_command(Some(&sid), "Fetch.disable", json!({}), timeout)
                    .await;
            }
        }
        Ok(())
    }

    pub async fn resolve_route(
        &self,
        page_id: u64,
        pause_id: u64,
        decision: RouteDecision,
    ) -> Result<(), CdpError> {
        let page = self
            .pages
            .lock()
            .get(&page_id)
            .cloned()
            .ok_or_else(|| CdpError::InvalidInput(format!("unknown page_id {page_id}")))?;
        let guard = { page.lock().paused_requests.remove(&pause_id) };
        let Some(guard) = guard else {
            return Ok(());
        };
        if guard.settled.swap(true, Ordering::AcqRel) {
            return Ok(());
        }

        let timeout = Some(Duration::from_secs(5));
        match decision {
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

                if let Some(ref net_id) = guard.network_id {
                    let mut g = page.lock();
                    g.fulfilled_bodies.insert(
                        net_id.clone(),
                        FulfilledBody {
                            status,
                            headers: lower_headers.clone(),
                            body: decoded_body,
                        },
                    );
                }

                let res = self
                    .transport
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
                    .await;

                if let Some(ref net_id) = guard.network_id {
                    let mut g = page.lock();
                    let should_emit_resp = g
                        .network_tracks
                        .get(net_id)
                        .map(|t| !t.response_emitted)
                        .unwrap_or(true);
                    if should_emit_resp {
                        if let Some(t) = g.network_tracks.get_mut(net_id) {
                            t.status = Some(status);
                            t.headers = lower_headers.clone();
                            t.response_emitted = true;
                        }
                        g.push_event(
                            "response",
                            json!({
                                "networkId": net_id,
                                "url": guard.url,
                                "status": status,
                                "headers": lower_headers,
                            }),
                        );
                    }
                    let should_emit_fin = g
                        .network_tracks
                        .get(net_id)
                        .map(|t| !t.finished_emitted)
                        .unwrap_or(true);
                    if should_emit_fin {
                        if let Some(t) = g.network_tracks.get_mut(net_id) {
                            t.finished_emitted = true;
                        }
                        g.inflight_requests.remove(net_id);
                        g.last_network_activity = Instant::now();
                        g.push_event("requestfinished", json!({ "networkId": net_id }));
                    }
                }
                if let Some(n) = self.page_notifies.lock().get(&page_id) {
                    n.notify_waiters();
                }
                res.map(|_| ())
            }
            RouteDecision::Continue {
                url,
                method,
                headers,
                post_data_b64,
            } => {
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
                self.transport
                    .send_command(
                        Some(&guard.session_id),
                        "Fetch.continueRequest",
                        Value::Object(params),
                        timeout,
                    )
                    .await
                    .map(|_| ())
            }
            RouteDecision::Abort { error_reason } => {
                let reason = error_reason.unwrap_or_else(|| "Failed".to_string());
                self.transport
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
                    .map(|_| ())
            }
        }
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

        let res = match self
            .transport
            .send_command(
                Some(&sid),
                "Network.getResponseBody",
                json!({ "requestId": network_id }),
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
        let deadline = Instant::now() + timeout;
        let (sid, ctx_id, notify, baseline_dcl, baseline_load) =
            {
                let page =
                    self.pages.lock().get(&page_id).cloned().ok_or_else(|| {
                        CdpError::InvalidInput(format!("unknown page_id {page_id}"))
                    })?;
                let g = page.lock();
                let n = self
                    .page_notifies
                    .lock()
                    .get(&page_id)
                    .cloned()
                    .ok_or(CdpError::ConnectionClosed)?;
                (
                    g.main_session_id.clone(),
                    g.browser_context_id.clone(),
                    n,
                    g.dom_content_loaded_seq,
                    g.load_seq,
                )
            };
        if url != "about:blank"
            && let Some(sgen) = self.shared_generations.lock().get(&ctx_id).cloned()
        {
            let navs = sgen.nav_count.fetch_add(1, Ordering::Relaxed) + 1;
            if navs >= 2 && sgen.bytes_loaded.load(Ordering::Relaxed) >= SHARED_GEN_HEAVY_THRESHOLD
            {
                sgen.retired.store(true, Ordering::Release);
            }
        }

        let nav_res = self
            .transport
            .send_command(
                Some(&sid),
                "Page.navigate",
                json!({ "url": url }),
                Some(deadline.saturating_duration_since(Instant::now())),
            )
            .await?;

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
            .map(ToOwned::to_owned);
        let is_same_doc = loader_id.is_none();

        if !is_same_doc {
            match wait_until {
                "commit" => {}
                "domcontentloaded" => {
                    self.wait_page_predicate(
                        page_id,
                        &notify,
                        deadline,
                        "goto(domcontentloaded)",
                        |g| g.dom_content_loaded_seq > baseline_dcl || g.load_seq > baseline_load,
                    )
                    .await?;
                }
                "networkidle" => {
                    self.wait_page_predicate(page_id, &notify, deadline, "goto(load)", |g| {
                        g.load_seq > baseline_load
                    })
                    .await?;
                    self.wait_for_network_idle(page_id, deadline).await?;
                }
                _ => {
                    self.wait_page_predicate(page_id, &notify, deadline, "goto(load)", |g| {
                        g.load_seq > baseline_load
                    })
                    .await?;
                }
            }
        }

        let page = self
            .pages
            .lock()
            .get(&page_id)
            .cloned()
            .ok_or(CdpError::ConnectionClosed)?;
        let g = page.lock();
        // Find the latest main-document network track matching loader_id or most recent main doc
        let mut doc_resp: Option<(String, u16, HashMap<String, String>, String)> = None;
        if let Some(ref lid) = loader_id
            && let Some(t) = g.network_tracks.get(lid)
        {
            doc_resp = Some((
                lid.clone(),
                t.status.unwrap_or(200),
                t.headers.clone(),
                t.url.clone(),
            ));
        }
        if doc_resp.is_none() {
            for (nid, t) in &g.network_tracks {
                if t.is_main_document
                    && let Some(st) = t.status
                {
                    doc_resp = Some((nid.clone(), st, t.headers.clone(), t.url.clone()));
                }
            }
        }

        match doc_resp {
            Some((nid, status, headers, final_url)) => {
                let resolved_url = if g.current_url.is_empty() {
                    final_url
                } else {
                    g.current_url.clone()
                };
                Ok(json!({
                    "url": resolved_url,
                    "status": status,
                    "headers": headers,
                    "networkId": nid,
                }))
            }
            None => Ok(json!({
                "url": g.current_url,
                "status": 200,
                "headers": {},
                "networkId": null,
            })),
        }
    }

    pub async fn navigate_history(
        &self,
        page_id: u64,
        delta: isize,
        timeout: Duration,
    ) -> Result<Value, CdpError> {
        let deadline = Instant::now() + timeout;
        let (sid, notify, base_load, base_within) =
            {
                let page =
                    self.pages.lock().get(&page_id).cloned().ok_or_else(|| {
                        CdpError::InvalidInput(format!("unknown page_id {page_id}"))
                    })?;
                let g = page.lock();
                let n = self
                    .page_notifies
                    .lock()
                    .get(&page_id)
                    .cloned()
                    .ok_or(CdpError::ConnectionClosed)?;
                (
                    g.main_session_id.clone(),
                    n,
                    g.load_seq,
                    g.within_doc_nav_seq,
                )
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

        Ok(json!({ "url": self.current_url(page_id)? }))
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
        let (sid, main_fid, maybe_ctx) =
            {
                let page =
                    self.pages.lock().get(&page_id).cloned().ok_or_else(|| {
                        CdpError::InvalidInput(format!("unknown page_id {page_id}"))
                    })?;
                let g = page.lock();
                if g.closed || g.crashed {
                    return Err(CdpError::ConnectionClosed);
                }
                let key = (g.main_session_id.clone(), g.main_frame_id.clone());
                let ctx = if isolated {
                    g.isolated_contexts.get(&key).copied()
                } else {
                    g.main_contexts.get(&key).copied()
                };
                (g.main_session_id.clone(), g.main_frame_id.clone(), ctx)
            };

        let ctx_id = if isolated {
            match maybe_ctx {
                Some(id) => Some(id),
                None => {
                    let world = self
                        .transport
                        .send_command(
                            Some(&sid),
                            "Page.createIsolatedWorld",
                            json!({
                                "frameId": main_fid,
                                "worldName": ISOLATED_WORLD_NAME,
                                "grantUniveralAccess": true,
                            }),
                            Some(timeout),
                        )
                        .await?;
                    let id = world
                        .get("executionContextId")
                        .and_then(Value::as_i64)
                        .ok_or_else(|| {
                            CdpError::InvalidInput("missing isolated contextId".into())
                        })?;
                    self.register_exec_context(&sid, id, page_id, &main_fid, true);
                    if !self.microkernel_source.is_empty() {
                        let _ = self
                            .transport
                            .send_command(
                                Some(&sid),
                                "Runtime.evaluate",
                                json!({
                                    "contextId": id,
                                    "expression": self.microkernel_source,
                                    "returnByValue": true,
                                }),
                                Some(timeout),
                            )
                            .await;
                    }
                    Some(id)
                }
            }
        } else {
            maybe_ctx
        };

        let mut params = Map::new();
        params.insert("expression".into(), Value::String(expression.to_string()));
        params.insert("awaitPromise".into(), Value::Bool(true));
        params.insert("returnByValue".into(), Value::Bool(return_by_value));
        if let Some(cid) = ctx_id {
            params.insert("contextId".into(), Value::Number(cid.into()));
        }

        self.transport
            .send_command(
                Some(&sid),
                "Runtime.evaluate",
                Value::Object(params),
                Some(timeout),
            )
            .await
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
        let sid = self.main_session_id(page_id)?;
        let args = if arg.is_null() {
            vec![]
        } else {
            vec![json!({ "value": arg })]
        };
        self.transport
            .send_command(
                Some(&sid),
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
            .await
    }

    pub async fn release_handle(&self, page_id: u64, object_id: &str) -> Result<(), CdpError> {
        let sid = self.main_session_id(page_id)?;
        self.transport
            .send_command(
                Some(&sid),
                "Runtime.releaseObject",
                json!({ "objectId": object_id }),
                Some(Duration::from_secs(2)),
            )
            .await
            .map(|_| ())
    }

    /// Dispatches physical CDP input strictly aligned with `docs/03` §4.1.
    pub async fn dispatch_input(&self, page_id: u64, action: InputAction) -> Result<(), CdpError> {
        let (sid, has_touch) =
            {
                let page =
                    self.pages.lock().get(&page_id).cloned().ok_or_else(|| {
                        CdpError::InvalidInput(format!("unknown page_id {page_id}"))
                    })?;
                let g = page.lock();
                (g.main_session_id.clone(), g.has_touch)
            };
        let timeout = Some(Duration::from_secs(5));

        match action {
            InputAction::Click { x, y, button } => {
                let btn_bit = mouse_button_bit(&button);
                // Pipeline ordered mouseMoved -> mousePressed -> mouseReleased over the single FIFO FD3 pipe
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
            InputAction::DblClick { x, y, button } => {
                let btn_bit = mouse_button_bit(&button);
                self.transport
                    .send_command(
                        Some(&sid),
                        "Input.dispatchMouseEvent",
                        json!({ "type": "mouseMoved", "x": x, "y": y, "button": "none", "buttons": 0 }),
                        timeout,
                    )
                    .await?;
                for count in [1, 2] {
                    self.transport
                        .send_command(
                            Some(&sid),
                            "Input.dispatchMouseEvent",
                            json!({ "type": "mousePressed", "x": x, "y": y, "button": button, "buttons": btn_bit, "clickCount": count }),
                            timeout,
                        )
                        .await?;
                    self.transport
                        .send_command(
                            Some(&sid),
                            "Input.dispatchMouseEvent",
                            json!({ "type": "mouseReleased", "x": x, "y": y, "button": button, "buttons": 0, "clickCount": count }),
                            timeout,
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
                self.transport
                    .send_command(
                        Some(&sid),
                        "Input.dispatchTouchEvent",
                        json!({
                            "type": "touchStart",
                            "touchPoints": [{ "x": x, "y": y, "id": 0 }],
                        }),
                        timeout,
                    )
                    .await?;
                self.transport
                    .send_command(
                        Some(&sid),
                        "Input.dispatchTouchEvent",
                        json!({
                            "type": "touchEnd",
                            "touchPoints": [],
                        }),
                        timeout,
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
                    self.send_key_descriptor(&sid, lookup_us_key("Delete").unwrap())
                        .await?;
                } else {
                    self.transport
                        .send_command(
                            Some(&sid),
                            "Input.insertText",
                            json!({ "text": text }),
                            timeout,
                        )
                        .await?;
                }
            }
            InputAction::Press { key } => {
                if let Some(desc) = lookup_us_key(&key) {
                    self.send_key_descriptor(&sid, desc).await?;
                } else if key.chars().count() == 1 {
                    let ch = key.chars().next().unwrap();
                    if let Some(desc) = lookup_us_char(ch) {
                        self.send_key_descriptor(&sid, desc).await?;
                    } else {
                        self.transport
                            .send_command(
                                Some(&sid),
                                "Input.insertText",
                                json!({ "text": key }),
                                timeout,
                            )
                            .await?;
                    }
                } else {
                    return Err(CdpError::InvalidInput(format!("unknown key: {key}")));
                }
            }
            InputAction::TypeText { text } => {
                for ch in text.chars() {
                    if let Some(desc) = lookup_us_char(ch) {
                        self.send_key_descriptor(&sid, desc).await?;
                    } else {
                        // Non-US-layout characters (CJK, Emoji, accented) use `Input.insertText` (`docs/03` §4.1).
                        let mut buf = [0u8; 4];
                        let s = ch.encode_utf8(&mut buf);
                        self.transport
                            .send_command(
                                Some(&sid),
                                "Input.insertText",
                                json!({ "text": s }),
                                timeout,
                            )
                            .await?;
                    }
                }
            }
        }
        Ok(())
    }

    async fn send_key_descriptor(&self, sid: &str, desc: KeyDescriptor) -> Result<(), CdpError> {
        let timeout = Some(Duration::from_secs(5));
        let down_type = if desc.text.is_empty() {
            "rawKeyDown"
        } else {
            "keyDown"
        };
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
                timeout,
            )
            .await?;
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
                timeout,
            )
            .await?;
        Ok(())
    }

    async fn event_loop(self: Arc<Self>, mut rx: mpsc::UnboundedReceiver<CdpEvent>) {
        while let Some(ev) = rx.recv().await {
            self.handle_cdp_event(ev).await;
        }
    }

    async fn handle_cdp_event(self: &Arc<Self>, ev: CdpEvent) {
        match ev.method.as_str() {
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

                let owner_page =
                    self.target_to_page
                        .lock()
                        .get(&target_id)
                        .copied()
                        .or_else(|| {
                            ev.session_id.as_ref().and_then(|parent_sid| {
                                self.session_to_page.lock().get(parent_sid).copied()
                            })
                        });

                if let Some(pid) = owner_page {
                    self.session_to_page
                        .lock()
                        .insert(child_sid.to_string(), pid);
                    if let Some(page) = self.pages.lock().get(&pid).cloned() {
                        let mut g = page.lock();
                        g.sessions.insert(child_sid.to_string());
                        if target_type == "page" && g.main_session_id.is_empty() {
                            g.main_session_id = child_sid.to_string();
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
                        mux_clone
                            .initialize_target_session(
                                &sid_owned,
                                &target_type,
                                tid_opt.as_deref(),
                                owner_page,
                            )
                            .await;
                    });
                }
            }
            "Target.detachedFromTarget" => {
                if let Some(child_sid) = ev.params.get("sessionId").and_then(Value::as_str)
                    && let Some(pid) = self.session_to_page.lock().remove(child_sid)
                    && let Some(page) = self.pages.lock().get(&pid).cloned()
                {
                    let mut g = page.lock();
                    g.sessions.remove(child_sid);
                    if g.main_session_id == child_sid {
                        g.closed = true;
                        if let Some(n) = self.page_notifies.lock().get(&pid) {
                            n.notify_waiters();
                        }
                        if let Some(n) = self.wake_notifies.lock().get(&pid) {
                            n.notify_waiters();
                        }
                    }
                }
            }
            "Inspector.targetCrashed" => {
                // Real crash (`docs/03` §2.2): affects ONLY the crashed page/context, never sibling contexts!
                if let Some(ref sid) = ev.session_id
                    && let Some(pid) = self.session_to_page.lock().get(sid).copied()
                    && let Some(page) = self.pages.lock().get(&pid).cloned()
                {
                    page.lock().crashed = true;
                    if let Some(n) = self.page_notifies.lock().get(&pid) {
                        n.notify_waiters();
                    }
                    if let Some(n) = self.wake_notifies.lock().get(&pid) {
                        n.notify_waiters();
                    }
                }
            }
            "Runtime.executionContextCreated" => {
                let Some(ref sid) = ev.session_id else {
                    return;
                };
                let Some(pid) = self.session_to_page.lock().get(sid).copied() else {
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
                if name == ISOLATED_WORLD_NAME {
                    self.register_exec_context(sid, ctx_id, pid, &frame_id, true);
                } else if is_default {
                    self.register_exec_context(sid, ctx_id, pid, &frame_id, false);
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
                if let Some(origin) = self.exec_contexts.lock().remove(&key)
                    && let Some(page) = self.pages.lock().get(&origin.page_id).cloned()
                {
                    let mut g = page.lock();
                    if origin.is_isolated {
                        g.isolated_contexts
                            .remove(&(sid.clone(), origin.frame_id.clone()));
                    } else {
                        g.main_contexts
                            .remove(&(sid.clone(), origin.frame_id.clone()));
                    }
                }
            }
            "Runtime.executionContextsCleared" => {
                let Some(ref sid) = ev.session_id else {
                    return;
                };
                self.exec_contexts
                    .lock()
                    .retain(|k, _| k.session_id != *sid);
                if let Some(pid) = self.session_to_page.lock().get(sid).copied()
                    && let Some(page) = self.pages.lock().get(&pid).cloned()
                {
                    let mut g = page.lock();
                    g.isolated_contexts.retain(|(s, _), _| s != sid);
                    g.main_contexts.retain(|(s, _), _| s != sid);
                }
            }
            "Runtime.bindingCalled" => {
                // Dual trusted-origin verification (`docs/03` §3.2):
                // verify (conn_id, browser_epoch, session_id, executionContextId) hits a registered isolated world!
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
                let verified_page = self
                    .exec_contexts
                    .lock()
                    .get(&key)
                    .filter(|o| o.is_isolated)
                    .map(|o| o.page_id);
                if let Some(pid) = verified_page
                    && let Some(w) = self.wake_notifies.lock().get(&pid)
                {
                    w.notify_waiters();
                }
            }
            "Page.frameNavigated" => {
                let Some(ref sid) = ev.session_id else {
                    return;
                };
                let Some(pid) = self.session_to_page.lock().get(sid).copied() else {
                    return;
                };
                let frame = ev.params.get("frame").cloned().unwrap_or(Value::Null);
                let is_main = frame.get("parentId").is_none();
                let url = frame
                    .get("url")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let fid = frame
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                if let Some(page) = self.pages.lock().get(&pid).cloned() {
                    let mut g = page.lock();
                    if is_main {
                        if !fid.is_empty() {
                            g.main_frame_id = fid;
                        }
                        g.current_url = url.clone();
                    }
                    g.push_event(
                        "framenavigated",
                        json!({ "url": url, "isMainFrame": is_main }),
                    );
                }
                if let Some(n) = self.page_notifies.lock().get(&pid) {
                    n.notify_waiters();
                }
                if let Some(w) = self.wake_notifies.lock().get(&pid) {
                    w.notify_waiters();
                }
            }
            "Page.navigatedWithinDocument" => {
                let Some(ref sid) = ev.session_id else {
                    return;
                };
                let Some(pid) = self.session_to_page.lock().get(sid).copied() else {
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
                if let Some(page) = self.pages.lock().get(&pid).cloned() {
                    let mut g = page.lock();
                    let is_main = fid == g.main_frame_id || g.main_frame_id.is_empty();
                    if is_main {
                        g.current_url = url.clone();
                        g.within_doc_nav_seq += 1;
                    }
                    g.push_event(
                        "framenavigated",
                        json!({ "url": url, "isMainFrame": is_main, "withinDocument": true }),
                    );
                }
                if let Some(n) = self.page_notifies.lock().get(&pid) {
                    n.notify_waiters();
                }
                if let Some(w) = self.wake_notifies.lock().get(&pid) {
                    w.notify_waiters();
                }
            }
            "Page.lifecycleEvent" => {
                let Some(ref sid) = ev.session_id else {
                    return;
                };
                let Some(pid) = self.session_to_page.lock().get(sid).copied() else {
                    return;
                };
                let name = ev.params.get("name").and_then(Value::as_str).unwrap_or("");
                let fid = ev
                    .params
                    .get("frameId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if let Some(page) = self.pages.lock().get(&pid).cloned() {
                    let mut g = page.lock();
                    if fid == g.main_frame_id || g.main_frame_id.is_empty() {
                        match name {
                            "DOMContentLoaded" => g.dom_content_loaded_seq += 1,
                            "load" => g.load_seq += 1,
                            _ => {}
                        }
                    }
                }
                if matches!(name, "DOMContentLoaded" | "load" | "networkIdle")
                    && let Some(n) = self.page_notifies.lock().get(&pid)
                {
                    n.notify_waiters();
                }
            }
            "Page.loadEventFired" => {
                if let Some(ref sid) = ev.session_id
                    && let Some(pid) = self.session_to_page.lock().get(sid).copied()
                {
                    if let Some(page) = self.pages.lock().get(&pid).cloned() {
                        page.lock().load_seq += 1;
                    }
                    if let Some(n) = self.page_notifies.lock().get(&pid) {
                        n.notify_waiters();
                    }
                }
            }
            "Page.domContentEventFired" => {
                if let Some(ref sid) = ev.session_id
                    && let Some(pid) = self.session_to_page.lock().get(sid).copied()
                {
                    if let Some(page) = self.pages.lock().get(&pid).cloned() {
                        page.lock().dom_content_loaded_seq += 1;
                    }
                    if let Some(n) = self.page_notifies.lock().get(&pid) {
                        n.notify_waiters();
                    }
                }
            }
            "Network.requestWillBeSent" => {
                let Some(ref sid) = ev.session_id else {
                    return;
                };
                let Some(pid) = self.session_to_page.lock().get(sid).copied() else {
                    return;
                };
                let net_id = ev
                    .params
                    .get("requestId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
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

                if let Some(page) = self.pages.lock().get(&pid).cloned() {
                    let mut g = page.lock();
                    // Handle redirect chain: previous hop on same requestId finishes before new hop
                    if let Some(redirect_resp) = ev.params.get("redirectResponse") {
                        let redir_status = redirect_resp
                            .get("status")
                            .and_then(Value::as_u64)
                            .unwrap_or(302) as u16;
                        let redir_url = redirect_resp
                            .get("url")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let redir_headers = extract_lowercase_headers(redirect_resp.get("headers"));
                        g.push_event(
                            "response",
                            json!({
                                "networkId": net_id,
                                "url": redir_url,
                                "status": redir_status,
                                "headers": redir_headers,
                            }),
                        );
                        g.push_event("requestfinished", json!({ "networkId": net_id }));
                    }

                    let is_main_doc = resource_type == "document"
                        && (frame_id == g.main_frame_id || g.main_frame_id.is_empty());
                    if let Some(origin) = extract_http_origin(&url) {
                        g.visited_origins.insert(origin);
                    }
                    g.inflight_requests.insert(net_id.clone());
                    g.last_network_activity = Instant::now();
                    g.network_tracks.insert(
                        net_id.clone(),
                        NetworkTrack {
                            session_id: sid.clone(),
                            url: url.clone(),
                            is_main_document: is_main_doc,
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
                            "networkId": net_id,
                            "url": url,
                            "method": method,
                            "headers": headers,
                            "postData": post_data,
                            "resourceType": resource_type,
                        }),
                    );
                }
                if let Some(n) = self.page_notifies.lock().get(&pid) {
                    n.notify_waiters();
                }
            }
            "Network.responseReceived" => {
                let Some(ref sid) = ev.session_id else {
                    return;
                };
                let Some(pid) = self.session_to_page.lock().get(sid).copied() else {
                    return;
                };
                let net_id = ev
                    .params
                    .get("requestId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let resp = ev.params.get("response").cloned().unwrap_or(Value::Null);
                let url = resp
                    .get("url")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let status = resp.get("status").and_then(Value::as_u64).unwrap_or(200) as u16;
                let headers = extract_lowercase_headers(resp.get("headers"));

                if let Some(page) = self.pages.lock().get(&pid).cloned() {
                    let mut g = page.lock();
                    let already = g
                        .network_tracks
                        .get(&net_id)
                        .map(|t| t.response_emitted)
                        .unwrap_or(false);
                    if !already {
                        let track = g.network_tracks.entry(net_id.clone()).or_insert_with(|| {
                            NetworkTrack {
                                session_id: sid.clone(),
                                url: url.clone(),
                                is_main_document: false,
                                status: Some(status),
                                headers: headers.clone(),
                                response_emitted: true,
                                finished_emitted: false,
                                failed_error: None,
                            }
                        });
                        track.session_id = sid.clone();
                        track.status = Some(status);
                        track.headers = headers.clone();
                        track.response_emitted = true;
                        g.push_event(
                            "response",
                            json!({
                                "networkId": net_id,
                                "url": url,
                                "status": status,
                                "headers": headers,
                            }),
                        );
                    }
                }
                if let Some(n) = self.page_notifies.lock().get(&pid) {
                    n.notify_waiters();
                }
            }
            "Network.loadingFinished" => {
                let Some(ref sid) = ev.session_id else {
                    return;
                };
                let Some(pid) = self.session_to_page.lock().get(sid).copied() else {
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
                if let Some(page) = self.pages.lock().get(&pid).cloned() {
                    let ctx_id_for_bytes = {
                        let mut g = page.lock();
                        g.bytes_loaded = g.bytes_loaded.saturating_add(encoded_bytes);
                        g.inflight_requests.remove(&net_id);
                        g.last_network_activity = Instant::now();
                        let already = g
                            .network_tracks
                            .get(&net_id)
                            .map(|t| t.finished_emitted)
                            .unwrap_or(false);
                        if !already {
                            let track =
                                g.network_tracks.entry(net_id.clone()).or_insert_with(|| {
                                    NetworkTrack {
                                        session_id: sid.clone(),
                                        url: String::new(),
                                        is_main_document: false,
                                        status: None,
                                        headers: HashMap::new(),
                                        response_emitted: false,
                                        finished_emitted: true,
                                        failed_error: None,
                                    }
                                });
                            track.finished_emitted = true;
                            g.push_event("requestfinished", json!({ "networkId": net_id }));
                        }
                        g.browser_context_id.clone()
                    };
                    if encoded_bytes > 0
                        && let Some(sgen) = self
                            .shared_generations
                            .lock()
                            .get(&ctx_id_for_bytes)
                            .cloned()
                    {
                        let total = sgen
                            .bytes_loaded
                            .fetch_add(encoded_bytes, Ordering::Relaxed)
                            + encoded_bytes;
                        if total >= SHARED_GEN_ROTATE_BYTES {
                            sgen.retired.store(true, Ordering::Release);
                        }
                    }
                }
                if let Some(n) = self.page_notifies.lock().get(&pid) {
                    n.notify_waiters();
                }
            }
            "Network.loadingFailed" => {
                let Some(ref sid) = ev.session_id else {
                    return;
                };
                let Some(pid) = self.session_to_page.lock().get(sid).copied() else {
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
                if let Some(page) = self.pages.lock().get(&pid).cloned() {
                    let mut g = page.lock();
                    g.inflight_requests.remove(&net_id);
                    g.last_network_activity = Instant::now();
                    let track =
                        g.network_tracks
                            .entry(net_id.clone())
                            .or_insert_with(|| NetworkTrack {
                                session_id: sid.clone(),
                                url: String::new(),
                                is_main_document: false,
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
                            "networkId": net_id,
                            "errorText": final_err,
                        }),
                    );
                }
                if let Some(n) = self.page_notifies.lock().get(&pid) {
                    n.notify_waiters();
                }
            }
            "Fetch.requestPaused" => {
                let Some(ref sid) = ev.session_id else {
                    return;
                };
                let Some(pid) = self.session_to_page.lock().get(sid).copied() else {
                    // Unowned session: release immediately so request never hangs!
                    if let Some(fid) = ev.params.get("requestId").and_then(Value::as_str) {
                        let transport = Arc::clone(&self.transport);
                        let sid_c = sid.clone();
                        let fid_c = fid.to_string();
                        tokio::spawn(async move {
                            let _ = transport
                                .send_command(
                                    Some(&sid_c),
                                    "Fetch.continueRequest",
                                    json!({ "requestId": fid_c }),
                                    Some(Duration::from_secs(2)),
                                )
                                .await;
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

                let guard = Arc::new(PausedRequestGuard {
                    transport: Arc::clone(&self.transport),
                    rt_handle: self.rt_handle.clone(),
                    session_id: sid.clone(),
                    fetch_request_id: fetch_id.clone(),
                    network_id: network_id.clone(),
                    url: url.clone(),
                    settled: AtomicBool::new(false),
                });

                let auto_continue = if let Some(page) = self.pages.lock().get(&pid).cloned() {
                    let mut g = page.lock();
                    if !g.route_enabled || g.closed {
                        true
                    } else {
                        // Out-of-order correlation (`docs/03` §1.3): if `Fetch.requestPaused`
                        // arrived before `Network.requestWillBeSent`, ensure request event exists.
                        if let Some(ref nid) = network_id
                            && !g.network_tracks.contains_key(nid)
                        {
                            g.inflight_requests.insert(nid.clone());
                            g.network_tracks.insert(
                                nid.clone(),
                                NetworkTrack {
                                    session_id: sid.clone(),
                                    url: url.clone(),
                                    is_main_document: resource_type == "document",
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
                                    "networkId": nid,
                                    "url": url,
                                    "method": method,
                                    "headers": headers,
                                    "postData": post_data,
                                    "resourceType": resource_type,
                                }),
                            );
                        }
                        let pause_id = g.next_pause_id;
                        g.next_pause_id += 1;
                        g.paused_requests.insert(pause_id, Arc::clone(&guard));
                        g.push_event(
                            "route_paused",
                            json!({
                                "pauseId": pause_id,
                                "networkId": network_id,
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
                    true
                };

                if auto_continue {
                    guard.settled.store(true, Ordering::Release);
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
                } else if let Some(n) = self.page_notifies.lock().get(&pid) {
                    n.notify_waiters();
                }
            }
            "Fetch.authRequired" => {
                // Closed-loop `authRequired` handling (`docs/03` §1.3): never hang auth challenge!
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
                    .session_to_page
                    .lock()
                    .get(sid)
                    .copied()
                    .and_then(|pid| self.pages.lock().get(&pid).cloned())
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
                let Some(pid) = self.session_to_page.lock().get(sid).copied() else {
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
                if let Some(page) = self.pages.lock().get(&pid).cloned() {
                    page.lock()
                        .push_event("pageerror", json!({ "message": msg }));
                }
                if let Some(n) = self.page_notifies.lock().get(&pid) {
                    n.notify_waiters();
                }
            }
            "Runtime.consoleAPICalled" => {
                let Some(ref sid) = ev.session_id else {
                    return;
                };
                let Some(pid) = self.session_to_page.lock().get(sid).copied() else {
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
                if let Some(page) = self.pages.lock().get(&pid).cloned() {
                    page.lock()
                        .push_event("console", json!({ "type": kind, "text": text }));
                }
                if let Some(n) = self.page_notifies.lock().get(&pid) {
                    n.notify_waiters();
                }
            }
            _ => {}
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
        let Ok(bin) = resolve_headless_shell_binary() else {
            return;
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
            mux.dispatch_input(page_a, InputAction::Tap { x: 10.0, y: 10.0 })
                .await
                .is_err()
        );
        mux.dispatch_input(page_b, InputAction::Tap { x: 10.0, y: 10.0 })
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
        )
        .await
        .unwrap();
        mux.dispatch_input(
            page_a,
            InputAction::TypeText {
                text: "a中".into()
            },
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
}
