//! Bimodal hardware-adaptive concurrency scheduler (`docs/05`).

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};

pub const MAX_HARD_SLOTS: usize = 20;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SchedulerError {
    InsufficientResourceError(String),
    ResourceExhaustedError(String),
}

impl fmt::Display for SchedulerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InsufficientResourceError(msg) => write!(f, "InsufficientResourceError: {msg}"),
            Self::ResourceExhaustedError(msg) => write!(f, "ResourceExhaustedError: {msg}"),
        }
    }
}

impl std::error::Error for SchedulerError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum HardwareTier {
    ConstrainedCI,
    StandardDev,
    WorkstationBeast,
}

impl HardwareTier {
    /// Strict `if / else if / else` classification (`docs/05` §2.2).
    pub fn classify(cpu_cores: f64, mem_limit_gib: f64) -> Self {
        if cpu_cores <= 4.0 || mem_limit_gib <= 10.0 {
            Self::ConstrainedCI
        } else if cpu_cores >= 12.0 && mem_limit_gib >= 48.0 {
            Self::WorkstationBeast
        } else {
            Self::StandardDev
        }
    }

    pub fn renderer_process_limit(self) -> usize {
        match self {
            Self::ConstrainedCI => 2,
            Self::StandardDev => 4,
            Self::WorkstationBeast => 8,
        }
    }

    pub fn initial_concurrency(self, cap: usize) -> usize {
        let base = match self {
            Self::ConstrainedCI => 2,
            Self::StandardDev => 4,
            Self::WorkstationBeast => 8,
        };
        base.min(cap)
    }
}

#[derive(Debug, Clone, Copy)]
pub struct HardwareProbe {
    pub cpu_cores: f64,
    pub mem_limit_mb: f64,
    pub mem_base_mb: f64,
    pub mem_server_resv_mb: f64,
    pub has_local_dynamic_server: bool,
    pub rlimit_nofile: usize,
    pub fd_used_initial: usize,
}

#[derive(Debug, Clone)]
pub struct DualWorkersCap {
    pub global_limit: usize,
    pub project_limits: HashMap<String, usize>,
}

impl DualWorkersCap {
    /// CLI `--workers` overrides ONLY global `testConfig.workers`;
    /// per-project `testProject.workers` always applies simultaneously (`docs/04` §1.1 & `docs/05` §1.1).
    pub fn resolve(
        cli_workers: Option<usize>,
        config_workers: Option<usize>,
        project_workers: HashMap<String, Option<usize>>,
    ) -> Self {
        let global_limit = cli_workers
            .or(config_workers)
            .unwrap_or(MAX_HARD_SLOTS)
            .max(1);
        let mut project_limits = HashMap::with_capacity(project_workers.len());
        for (name, pw) in project_workers {
            project_limits.insert(name, pw.unwrap_or(global_limit).max(1));
        }
        Self {
            global_limit,
            project_limits,
        }
    }

    pub fn can_dispatch(
        &self,
        project: &str,
        active_total: usize,
        active_in_project: usize,
        dynamic_target_c: usize,
    ) -> bool {
        let eff_global = dynamic_target_c.min(self.global_limit);
        let proj_cap = self
            .project_limits
            .get(project)
            .copied()
            .unwrap_or(self.global_limit);
        active_total < eff_global && active_in_project < proj_cap
    }
}

pub fn compute_fd_slots(rlimit_nofile: usize, fd_used: usize) -> usize {
    let budget = ((rlimit_nofile as f64) * 0.75).floor() as usize;
    budget.saturating_sub(fd_used).saturating_sub(32) / 32
}

