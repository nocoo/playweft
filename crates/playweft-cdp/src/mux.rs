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
    url: String,
    is_main_document: bool,
    status: Option<u16>,
    headers: HashMap<String, String>,
    response_emitted: bool,
    finished_emitted: bool,
}

struct PageState {
    browser_context_id: String,
    main_session_id: String,
    main_frame_id: String,
    sessions: HashSet<String>,
    isolated_contexts: HashMap<(String, String), i64>, // (session_id, frame_id) -> contextId
    main_contexts: HashMap<(String, String), i64>,
    current_url: String,
    has_touch: bool,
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
    warm_target: usize,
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
            warm_target,
        });

        let mux_events = Arc::clone(&mux);
        tokio::spawn(async move {
            mux_events.event_loop(ev_rx).await;
        });

        mux.transport
            .send_command(
                None,
                "Target.setAutoAttach",
                json!({
                    "autoAttach": true,
                    "waitForDebuggerOnStart": true,
                    "flatten": true,
                }),
                Some(Duration::from_secs(5)),
            )
            .await?;

        // Pre-warm initial contexts in parallel for instant sub-4ms lease acquisition.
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
            has_touch: false,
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
                let _ = self
                    .transport
                    .send_command(Some(session_id), "Page.enable", json!({}), timeout)
                    .await;
                let _ = self
                    .transport
                    .send_command(
                        Some(session_id),
                        "Page.setLifecycleEventsEnabled",
                        json!({ "enabled": true }),
                        timeout,
                    )
                    .await;
                let _ = self
                    .transport
                    .send_command(Some(session_id), "Runtime.enable", json!({}), timeout)
                    .await;
                let _ = self
                    .transport
                    .send_command(Some(session_id), "Network.enable", json!({}), timeout)
                    .await;
                let _ = self
                    .transport
                    .send_command(
                        Some(session_id),
                        "Runtime.addBinding",
                        json!({
                            "name": WAKE_BINDING_NAME,
                            "executionContextName": ISOLATED_WORLD_NAME,
                        }),
                        timeout,
                    )
                    .await;
                if !self.microkernel_source.is_empty() {
                    let _ = self
                        .transport
                        .send_command(
                            Some(session_id),
                            "Page.addScriptToEvaluateOnNewDocument",
                            json!({
                                "source": self.microkernel_source,
                                "worldName": ISOLATED_WORLD_NAME,
                                "runImmediately": true,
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

                let _ = self
                    .transport
                    .send_command(
                        Some(session_id),
                        "Target.setAutoAttach",
                        json!({
                            "autoAttach": true,
                            "waitForDebuggerOnStart": true,
                            "flatten": true,
                        }),
                        timeout,
                    )
                    .await;

                // Ensure already-existing blank document activates the isolated world immediately (`docs/03` §3.1).
                if let Some(fid) = frame_or_target_id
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
                    .send_command(Some(session_id), "Network.enable", json!({}), timeout)
                    .await;
                let _ = self
                    .transport
                    .send_command(
                        Some(session_id),
                        "Target.setAutoAttach",
                        json!({
                            "autoAttach": true,
                            "waitForDebuggerOnStart": true,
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
        if !self.is_healthy() {
            return;
        }
        let current = self.warm_pool.lock().len();
        if current >= self.warm_target {
            return;
        }
        let needed = self.warm_target - current;
        for _ in 0..needed {
            if let Ok(entry) = self.create_raw_context_and_page().await {
                self.warm_pool.lock().push_back(entry);
            }
        }
    }

    pub async fn lease_context(
        self: &Arc<Self>,
        opts: ContextLeaseOptions,
    ) -> Result<(String, u64), CdpError> {
        let entry = { self.warm_pool.lock().pop_front() };
        let entry = match entry {
            Some(w) => w,
            None => self.create_raw_context_and_page().await?,
        };

        // Background replenish so next test hits warm pool
        let mux_bg = Arc::clone(self);
        tokio::spawn(async move {
            mux_bg.replenish_warm_pool().await;
        });

        let sid = self.main_session_id(entry.page_id)?;
        let timeout = Some(Duration::from_secs(5));

        if let Some(page) = self.pages.lock().get(&entry.page_id).cloned() {
            let mut g = page.lock();
            g.has_touch = opts.has_touch;
            g.http_credentials = opts.http_credentials.clone();
        }

        let vw = opts.viewport_width.unwrap_or(1280);
        let vh = opts.viewport_height.unwrap_or(720);
        let dsf = opts.device_scale_factor.unwrap_or(1.0);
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

        if let Some(ref ua) = opts.user_agent {
            self.transport
                .send_command(
                    Some(&sid),
                    "Emulation.setUserAgentOverride",
                    json!({ "userAgent": ua }),
                    timeout,
                )
                .await?;
        }

        if let Some(ref tz) = opts.timezone_id {
            let _ = self
                .transport
                .send_command(
                    Some(&sid),
                    "Emulation.setTimezoneOverride",
                    json!({ "timezoneId": tz }),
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

    /// Disposes a `BrowserContext` with a strict 3s ACK breaker (`docs/03` §2.1).
    pub async fn release_context(&self, browser_context_id: &str) -> Result<(), CdpError> {
        let page_ids = self
            .context_to_pages
            .lock()
            .remove(browser_context_id)
            .unwrap_or_default();

        for pid in page_ids {
            if let Some(page) = self.pages.lock().remove(&pid) {
                let sessions = {
                    let mut g = page.lock();
                    g.closed = true;
                    // Clearing paused_requests drops PausedRequestGuards, auto-aborting unsettled requests.
                    g.paused_requests.clear();
                    g.sessions.iter().cloned().collect::<Vec<_>>()
                };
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
        let sid =
            {
                let page =
                    self.pages.lock().get(&page_id).cloned().ok_or_else(|| {
                        CdpError::InvalidInput(format!("unknown page_id {page_id}"))
                    })?;
                let g = page.lock();
                if let Some(cached) = g.fulfilled_bodies.get(network_id) {
                    return Ok(cached.body.clone());
                }
                g.main_session_id.clone()
            };

        let res = self
            .transport
            .send_command(
                Some(&sid),
                "Network.getResponseBody",
                json!({ "requestId": network_id }),
                Some(Duration::from_secs(5)),
            )
            .await?;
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
        let (sid, notify, baseline_dcl, baseline_load) =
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
                    g.dom_content_loaded_seq,
                    g.load_seq,
                )
            };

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
            let _ = tokio::time::timeout(sleep_dur, notify.notified()).await;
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
                self.transport
                    .send_command(
                        Some(&sid),
                        "Input.dispatchMouseEvent",
                        json!({ "type": "mouseMoved", "x": x, "y": y, "button": "none", "buttons": 0 }),
                        timeout,
                    )
                    .await?;
                self.transport
                    .send_command(
                        Some(&sid),
                        "Input.dispatchMouseEvent",
                        json!({ "type": "mousePressed", "x": x, "y": y, "button": button, "buttons": btn_bit, "clickCount": 1 }),
                        timeout,
                    )
                    .await?;
                self.transport
                    .send_command(
                        Some(&sid),
                        "Input.dispatchMouseEvent",
                        json!({ "type": "mouseReleased", "x": x, "y": y, "button": button, "buttons": 0, "clickCount": 1 }),
                        timeout,
                    )
                    .await?;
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

                // For top-level pages created by `create_page_in_context`, initialization runs there;
                // for child OOPIFs, popups, workers, or targets waiting for debugger, initialize on spawn.
                if target_type != "page" || (waiting && owner_page.is_none()) {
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
                    g.inflight_requests.insert(net_id.clone());
                    g.last_network_activity = Instant::now();
                    g.network_tracks.insert(
                        net_id.clone(),
                        NetworkTrack {
                            url: url.clone(),
                            is_main_document: is_main_doc,
                            status: None,
                            headers: HashMap::new(),
                            response_emitted: false,
                            finished_emitted: false,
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
                        if let Some(t) = g.network_tracks.get_mut(&net_id) {
                            t.status = Some(status);
                            t.headers = headers.clone();
                            t.response_emitted = true;
                        }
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
                if let Some(page) = self.pages.lock().get(&pid).cloned() {
                    let mut g = page.lock();
                    g.inflight_requests.remove(&net_id);
                    g.last_network_activity = Instant::now();
                    let already = g
                        .network_tracks
                        .get(&net_id)
                        .map(|t| t.finished_emitted)
                        .unwrap_or(false);
                    if !already {
                        if let Some(t) = g.network_tracks.get_mut(&net_id) {
                            t.finished_emitted = true;
                        }
                        g.push_event("requestfinished", json!({ "networkId": net_id }));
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
                let final_err = if canceled && error_text.is_empty() {
                    "net::ERR_ABORTED".to_string()
                } else {
                    error_text
                };
                if let Some(page) = self.pages.lock().get(&pid).cloned() {
                    let mut g = page.lock();
                    g.inflight_requests.remove(&net_id);
                    g.last_network_activity = Instant::now();
                    if let Some(t) = g.network_tracks.get_mut(&net_id) {
                        t.finished_emitted = true;
                    }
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
                                    url: url.clone(),
                                    is_main_document: resource_type == "document",
                                    status: None,
                                    headers: HashMap::new(),
                                    response_emitted: false,
                                    finished_emitted: false,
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
