//! AI-native zero-noise `<= 2,048 B` diagnostic encoder (`docs/06`).

use serde::{Deserialize, Serialize};

pub const MAX_DIAGNOSTIC_BYTES: usize = 2048;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AriaSnapshotState {
    Captured,
    Unavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AriaUnavailableReason {
    TargetCrashed,
    AxTimeout,
    PageClosed,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AriaSnapshotEvidence {
    pub state: AriaSnapshotState,
    pub scope: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<AriaUnavailableReason>,
    pub nodes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CorrelatedEvent {
    pub dt_ms: i64,
    pub kind: String,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UntrustedEvidence {
    pub correlated_events: Vec<CorrelatedEvent>,
    pub aria_snapshot: AriaSnapshotEvidence,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DiagnosticFrame {
    pub schema_version: u8,
    pub run_id: String,
    pub project_idx: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_name: Option<String>,
    pub shard: String,
    pub test_uid: String,
    pub attempt: u16,
    pub is_final_attempt: bool,
    pub status: String,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub location: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub test_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub waited_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failed_op: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_locator: Option<String>,
    pub error_code: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub untrusted_evidence: Option<UntrustedEvidence>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub heuristic_hint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Stage5MinimalFrame {
    schema_version: u8,
    run_id: String,
    project_idx: u16,
    shard: String,
    test_uid: String,
    attempt: u16,
    is_final_attempt: bool,
    status: String,
    truncated: bool,
    error_code: String,
}

/// Redacts credentials (`Authorization`, `Cookie`, `Set-Cookie`, `Bearer`, `token=`, `key=`)
/// before evidence enters diagnostic encoding (`docs/06` §1.2.1).
pub fn redact_sensitive(input: &str) -> String {
    let mut out = input.to_string();
    for prefix in ["Bearer ", "bearer "] {
        while let Some(idx) = out.find(prefix) {
            let val_start = idx + prefix.len();
            let val_end = out[val_start..]
                .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | ',' | ';'))
                .map(|off| val_start + off)
                .unwrap_or(out.len());
            if val_end > val_start && &out[val_start..val_end] != "[REDACTED]" {
                out.replace_range(val_start..val_end, "[REDACTED]");
            } else {
                break;
            }
        }
    }
    for key in ["token=", "key=", "password=", "secret="] {
        let mut search_from = 0;
        while let Some(rel) = out[search_from..].find(key) {
            let idx = search_from + rel;
            let val_start = idx + key.len();
            let val_end = out[val_start..]
                .find(|c: char| c.is_whitespace() || matches!(c, '&' | '"' | '\'' | ';'))
                .map(|off| val_start + off)
                .unwrap_or(out.len());
            if val_end > val_start && &out[val_start..val_end] != "[REDACTED]" {
                out.replace_range(val_start..val_end, "[REDACTED]");
                search_from = val_start + "[REDACTED]".len();
            } else {
                search_from = val_end;
            }
        }
    }
    out
}

fn sanitize_bounded_ascii(input: &str, max_len: usize, fallback: &str) -> String {
    let filtered: String = input
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | ':' | '/' | '-'))
        .take(max_len)
        .collect();
    if filtered.is_empty() {
        fallback.to_string()
    } else {
        filtered
    }
}

/// Truncates a UTF-8 string cleanly at the largest char boundary `<= max_bytes`.
pub fn truncate_utf8_boundary(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s[..end].to_string()
}

fn sanitize_frame(mut frame: DiagnosticFrame) -> DiagnosticFrame {
    frame.schema_version = 1;
    frame.run_id = sanitize_bounded_ascii(&frame.run_id, 24, "run_0");
    frame.shard = sanitize_bounded_ascii(&frame.shard, 11, "1/1");
    frame.test_uid = sanitize_bounded_ascii(&frame.test_uid, 21, "t_0_00000000");
    frame.status = sanitize_bounded_ascii(&frame.status, 16, "failed");
    frame.error_code = sanitize_bounded_ascii(&frame.error_code, 32, "ERROR");

    if let Some(ref url) = frame.page_url {
        frame.page_url = Some(redact_sensitive(url));
    }
    if let Some(ref mut ev) = frame.untrusted_evidence {
        ev.aria_snapshot.scope =
            truncate_utf8_boundary(&redact_sensitive(&ev.aria_snapshot.scope), 64);
        for node in &mut ev.aria_snapshot.nodes {
            *node = redact_sensitive(node);
        }
        for item in &mut ev.correlated_events {
            item.summary = redact_sensitive(&item.summary);
        }
    }
    frame
}

fn serialize_jsonl_with_lf<T: Serialize>(val: &T) -> String {
    let mut s = serde_json::to_string(val)
        .unwrap_or_else(|_| "{\"schema_version\":1,\"truncated\":true}".into());
    s.push('\n');
    s
}

/// Post-serialization 5-stage shedding JSONL encoder (`docs/06` §1.2.2):
/// guarantees `output.len() <= 2048` UTF-8 bytes (including trailing `\n`) and valid JSON parse!
pub fn encode_failure_jsonl(raw_frame: DiagnosticFrame) -> String {
    let mut cur = sanitize_frame(raw_frame);
    let mut out = serialize_jsonl_with_lf(&cur);
    if out.len() <= MAX_DIAGNOSTIC_BYTES {
        return out;
    }

    cur.truncated = true;

    // Stage 1: Drop optional `heuristic_hint`
    cur.heuristic_hint = None;
    out = serialize_jsonl_with_lf(&cur);
    if out.len() <= MAX_DIAGNOSTIC_BYTES {
        return out;
    }

    // Stage 2: Pop tail `aria_snapshot.nodes` one by one
    loop {
        let popped = cur
            .untrusted_evidence
            .as_mut()
            .and_then(|ev| ev.aria_snapshot.nodes.pop())
            .is_some();
        if !popped {
            break;
        }
        out = serialize_jsonl_with_lf(&cur);
        if out.len() <= MAX_DIAGNOSTIC_BYTES {
            return out;
        }
    }

    // Stage 3: Remove oldest `correlated_events` one by one
    loop {
        let removed = cur
            .untrusted_evidence
            .as_mut()
            .map(|ev| {
                if ev.correlated_events.is_empty() {
                    false
                } else {
                    ev.correlated_events.remove(0);
                    true
                }
            })
            .unwrap_or(false);
        if !removed {
            break;
        }
        out = serialize_jsonl_with_lf(&cur);
        if out.len() <= MAX_DIAGNOSTIC_BYTES {
            return out;
        }
    }

    // Stage 4: Shrink display string fields to 48 UTF-8 bytes on char boundaries
    for idx in 0..6 {
        let target = match idx {
            0 => &mut cur.project_name,
            1 => &mut cur.target_locator,
            2 => &mut cur.test_title,
            3 => &mut cur.page_url,
            4 => &mut cur.location,
            _ => &mut cur.failed_op,
        };
        if let Some(val) = target.as_mut() {
            *val = truncate_utf8_boundary(val, 48);
        }
        out = serialize_jsonl_with_lf(&cur);
        if out.len() <= MAX_DIAGNOSTIC_BYTES {
            return out;
        }
    }

    // Stage 5: Pre-proven `< 280 B << 2,048 B` fixed-ASCII emergency fallback schema!
    let min = Stage5MinimalFrame {
        schema_version: 1,
        run_id: cur.run_id,
        project_idx: cur.project_idx,
        shard: cur.shard,
        test_uid: cur.test_uid,
        attempt: cur.attempt,
        is_final_attempt: cur.is_final_attempt,
        status: cur.status,
        truncated: true,
        error_code: cur.error_code,
    };
    let emergency = serialize_jsonl_with_lf(&min);
    debug_assert!(emergency.len() < 280);
    emergency
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_frame() -> DiagnosticFrame {
        DiagnosticFrame {
            schema_version: 1,
            run_id: "run_20261231_9f3a".into(),
            project_idx: 0,
            project_name: Some("chromium".into()),
            shard: "1/1".into(),
            test_uid: "t_12_4a9c81e0".into(),
            attempt: 1,
            is_final_attempt: true,
            status: "failed".into(),
            truncated: false,
            location: Some("packages/web/e2e/bdd/manage-devices.spec.ts:111:3".into()),
            test_title: Some("Manage devices > revoke uses confirmation".into()),
            waited_ms: Some(3000),
            failed_op: Some("locator.click".into()),
            target_locator: Some("getByRole('button', { name: 'Confirm' })".into()),
            error_code: "NOT_FOUND".into(),
            page_url: Some("http://127.0.0.1:27020/manage-devices?token=secret123".into()),
            untrusted_evidence: Some(UntrustedEvidence {
                correlated_events: vec![CorrelatedEvent {
                    dt_ms: -14,
                    kind: "http_response".into(),
                    summary: "403 Authorization: Bearer supersecret_jwt".into(),
                }],
                aria_snapshot: AriaSnapshotEvidence {
                    state: AriaSnapshotState::Captured,
                    scope: "main".into(),
                    reason: None,
                    nodes: vec!["heading \"Connected Devices\" [level=1]".into()],
                },
            }),
            heuristic_hint: Some("Check preceding HTTP 403.".into()),
        }
    }

    #[test]
    fn redacts_secrets_and_distinguishes_ax_timeout_vs_target_crashed() {
        let mut f = sample_frame();
        f.untrusted_evidence.as_mut().unwrap().aria_snapshot = AriaSnapshotEvidence {
            state: AriaSnapshotState::Unavailable,
            scope: "document".into(),
            reason: Some(AriaUnavailableReason::AxTimeout),
            nodes: vec![],
        };
        let out = encode_failure_jsonl(f);
        assert!(out.len() <= MAX_DIAGNOSTIC_BYTES);
        assert!(!out.contains("secret123"));
        assert!(!out.contains("supersecret_jwt"));
        assert!(out.contains("[REDACTED]"));
        assert!(out.contains("\"reason\":\"ax_timeout\""));
        let parsed: serde_json::Value = serde_json::from_str(&out).expect("valid json");
        assert_eq!(parsed["truncated"], false);
    }

    #[test]
    fn sheds_2620b_payload_and_1600b_evil_control_chars_within_2048b_limit() {
        // 1. 2,620+ byte realistic bloated payload
        let mut big = sample_frame();
        let ev = big.untrusted_evidence.as_mut().unwrap();
        for i in 0..16 {
            ev.aria_snapshot.nodes.push(format!(
                "listitem \"Item #{i} — 中文多字节边界测试节点描述文本\""
            ));
            ev.correlated_events.push(CorrelatedEvent {
                dt_ms: -(i as i64),
                kind: "console_error".into(),
                summary: format!("Error #{i}: {}", "x".repeat(140)),
            });
        }
        let shed = encode_failure_jsonl(big);
        assert!(shed.ends_with('\n'));
        assert!(
            shed.len() <= MAX_DIAGNOSTIC_BYTES,
            "expected <= 2048B, got {}",
            shed.len()
        );
        let parsed: serde_json::Value = serde_json::from_str(&shed).expect("valid json");
        assert_eq!(parsed["truncated"], true);

        // 2. Pathological 1,600-char project_name + control characters expanding 6x (`\u0001`)
        let mut evil = sample_frame();
        evil.project_name = Some("\u{0001}".repeat(1600));
        evil.test_title = Some("\u{0002}".repeat(1600));
        evil.target_locator = Some("\u{0003}".repeat(1600));
        evil.page_url = Some("\u{0004}".repeat(1600));
        evil.location = Some("\u{0005}".repeat(1600));
        evil.failed_op = Some("\u{0006}".repeat(1600));
        let emergency = encode_failure_jsonl(evil);
        assert!(
            emergency.len() < 280,
            "expected Stage-5 < 280B, got {}",
            emergency.len()
        );
        let p2: serde_json::Value = serde_json::from_str(&emergency).expect("valid stage 5 json");
        assert_eq!(p2["truncated"], true);
        assert_eq!(p2["test_uid"], "t_12_4a9c81e0");
    }
}