pub fn compute_startup_hard_cap(probe: &HardwareProbe) -> Result<usize, SchedulerError> {
    if probe.cpu_cores <= 0.0 || probe.mem_limit_mb <= 0.0 {
        return Err(SchedulerError::InsufficientResourceError(
            "non-positive CPU or memory quota".into(),
        ));
    }
    let c_cpu = if probe.has_local_dynamic_server {
        ((0.75 * probe.cpu_cores).floor() as usize).max(1)
    } else {
        (probe.cpu_cores.floor() as usize).max(1)
    };
    let usable_mem =
        (0.75 * probe.mem_limit_mb - probe.mem_base_mb - probe.mem_server_resv_mb).max(0.0);
    let c_mem = (usable_mem / 85.0).floor() as usize;
    let c_fd = compute_fd_slots(probe.rlimit_nofile, probe.fd_used_initial);
    let c_hard = c_cpu.min(c_mem).min(c_fd).min(MAX_HARD_SLOTS);
    if c_hard == 0 {
        return Err(SchedulerError::InsufficientResourceError(format!(
            "startup hard cap is 0 (c_cpu={c_cpu}, c_mem={c_mem}, c_fd={c_fd})"
        )));
    }
    Ok(c_hard)
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum TtfbRatio {
    Uncalibrated,
    None,
    Value(f64),
}

#[derive(Debug, Clone)]
pub struct BucketTelemetry {
    pub total_samples: usize,
    pub base_p25_ms: f64,
    pub window_samples: Vec<f64>,
}

/// 4-branch mutually exclusive `R_ttfb` multi-bucket aggregator (`docs/05` §3.1).
pub fn aggregate_ttfb_ratio(buckets: &[BucketTelemetry]) -> TtfbRatio {
    let mut calibrated_ratios = Vec::new();
    let mut has_congested = false;
    let mut has_uncalibrated_active = false;

    for b in buckets {
        if (1..=7).contains(&b.total_samples) {
            has_uncalibrated_active = true;
        }
        if b.total_samples >= 8 && b.window_samples.len() >= 3 {
            let mut sorted = b.window_samples.clone();
            sorted.sort_by(|a, c| a.total_cmp(c));
            let idx = (((sorted.len() as f64) * 0.90).ceil() as usize)
                .saturating_sub(1)
                .min(sorted.len() - 1);
            let p90 = sorted[idx];
            let denom = b.base_p25_ms.max(20.0);
            let r = p90 / denom;
            if r > 3.5 {
                has_congested = true;
            }
            calibrated_ratios.push(r);
        }
    }

    if has_congested {
        let max_r = calibrated_ratios.into_iter().fold(0.0_f64, f64::max);
        TtfbRatio::Value(max_r)
    } else if has_uncalibrated_active {
        TtfbRatio::Uncalibrated
    } else if !calibrated_ratios.is_empty() {
        let max_r = calibrated_ratios.into_iter().fold(0.0_f64, f64::max);
        TtfbRatio::Value(max_r)
    } else {
        TtfbRatio::None
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AimdState {
    Probe,
    Cruise,
    Backoff,
    Drain,
}

#[derive(Debug, Clone, Copy)]
pub struct TickInput {
    pub tick: u64,
    pub now_ms: u64,
    pub active_total: usize,
    pub completed_delta: usize,
    pub total_allowed: usize,
    pub r_ttfb: TtfbRatio,
    pub a_max_ms: u64,
    pub rtt_cdp_ms: f64,
    pub l_bun_ms: f64,
    pub m_ratio: f64,
    pub psi_pct: f64,
    pub mac_vm_critical: bool,
    pub browser_disconnected: bool,
    pub heartbeat_failed: bool,
}

/// Deterministic 4-state AIMD closed-loop controller (`docs/05` §4).
#[derive(Debug, Clone)]
pub struct AimdController {
    pub state: AimdState,
    pub target_c: usize,
    pub c_0: usize,
    pub c_cap: usize,
    pub drain_deadline_ms: Option<u64>,
    pub healthy_streak: u32,
    pub backoff_until_tick: u64,
    pub probe_ticks: u32,
    pub completed_since_step: usize,
    pub light_streak: u32,
}

impl AimdController {
    pub fn new(tier: HardwareTier, c_hard: usize, u_global: usize) -> Self {
        let c_cap = u_global.min(c_hard).max(1);
        let c_0 = tier.initial_concurrency(c_cap).max(1);
        Self {
            state: AimdState::Probe,
            target_c: c_0,
            c_0,
            c_cap,
            drain_deadline_ms: None,
            healthy_streak: 0,
            backoff_until_tick: 0,
            probe_ticks: 0,
            completed_since_step: 0,
            light_streak: 0,
        }
    }

    pub fn step(&mut self, inp: TickInput) -> Result<usize, SchedulerError> {
        let allowed = inp.total_allowed.min(self.c_cap);
        self.completed_since_step = self
            .completed_since_step
            .saturating_add(inp.completed_delta);

        // Step 0: Pre-check DRAIN 30s deadline BEFORE `is_hard_trip` early return (`docs/05` §4.0)!
        if self.state == AimdState::Drain
            && let Some(deadline) = self.drain_deadline_ms
            && inp.now_ms >= deadline
        {
            return Err(SchedulerError::ResourceExhaustedError(format!(
                "DRAIN exceeded 30s deadline at {}ms",
                inp.now_ms
            )));
        }

        let fd_exhausted = allowed == 0;
        let is_hard_trip = inp.m_ratio >= 0.85
            || inp.mac_vm_critical
            || inp.browser_disconnected
            || inp.heartbeat_failed
            || fd_exhausted;

        // Step 1: Highest preemption on `is_hard_trip`
        if is_hard_trip {
            if self.state != AimdState::Drain {
                self.state = AimdState::Drain;
                self.drain_deadline_ms = Some(inp.now_ms.saturating_add(30_000));
            }
            // Always reset `healthy_streak = 0` on every hard trip without extending `drain_deadline_ms`!
            self.healthy_streak = 0;
            self.target_c = if inp.m_ratio >= 0.85 || fd_exhausted || inp.browser_disconnected {
                0
            } else {
                1usize.min(allowed)
            };
            return Ok(self.target_c);
        }

        let is_congested = matches!(inp.r_ttfb, TtfbRatio::Value(r) if r > 3.5)
            || inp.a_max_ms > 3_000
            || inp.rtt_cdp_ms > 25.0
            || inp.l_bun_ms > 40.0
            || inp.psi_pct > 30.0;

        let is_drain_healthy = !is_hard_trip
            && inp.m_ratio < 0.70
            && inp.rtt_cdp_ms < 15.0
            && inp.l_bun_ms < 15.0
            && inp.psi_pct < 15.0
            && allowed >= 1;

        let is_light_load = (matches!(inp.r_ttfb, TtfbRatio::Value(r) if r < 2.0)
            || matches!(inp.r_ttfb, TtfbRatio::None))
            && inp.a_max_ms < 800
            && inp.rtt_cdp_ms < 12.0
            && inp.l_bun_ms < 10.0
            && inp.m_ratio < 0.65
            && inp.psi_pct < 15.0;

        // Step 2: In-state latch guard A (`DRAIN` when `is_hard_trip == false`)
        if self.state == AimdState::Drain {
            if is_drain_healthy {
                self.healthy_streak += 1;
                if self.healthy_streak >= 3 {
                    self.state = AimdState::Cruise;
                    self.drain_deadline_ms = None;
                    self.healthy_streak = 0;
                    self.light_streak = 0;
                    self.target_c = (self.c_0 / 2).max(1).min(allowed);
                }
            } else {
                self.healthy_streak = 0;
            }
            self.target_c = self.target_c.min(allowed);
            return Ok(self.target_c);
        }

        // Step 3: In-state cooldown guard B (`BACKOFF`)
        if self.state == AimdState::Backoff {
            if inp.tick < self.backoff_until_tick {
                self.target_c = self.target_c.min(allowed);
                return Ok(self.target_c);
            }
            if is_congested {
                let cut = ((self.target_c as f64) * 0.6).floor() as usize;
                self.target_c = cut.max(1).min(allowed);
                self.backoff_until_tick = inp.tick + 3;
            } else {
                self.state = AimdState::Cruise;
                self.light_streak = 0;
                self.target_c = self.target_c.min(allowed);
            }
            return Ok(self.target_c);
        }

        // Step 4: Congestion transition from `{PROBE, CRUISE}`
        if is_congested {
            self.state = AimdState::Backoff;
            let cut = ((self.target_c as f64) * 0.6).floor() as usize;
            self.target_c = cut.max(1).min(allowed);
            self.backoff_until_tick = inp.tick + 3;
            self.probe_ticks = 0;
            self.completed_since_step = 0;
            self.light_streak = 0;
            return Ok(self.target_c);
        }

        // Step 5: `PROBE` evolution (covering `Uncalibrated`, `None`, and `Value(r)`)
        if self.state == AimdState::Probe {
            match inp.r_ttfb {
                TtfbRatio::Uncalibrated | TtfbRatio::None => {
                    self.probe_ticks += 1;
                    self.target_c = self.c_0.min(allowed);
                    if self.probe_ticks >= 10 {
                        self.state = AimdState::Cruise;
                        self.probe_ticks = 0;
                        self.light_streak = 0;
                    }
                }
                TtfbRatio::Value(r) => {
                    if r < 1.8 && is_light_load && self.completed_since_step >= self.target_c {
                        self.target_c = (self.target_c + 2).min(allowed);
                        self.completed_since_step = 0;
                        if self.target_c >= allowed {
                            self.state = AimdState::Cruise;
                            self.light_streak = 0;
                        }
                    } else if r >= 1.8 {
                        self.state = AimdState::Cruise;
                        self.light_streak = 0;
                    }
                }
            }
            self.target_c = self.target_c.min(allowed);
            return Ok(self.target_c);
        }

        // Step 6: `CRUISE` evolution
        if is_light_load && inp.active_total == self.target_c && self.target_c < allowed {
            self.light_streak += 1;
            if self.light_streak.is_multiple_of(5) {
                self.target_c = (self.target_c + 1).min(allowed);
            }
            if self.light_streak >= 15
                && self.target_c <= allowed / 2
                && matches!(inp.r_ttfb, TtfbRatio::Value(r) if r < 1.5)
            {
                self.state = AimdState::Probe;
                self.probe_ticks = 0;
                self.completed_since_step = 0;
                self.light_streak = 0;
            }
        } else {
            self.light_streak = 0;
        }
        self.target_c = self.target_c.min(allowed);
        Ok(self.target_c)
    }
}

/// Checks whether a navigation URL requires a cross-document HTTP(S) permit (`docs/05` §4.1).
pub fn requires_cross_doc_nav_permit(target_url: &str, current_url: &str) -> bool {
    let lower = target_url.trim();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return false;
    }
    if let Some((t_base, _t_frag)) = lower.split_once('#') {
        let cur_base = current_url.split('#').next().unwrap_or("");
        if !cur_base.is_empty() && t_base == cur_base {
            return false;
        }
    }
    true
}

/// Checks whether an HTTP response is the final hop (either non-3xx or terminal 3xx lacking `Location`).
pub fn is_terminal_navigation_response(status: u16, has_valid_location_header: bool) -> bool {
    !(300..400).contains(&status) || !has_valid_location_header
}

pub struct NavPermitToken {
    returned: AtomicBool,
}

impl NavPermitToken {
    pub fn new() -> Self {
        Self {
            returned: AtomicBool::new(false),
        }
    }

    pub fn try_return_once(&self) -> bool {
        !self.returned.swap(true, Ordering::AcqRel)
    }
}

impl Default for NavPermitToken {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn healthy_tick(tick: u64, now_ms: u64) -> TickInput {
        TickInput {
            tick,
            now_ms,
            active_total: 2,
            completed_delta: 0,
            total_allowed: 12,
            r_ttfb: TtfbRatio::Value(1.1),
            a_max_ms: 100,
            rtt_cdp_ms: 2.0,
            l_bun_ms: 1.0,
            m_ratio: 0.35,
            psi_pct: 0.0,
            mac_vm_critical: false,
            browser_disconnected: false,
            heartbeat_failed: false,
        }
    }

    #[test]
    fn hardware_tier_classifies_16_core_8_gib_as_constrained_ci() {
        assert_eq!(
            HardwareTier::classify(4.0, 16.0),
            HardwareTier::ConstrainedCI
        );
        assert_eq!(
            HardwareTier::classify(16.0, 8.0),
            HardwareTier::ConstrainedCI
        );
        assert_eq!(
            HardwareTier::classify(18.0, 128.0),
            HardwareTier::WorkstationBeast
        );
        assert_eq!(HardwareTier::classify(8.0, 24.0), HardwareTier::StandardDev);
        assert_eq!(
            HardwareTier::classify(16.0, 32.0),
            HardwareTier::StandardDev
        );
    }

    #[test]
    fn dual_workers_cap_enforces_both_global_and_project_limits_simultaneously() {
        let mut proj = HashMap::new();
        proj.insert("serial-proj".to_string(), Some(1));
        proj.insert("wide-proj".to_string(), Some(4));

        // Global 1, project 4 -> capped at 1!
        let cap1 = DualWorkersCap::resolve(None, Some(1), proj.clone());
        assert!(cap1.can_dispatch("wide-proj", 0, 0, 8));
        assert!(!cap1.can_dispatch("wide-proj", 1, 1, 8));

        // CLI 8, project 1 -> project still capped at 1!
        let cap2 = DualWorkersCap::resolve(Some(8), Some(2), proj);
        assert!(cap2.can_dispatch("serial-proj", 3, 0, 8));
        assert!(!cap2.can_dispatch("serial-proj", 3, 1, 8));
    }

    #[test]
    fn continuous_hard_trip_triggers_resource_exhausted_at_30s_deadline() {
        let mut ctrl = AimdController::new(HardwareTier::ConstrainedCI, 4, 4);
        let mut failed_at = None;
        for tick in 0..=160 {
            let mut inp = healthy_tick(tick, tick * 200);
            inp.m_ratio = 0.92;
            if ctrl.step(inp).is_err() {
                failed_at = Some(tick * 200);
                break;
            }
        }
        assert_eq!(failed_at, Some(30_000));
    }

    #[test]
    fn two_healthy_one_hard_trip_one_healthy_does_not_exit_drain() {
        let mut ctrl = AimdController::new(HardwareTier::StandardDev, 8, 8);
        // Tick 0: hard trip -> DRAIN
        let mut t0 = healthy_tick(0, 0);
        t0.m_ratio = 0.90;
        assert_eq!(ctrl.step(t0).unwrap(), 0);
        assert_eq!(ctrl.state, AimdState::Drain);

        // Ticks 1 & 2: healthy (streak = 2)
        ctrl.step(healthy_tick(1, 200)).unwrap();
        ctrl.step(healthy_tick(2, 400)).unwrap();
        assert_eq!(ctrl.state, AimdState::Drain);
        assert_eq!(ctrl.healthy_streak, 2);

        // Tick 3: intermittent hard trip -> resets healthy_streak to 0!
        let mut t3 = healthy_tick(3, 600);
        t3.heartbeat_failed = true;
        ctrl.step(t3).unwrap();
        assert_eq!(ctrl.state, AimdState::Drain);
        assert_eq!(ctrl.healthy_streak, 0);

        // Tick 4: 1 healthy tick -> streak is 1, must NOT exit DRAIN!
        ctrl.step(healthy_tick(4, 800)).unwrap();
        assert_eq!(ctrl.state, AimdState::Drain);
        assert_eq!(ctrl.healthy_streak, 1);

        // Ticks 5 & 6: 2 more healthy ticks -> streak reaches 3 -> exits to CRUISE!
        ctrl.step(healthy_tick(5, 1000)).unwrap();
        ctrl.step(healthy_tick(6, 1200)).unwrap();
        assert_eq!(ctrl.state, AimdState::Cruise);
    }

    #[test]
    fn probe_with_none_ttfb_transitions_to_cruise_after_10_ticks_and_fd_zero_blocks() {
        let mut ctrl = AimdController::new(HardwareTier::StandardDev, 8, 8);
        for tick in 1..=10 {
            let mut inp = healthy_tick(tick, tick * 200);
            inp.r_ttfb = TtfbRatio::None;
            ctrl.step(inp).unwrap();
        }
        assert_eq!(ctrl.state, AimdState::Cruise);

        // Runtime FD exhaustion (total_allowed == 0) immediately forces target_c = 0
        let mut fd_zero = healthy_tick(11, 2200);
        fd_zero.total_allowed = 0;
        assert_eq!(ctrl.step(fd_zero).unwrap(), 0);
        assert_eq!(ctrl.state, AimdState::Drain);
    }

    #[test]
    fn backoff_cooldown_prevents_consecutive_multi_cuts_and_nav_permit_edges() {
        let mut ctrl = AimdController::new(HardwareTier::WorkstationBeast, 12, 12);
        ctrl.state = AimdState::Cruise;
        ctrl.target_c = 10;

        let mut cong = healthy_tick(1, 200);
        cong.r_ttfb = TtfbRatio::Value(4.2);
        assert_eq!(ctrl.step(cong).unwrap(), 6); // floor(0.6 * 10) = 6
        assert_eq!(ctrl.state, AimdState::Backoff);

        // Ticks 2 & 3 still congested during cooldown -> must hold at 6, not cut to 3 -> 1!
        cong.tick = 2;
        assert_eq!(ctrl.step(cong).unwrap(), 6);
        cong.tick = 3;
        assert_eq!(ctrl.step(cong).unwrap(), 6);

        assert!(!requires_cross_doc_nav_permit(
            "about:blank",
            "http://a.test/"
        ));
        assert!(!requires_cross_doc_nav_permit(
            "http://a.test/x#s2",
            "http://a.test/x#s1"
        ));
        assert!(requires_cross_doc_nav_permit(
            "http://a.test/y",
            "http://a.test/x"
        ));
        assert!(is_terminal_navigation_response(200, false));
        assert!(is_terminal_navigation_response(302, false)); // Terminal 3xx lacking Location!
        assert!(!is_terminal_navigation_response(302, true));

        let tok = NavPermitToken::new();
        assert!(tok.try_return_once());
        assert!(!tok.try_return_once());
    }
}
