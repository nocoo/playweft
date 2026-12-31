//! NUL-delimited FD4 CDP frame splitter and brace/escape-aware envelope classifier.

use std::fmt;

pub const MAX_CDP_FRAME_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FramingError {
    FrameTooLarge { limit: usize, observed: usize },
}

impl fmt::Display for FramingError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::FrameTooLarge { limit, observed } => {
                write!(f, "CDP frame size {observed} exceeds limit {limit}")
            }
        }
    }
}

impl std::error::Error for FramingError {}

/// Incremental `\0`-delimited frame splitter for Chrome `--remote-debugging-pipe` FD 4.
pub struct NulFrameSplitter {
    buf: Vec<u8>,
    max_frame_bytes: usize,
    poisoned: bool,
}

impl NulFrameSplitter {
    pub fn new(max_frame_bytes: usize) -> Self {
        Self {
            buf: Vec::with_capacity(16 * 1024),
            max_frame_bytes,
            poisoned: false,
        }
    }

    pub fn with_default_limit() -> Self {
        Self::new(MAX_CDP_FRAME_BYTES)
    }

    /// Pushes an arbitrary read chunk and appends all complete NUL-terminated frames into `out`.
    pub fn push_chunk(&mut self, chunk: &[u8], out: &mut Vec<Vec<u8>>) -> Result<(), FramingError> {
        if self.poisoned {
            return Err(FramingError::FrameTooLarge {
                limit: self.max_frame_bytes,
                observed: self.buf.len().saturating_add(chunk.len()),
            });
        }

        let mut start = 0;
        for (idx, &byte) in chunk.iter().enumerate() {
            if byte == 0 {
                let piece = &chunk[start..idx];
                let total_len = self.buf.len().saturating_add(piece.len());
                if total_len > self.max_frame_bytes {
                    self.buf.clear();
                    self.poisoned = true;
                    return Err(FramingError::FrameTooLarge {
                        limit: self.max_frame_bytes,
                        observed: total_len,
                    });
                }
                let frame = if self.buf.is_empty() {
                    piece.to_vec()
                } else {
                    let mut combined = std::mem::take(&mut self.buf);
                    combined.extend_from_slice(piece);
                    combined
                };
                if !frame.is_empty() {
                    out.push(frame);
                }
                start = idx + 1;
            }
        }

        if start < chunk.len() {
            let tail = &chunk[start..];
            let new_len = self.buf.len().saturating_add(tail.len());
            if new_len > self.max_frame_bytes {
                self.buf.clear();
                self.poisoned = true;
                return Err(FramingError::FrameTooLarge {
                    limit: self.max_frame_bytes,
                    observed: new_len,
                });
            }
            self.buf.extend_from_slice(tail);
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnvelopeClass {
    MustParse,
    SkipNoise,
}

fn is_kernel_whitelisted_domain(domain: &[u8]) -> bool {
    matches!(
        domain,
        b"Target"
            | b"Page"
            | b"Runtime"
            | b"Network"
            | b"Fetch"
            | b"Inspector"
            | b"Browser"
            | b"Emulation"
            | b"Input"
            | b"Storage"
            | b"Accessibility"
    )
}

/// Top-level brace-depth and string-escape aware CDP JSON envelope classifier (`docs/02` §3.1).
///
/// Guarantees:
/// - Any frame containing top-level `"id"` or `"error"` returns `MustParse`.
/// - Nested keys inside `"params"` or string literals never alias top-level `"id"`/`"method"`.
/// - Any kernel-whitelisted CDP domain event or ambiguous/malformed JSON returns `MustParse`.
pub fn classify_envelope(raw: &[u8]) -> EnvelopeClass {
    let mut i = 0;
    while i < raw.len() && raw[i].is_ascii_whitespace() {
        i += 1;
    }
    if i >= raw.len() || raw[i] != b'{' {
        return EnvelopeClass::MustParse;
    }

    let mut depth: usize = 0;
    let mut top_method_domain: Option<&[u8]> = None;
    let mut has_ambiguous_method = false;

    while i < raw.len() {
        let b = raw[i];
        match b {
            b'{' => {
                depth += 1;
                i += 1;
                if depth == 1 {
                    // Expecting top-level key or '}'
                    while i < raw.len() && raw[i].is_ascii_whitespace() {
                        i += 1;
                    }
                    if i < raw.len() && raw[i] == b'"' {
                        match parse_json_key_and_colon(raw, i) {
                            Some((key, has_esc, after_colon)) => {
                                if has_esc || key == b"id" || key == b"error" {
                                    return EnvelopeClass::MustParse;
                                }
                                if key == b"method" {
                                    match parse_simple_method_domain(raw, after_colon) {
                                        Some((domain, next_i)) => {
                                            top_method_domain = Some(domain);
                                            i = next_i;
                                            continue;
                                        }
                                        None => {
                                            has_ambiguous_method = true;
                                        }
                                    }
                                }
                                i = after_colon;
                            }
                            None => return EnvelopeClass::MustParse,
                        }
                    }
                }
            }
            b'}' => {
                if depth == 0 {
                    return EnvelopeClass::MustParse;
                }
                depth -= 1;
                i += 1;
            }
            b',' if depth == 1 => {
                i += 1;
                while i < raw.len() && raw[i].is_ascii_whitespace() {
                    i += 1;
                }
                if i >= raw.len() || raw[i] != b'"' {
                    return EnvelopeClass::MustParse;
                }
                match parse_json_key_and_colon(raw, i) {
                    Some((key, has_esc, after_colon)) => {
                        if has_esc || key == b"id" || key == b"error" {
                            return EnvelopeClass::MustParse;
                        }
                        if key == b"method" {
                            match parse_simple_method_domain(raw, after_colon) {
                                Some((domain, next_i)) => {
                                    top_method_domain = Some(domain);
                                    i = next_i;
                                    continue;
                                }
                                None => {
                                    has_ambiguous_method = true;
                                }
                            }
                        }
                        i = after_colon;
                    }
                    None => return EnvelopeClass::MustParse,
                }
            }
            b'"' => match skip_json_string(raw, i) {
                Some((_end_quote, _has_esc, next_i)) => i = next_i,
                None => return EnvelopeClass::MustParse,
            },
            _ => {
                i += 1;
            }
        }
    }

    if depth != 0 || has_ambiguous_method {
        return EnvelopeClass::MustParse;
    }

    match top_method_domain {
        Some(domain) if !is_kernel_whitelisted_domain(domain) => EnvelopeClass::SkipNoise,
        _ => EnvelopeClass::MustParse,
    }
}

fn skip_json_string(raw: &[u8], open_quote: usize) -> Option<(usize, bool, usize)> {
    debug_assert_eq!(raw.get(open_quote), Some(&b'"'));
    let mut i = open_quote + 1;
    let mut has_escape = false;
    while i < raw.len() {
        match raw[i] {
            b'\\' => {
                has_escape = true;
                i += 2;
            }
            b'"' => {
                return Some((i, has_escape, i + 1));
            }
            _ => {
                i += 1;
            }
        }
    }
    None
}

fn parse_json_key_and_colon(raw: &[u8], open_quote: usize) -> Option<(&[u8], bool, usize)> {
    let (end_quote, has_esc, mut i) = skip_json_string(raw, open_quote)?;
    let key = &raw[open_quote + 1..end_quote];
    while i < raw.len() && raw[i].is_ascii_whitespace() {
        i += 1;
    }
    if i >= raw.len() || raw[i] != b':' {
        return None;
    }
    Some((key, has_esc, i + 1))
}

fn parse_simple_method_domain(raw: &[u8], mut i: usize) -> Option<(&[u8], usize)> {
    while i < raw.len() && raw[i].is_ascii_whitespace() {
        i += 1;
    }
    if i >= raw.len() || raw[i] != b'"' {
        return None;
    }
    let (end_quote, has_esc, next_i) = skip_json_string(raw, i)?;
    if has_esc {
        return None;
    }
    let val = &raw[i + 1..end_quote];
    let dot = val.iter().position(|&c| c == b'.')?;
    Some((&val[..dot], next_i))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splitter_handles_single_byte_splits_and_coalesced_frames() {
        let mut splitter = NulFrameSplitter::new(128);
        let mut out = Vec::new();
        let stream = b"{\"id\":1}\0{\"method\":\"Page.loadEventFired\"}\0";
        for &byte in &stream[..12] {
            splitter.push_chunk(&[byte], &mut out).unwrap();
        }
        assert_eq!(out, vec![b"{\"id\":1}".to_vec()]);
        splitter.push_chunk(&stream[12..], &mut out).unwrap();
        assert_eq!(out.len(), 2);
        assert_eq!(out[1], b"{\"method\":\"Page.loadEventFired\"}".to_vec());
    }

    #[test]
    fn splitter_rejects_oversized_frame_and_stays_poisoned() {
        let mut splitter = NulFrameSplitter::new(16);
        let mut out = Vec::new();
        splitter.push_chunk(b"0123456789", &mut out).unwrap();
        let err = splitter.push_chunk(b"abcdefg", &mut out).unwrap_err();
        assert_eq!(
            err,
            FramingError::FrameTooLarge {
                limit: 16,
                observed: 17
            }
        );
        // Subsequent pushes after poisoning remain rejected deterministically
        assert!(splitter.push_chunk(b"ok\0", &mut out).is_err());
    }

    #[test]
    fn envelope_classifier_distinguishes_top_level_vs_nested_and_escaped_fields() {
        // Command response (top-level id after params) -> MustParse
        assert_eq!(
            classify_envelope(br#"{"result":{"value":"ok"},"id":42}"#),
            EnvelopeClass::MustParse
        );
        // Error response -> MustParse
        assert_eq!(
            classify_envelope(br#"{"error":{"code":-32000,"message":"oops"}}"#),
            EnvelopeClass::MustParse
        );
        // Kernel whitelisted domain -> MustParse
        assert_eq!(
            classify_envelope(br#"{"method":"Network.responseReceived","params":{"id":9}}"#),
            EnvelopeClass::MustParse
        );
        // Unsubscribed noise domain with nested "id" and escaped quotes -> SkipNoise
        assert_eq!(
            classify_envelope(
                br#"{"method":"Overlay.inspectModeCanceled","params":{"id":7,"raw":"{\"id\":1,\"method\":\"Page.load\"}"}}"#
            ),
            EnvelopeClass::SkipNoise
        );
        // Noise domain if top-level ALSO has "id" -> MustParse!
        assert_eq!(
            classify_envelope(br#"{"method":"Overlay.enable","params":{},"id":3}"#),
            EnvelopeClass::MustParse
        );
        // Malformed/truncated JSON -> conservative MustParse fallback
        assert_eq!(
            classify_envelope(br#"{"method":"Overlay.x","params":"#),
            EnvelopeClass::MustParse
        );
    }
}
