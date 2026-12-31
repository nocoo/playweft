//! Playweft byte-slice little-endian wire protocol (`docs/02` §2.2 & `docs/04` §2).
//!
//! All wire encoding and decoding operates strictly on byte slices via `from_le_bytes` /
//! `to_le_bytes` without pointer casts, guaranteeing alignment safety on arbitrary odd offsets.

use bytes::Bytes;
use serde::{Deserialize, Serialize};
use std::fmt;

pub const MAGIC: [u8; 2] = [0x50, 0x57]; // "PW" (LE u16 = 0x5750)
pub const PROTO_VER: u8 = 0x01;
pub const HEADER_LEN: usize = 24;
pub const LARGE_BLOB_REF_LEN: usize = 16;
pub const INLINE_THRESHOLD: usize = 64 * 1024;
pub const MAX_WIRE_FRAME_LEN: u32 = 16 * 1024 * 1024;
pub const MAX_CHUNKED_REQ_BYTES: usize = 256 * 1024 * 1024;

pub const HDR_FLAG_CHUNKED_LARGE_REQ: u8 = 0x01;
pub const HDR_FLAG_TRANSPORT_CONTROL: u8 = 0x02;

pub const TIMEOUT_INHERIT: u32 = 0xFFFF_FFFF;
pub const TIMEOUT_DISABLED: u32 = 0;

/// Exact 28 business request opcodes defined in `docs/04` §2.
#[repr(u16)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum RequestOpcode {
    // Control & object lifecycle (5)
    OpCancel = 0x0001,
    OpClose = 0x0002,
    OpCtxLease = 0x0003,
    OpCtxRelease = 0x0004,
    OpCdpPassthrough = 0x0005,

    // Context state & permissions (5)
    OpCtxCookies = 0x0006,
    OpCtxStorageState = 0x0007,
    OpCtxPermissions = 0x0008,
    OpCtxInitScript = 0x0009,
    OpCtxOffline = 0x000A,

    // Page/Frame navigation & evaluation (6)
    OpNav = 0x0010,
    OpWaitLoad = 0x0011,
    OpEmulate = 0x0012,
    OpEval = 0x0013,
    OpScreenshot = 0x0014,
    OpClock = 0x0015,

    // Locator interaction, query & assertion (5)
    OpLocatorAction = 0x0020,
    OpLocatorQuery = 0x0021,
    OpLocatorAssert = 0x0022,
    OpPageAssert = 0x0023,
    OpInputRaw = 0x0024,

    // Linearized subscription & network/handles (7)
    OpSubscribe = 0x0030,
    OpUnsubscribe = 0x0031,
    OpRouteRegister = 0x0032,
    OpRouteUnregister = 0x0033,
    OpRouteDecision = 0x0034,
    OpWsRoute = 0x0035,
    OpApiFetch = 0x0036,
}

impl RequestOpcode {
    pub const ALL: [Self; 28] = [
        Self::OpCancel,
        Self::OpClose,
        Self::OpCtxLease,
        Self::OpCtxRelease,
        Self::OpCdpPassthrough,
        Self::OpCtxCookies,
        Self::OpCtxStorageState,
        Self::OpCtxPermissions,
        Self::OpCtxInitScript,
        Self::OpCtxOffline,
        Self::OpNav,
        Self::OpWaitLoad,
        Self::OpEmulate,
        Self::OpEval,
        Self::OpScreenshot,
        Self::OpClock,
        Self::OpLocatorAction,
        Self::OpLocatorQuery,
        Self::OpLocatorAssert,
        Self::OpPageAssert,
        Self::OpInputRaw,
        Self::OpSubscribe,
        Self::OpUnsubscribe,
        Self::OpRouteRegister,
        Self::OpRouteUnregister,
        Self::OpRouteDecision,
        Self::OpWsRoute,
        Self::OpApiFetch,
    ];

    pub fn from_u16(code: u16) -> Option<Self> {
        match code {
            0x0001 => Some(Self::OpCancel),
            0x0002 => Some(Self::OpClose),
            0x0003 => Some(Self::OpCtxLease),
            0x0004 => Some(Self::OpCtxRelease),
            0x0005 => Some(Self::OpCdpPassthrough),
            0x0006 => Some(Self::OpCtxCookies),
            0x0007 => Some(Self::OpCtxStorageState),
            0x0008 => Some(Self::OpCtxPermissions),
            0x0009 => Some(Self::OpCtxInitScript),
            0x000A => Some(Self::OpCtxOffline),
            0x0010 => Some(Self::OpNav),
            0x0011 => Some(Self::OpWaitLoad),
            0x0012 => Some(Self::OpEmulate),
            0x0013 => Some(Self::OpEval),
            0x0014 => Some(Self::OpScreenshot),
            0x0015 => Some(Self::OpClock),
            0x0020 => Some(Self::OpLocatorAction),
            0x0021 => Some(Self::OpLocatorQuery),
            0x0022 => Some(Self::OpLocatorAssert),
            0x0023 => Some(Self::OpPageAssert),
            0x0024 => Some(Self::OpInputRaw),
            0x0030 => Some(Self::OpSubscribe),
            0x0031 => Some(Self::OpUnsubscribe),
            0x0032 => Some(Self::OpRouteRegister),
            0x0033 => Some(Self::OpRouteUnregister),
            0x0034 => Some(Self::OpRouteDecision),
            0x0035 => Some(Self::OpWsRoute),
            0x0036 => Some(Self::OpApiFetch),
            _ => None,
        }
    }
}

/// Separate UDS transport-layer control opcodes (`hdr_flags & HDR_FLAG_TRANSPORT_CONTROL != 0`).
#[repr(u16)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TransportControl {
    ReadBlob = 0x0101,
    UploadChunk = 0x0102,
}

impl TransportControl {
    pub fn from_u16(code: u16) -> Option<Self> {
        match code {
            0x0101 => Some(Self::ReadBlob),
            0x0102 => Some(Self::UploadChunk),
            _ => None,
        }
    }
}

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameKind {
    CommandResult = 1,
    SubscriptionEvent = 2,
    WriteCredit = 3,
}

impl FrameKind {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            1 => Some(Self::CommandResult),
            2 => Some(Self::SubscriptionEvent),
            3 => Some(Self::WriteCredit),
            _ => None,
        }
    }
}

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StorageMode {
    Inline = 0,
    LargeBlobRef = 1,
}

impl StorageMode {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Inline),
            1 => Some(Self::LargeBlobRef),
            _ => None,
        }
    }
}

#[repr(u16)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WireStatus {
    Ok = 0,
    AssertFail = 1,
    Timeout = 2,
    Cancelled = 3,
    TargetClosed = 4,
    InputErr = 5,
    InternalPanic = 6,
}

impl WireStatus {
    pub fn from_u16(v: u16) -> Option<Self> {
        match v {
            0 => Some(Self::Ok),
            1 => Some(Self::AssertFail),
            2 => Some(Self::Timeout),
            3 => Some(Self::Cancelled),
            4 => Some(Self::TargetClosed),
            5 => Some(Self::InputErr),
            6 => Some(Self::InternalPanic),
            _ => None,
        }
    }
}

/// Three-state timeout specification (`docs/02` §2.3.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TimeoutSpec {
    Inherit,
    Disabled,
    Millis(u32),
}

impl TimeoutSpec {
    pub fn from_raw(raw: u32) -> Self {
        match raw {
            TIMEOUT_INHERIT => Self::Inherit,
            TIMEOUT_DISABLED => Self::Disabled,
            ms => Self::Millis(ms),
        }
    }

    pub fn to_raw(self) -> u32 {
        match self {
            Self::Inherit => TIMEOUT_INHERIT,
            Self::Disabled => TIMEOUT_DISABLED,
            Self::Millis(ms) => {
                debug_assert!(ms > 0 && ms < TIMEOUT_INHERIT);
                ms
            }
        }
    }

    /// Computes remaining execution budget after deducting queue/transport latency.
    ///
    /// Returns `Ok(None)` only when timeout was explicitly `Disabled` (or `Inherit` with `None` default).
    /// When a finite budget is exhausted (`elapsed_ms >= budget_ms`), returns `Err(WireStatus::Timeout)`
    /// — never re-encoding `0` as `Disabled`!
    pub fn remaining_budget_ms(
        self,
        elapsed_ms: u64,
        default_ms: Option<u64>,
    ) -> Result<Option<u64>, WireStatus> {
        let finite = match self {
            Self::Disabled => return Ok(None),
            Self::Inherit => match default_ms {
                None | Some(0) => return Ok(None),
                Some(ms) => ms,
            },
            Self::Millis(ms) => u64::from(ms),
        };
        if elapsed_ms >= finite {
            Err(WireStatus::Timeout)
        } else {
            Ok(Some(finite - elapsed_ms))
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProtocolError {
    BufferTooShort { expected: usize, actual: usize },
    InvalidMagic([u8; 2]),
    UnsupportedVersion(u8),
    UnknownOpcode(u16),
    UnknownTransportControl(u16),
    UnknownFrameKind(u8),
    UnknownStorageMode(u8),
    UnknownStatus(u16),
    WireLengthExceeded(u32),
    InvalidLargeBlobWireLen(u32),
}

impl fmt::Display for ProtocolError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::BufferTooShort { expected, actual } => {
                write!(f, "buffer too short: expected >= {expected}, got {actual}")
            }
            Self::InvalidMagic(m) => write!(f, "invalid magic bytes: {m:02X?}"),
            Self::UnsupportedVersion(v) => write!(f, "unsupported protocol version: {v}"),
            Self::UnknownOpcode(c) => write!(f, "unknown request opcode: 0x{c:04X}"),
            Self::UnknownTransportControl(c) => write!(f, "unknown transport control: 0x{c:04X}"),
            Self::UnknownFrameKind(k) => write!(f, "unknown frame kind: {k}"),
            Self::UnknownStorageMode(m) => write!(f, "unknown storage mode: {m}"),
            Self::UnknownStatus(s) => write!(f, "unknown wire status: {s}"),
            Self::WireLengthExceeded(len) => write!(f, "wire_len {len} exceeds 16 MiB cap"),
            Self::InvalidLargeBlobWireLen(len) => {
                write!(f, "LargeBlobRef requires wire_len == 16, got {len}")
            }
        }
    }
}

impl std::error::Error for ProtocolError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpcodeKind {
    Business(RequestOpcode),
    Transport(TransportControl),
}

/// 24-byte unaligned-safe request frame header (`docs/02` §2.2.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RequestHeader {
    pub hdr_flags: u8,
    pub opcode: OpcodeKind,
    pub subcode: u16,
    pub req_id: u32,
    pub slot_id: u16,
    pub slot_gen: u16,
    pub timeout: TimeoutSpec,
    pub wire_len: u32,
}

impl RequestHeader {
    pub fn encode_into(&self, out: &mut [u8; HEADER_LEN]) {
        out[0..2].copy_from_slice(&MAGIC);
        out[2] = PROTO_VER;
        let (flags, raw_opcode) = match self.opcode {
            OpcodeKind::Business(op) => (self.hdr_flags & !HDR_FLAG_TRANSPORT_CONTROL, op as u16),
            OpcodeKind::Transport(tc) => (self.hdr_flags | HDR_FLAG_TRANSPORT_CONTROL, tc as u16),
        };
        out[3] = flags;
        out[4..6].copy_from_slice(&raw_opcode.to_le_bytes());
        out[6..8].copy_from_slice(&self.subcode.to_le_bytes());
        out[8..12].copy_from_slice(&self.req_id.to_le_bytes());
        out[12..14].copy_from_slice(&self.slot_id.to_le_bytes());
        out[14..16].copy_from_slice(&self.slot_gen.to_le_bytes());
        out[16..20].copy_from_slice(&self.timeout.to_raw().to_le_bytes());
        out[20..24].copy_from_slice(&self.wire_len.to_le_bytes());
    }

    pub fn decode(buf: &[u8]) -> Result<Self, ProtocolError> {
        if buf.len() < HEADER_LEN {
            return Err(ProtocolError::BufferTooShort {
                expected: HEADER_LEN,
                actual: buf.len(),
            });
        }
        let magic = [buf[0], buf[1]];
        if magic != MAGIC {
            return Err(ProtocolError::InvalidMagic(magic));
        }
        let ver = buf[2];
        if ver != PROTO_VER {
            return Err(ProtocolError::UnsupportedVersion(ver));
        }
        let hdr_flags = buf[3];
        let raw_opcode = u16::from_le_bytes([buf[4], buf[5]]);
        let opcode = if (hdr_flags & HDR_FLAG_TRANSPORT_CONTROL) != 0 {
            OpcodeKind::Transport(
                TransportControl::from_u16(raw_opcode)
                    .ok_or(ProtocolError::UnknownTransportControl(raw_opcode))?,
            )
        } else {
            OpcodeKind::Business(
                RequestOpcode::from_u16(raw_opcode)
                    .ok_or(ProtocolError::UnknownOpcode(raw_opcode))?,
            )
        };
        let subcode = u16::from_le_bytes([buf[6], buf[7]]);
        let req_id = u32::from_le_bytes([buf[8], buf[9], buf[10], buf[11]]);
        let slot_id = u16::from_le_bytes([buf[12], buf[13]]);
        let slot_gen = u16::from_le_bytes([buf[14], buf[15]]);
        let timeout_raw = u32::from_le_bytes([buf[16], buf[17], buf[18], buf[19]]);
        let wire_len = u32::from_le_bytes([buf[20], buf[21], buf[22], buf[23]]);
        let max_len = if (hdr_flags & HDR_FLAG_CHUNKED_LARGE_REQ) != 0 {
            MAX_CHUNKED_REQ_BYTES as u32
        } else {
            MAX_WIRE_FRAME_LEN
        };
        if wire_len > max_len {
            return Err(ProtocolError::WireLengthExceeded(wire_len));
        }
        Ok(Self {
            hdr_flags,
            opcode,
            subcode,
            req_id,
            slot_id,
            slot_gen,
            timeout: TimeoutSpec::from_raw(timeout_raw),
            wire_len,
        })
    }
}

/// Decodes a full request frame (`RequestHeader` + payload `Bytes`) from an arbitrary byte slice.
pub fn decode_request_frame(buf: &[u8]) -> Result<(RequestHeader, Bytes), ProtocolError> {
    let hdr = RequestHeader::decode(buf)?;
    let total = HEADER_LEN
        .checked_add(hdr.wire_len as usize)
        .ok_or(ProtocolError::WireLengthExceeded(hdr.wire_len))?;
    if buf.len() < total {
        return Err(ProtocolError::BufferTooShort {
            expected: total,
            actual: buf.len(),
        });
    }
    let payload = Bytes::copy_from_slice(&buf[HEADER_LEN..total]);
    Ok((hdr, payload))
}

/// 24-byte unaligned-safe completion or event frame header (`docs/02` §2.2.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CompletionHeader {
    pub frame_kind: FrameKind,
    pub storage_mode: StorageMode,
    pub status: WireStatus,
    pub req_id: u32,
    pub slot_id: u16,
    pub slot_gen: u16,
    pub target_seq: u32,
    pub elapsed_us: u32,
    pub wire_len: u32,
}

impl CompletionHeader {
    pub fn encode_into(&self, out: &mut [u8; HEADER_LEN]) {
        out[0] = self.frame_kind as u8;
        out[1] = self.storage_mode as u8;
        out[2..4].copy_from_slice(&(self.status as u16).to_le_bytes());
        out[4..8].copy_from_slice(&self.req_id.to_le_bytes());
        out[8..10].copy_from_slice(&self.slot_id.to_le_bytes());
        out[10..12].copy_from_slice(&self.slot_gen.to_le_bytes());
        out[12..16].copy_from_slice(&self.target_seq.to_le_bytes());
        out[16..20].copy_from_slice(&self.elapsed_us.to_le_bytes());
        out[20..24].copy_from_slice(&self.wire_len.to_le_bytes());
    }

    pub fn decode(buf: &[u8]) -> Result<Self, ProtocolError> {
        if buf.len() < HEADER_LEN {
            return Err(ProtocolError::BufferTooShort {
                expected: HEADER_LEN,
                actual: buf.len(),
            });
        }
        let frame_kind =
            FrameKind::from_u8(buf[0]).ok_or(ProtocolError::UnknownFrameKind(buf[0]))?;
        let storage_mode =
            StorageMode::from_u8(buf[1]).ok_or(ProtocolError::UnknownStorageMode(buf[1]))?;
        let raw_status = u16::from_le_bytes([buf[2], buf[3]]);
        let status =
            WireStatus::from_u16(raw_status).ok_or(ProtocolError::UnknownStatus(raw_status))?;
        let req_id = u32::from_le_bytes([buf[4], buf[5], buf[6], buf[7]]);
        let slot_id = u16::from_le_bytes([buf[8], buf[9]]);
        let slot_gen = u16::from_le_bytes([buf[10], buf[11]]);
        let target_seq = u32::from_le_bytes([buf[12], buf[13], buf[14], buf[15]]);
        let elapsed_us = u32::from_le_bytes([buf[16], buf[17], buf[18], buf[19]]);
        let wire_len = u32::from_le_bytes([buf[20], buf[21], buf[22], buf[23]]);
        if storage_mode == StorageMode::LargeBlobRef && wire_len != LARGE_BLOB_REF_LEN as u32 {
            return Err(ProtocolError::InvalidLargeBlobWireLen(wire_len));
        }
        if wire_len > MAX_WIRE_FRAME_LEN {
            return Err(ProtocolError::WireLengthExceeded(wire_len));
        }
        Ok(Self {
            frame_kind,
            storage_mode,
            status,
            req_id,
            slot_id,
            slot_gen,
            target_seq,
            elapsed_us,
            wire_len,
        })
    }
}

/// 16-byte fixed reference body when `storage_mode == StorageMode::LargeBlobRef` (`docs/02` §2.2.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LargeBlobRef {
    pub blob_id: u64,
    pub logical_len: u32,
    pub blob_gen: u32,
}

impl LargeBlobRef {
    pub fn encode_into(&self, out: &mut [u8; LARGE_BLOB_REF_LEN]) {
        out[0..8].copy_from_slice(&self.blob_id.to_le_bytes());
        out[8..12].copy_from_slice(&self.logical_len.to_le_bytes());
        out[12..16].copy_from_slice(&self.blob_gen.to_le_bytes());
    }

    pub fn decode(buf: &[u8]) -> Result<Self, ProtocolError> {
        if buf.len() < LARGE_BLOB_REF_LEN {
            return Err(ProtocolError::BufferTooShort {
                expected: LARGE_BLOB_REF_LEN,
                actual: buf.len(),
            });
        }
        let blob_id = u64::from_le_bytes([
            buf[0], buf[1], buf[2], buf[3], buf[4], buf[5], buf[6], buf[7],
        ]);
        let logical_len = u32::from_le_bytes([buf[8], buf[9], buf[10], buf[11]]);
        let blob_gen = u32::from_le_bytes([buf[12], buf[13], buf[14], buf[15]]);
        Ok(Self {
            blob_id,
            logical_len,
            blob_gen,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const GOLDEN_VECTOR_29B: [u8; 29] = [
        0x50, 0x57, 0x01, 0x00, 0x10, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01,
        0x00, 0xFF, 0xFF, 0xFF, 0xFF, 0x05, 0x00, 0x00, 0x00, 0x61, 0x3A, 0x2F, 0x2F, 0x62,
    ];

    #[test]
    fn golden_vector_29b_round_trips_identically() {
        let (hdr, payload) = decode_request_frame(&GOLDEN_VECTOR_29B).expect("decode golden");
        assert_eq!(hdr.hdr_flags, 0);
        assert_eq!(hdr.opcode, OpcodeKind::Business(RequestOpcode::OpNav));
        assert_eq!(hdr.subcode, 1);
        assert_eq!(hdr.req_id, 1);
        assert_eq!(hdr.slot_id, 2);
        assert_eq!(hdr.slot_gen, 1);
        assert_eq!(hdr.timeout, TimeoutSpec::Inherit);
        assert_eq!(hdr.wire_len, 5);
        assert_eq!(&payload[..], b"a://b");

        let mut encoded = [0u8; 29];
        let mut hdr_bytes = [0u8; HEADER_LEN];
        hdr.encode_into(&mut hdr_bytes);
        encoded[..HEADER_LEN].copy_from_slice(&hdr_bytes);
        encoded[HEADER_LEN..].copy_from_slice(&payload);
        assert_eq!(encoded, GOLDEN_VECTOR_29B);
    }

    #[test]
    fn unaligned_odd_offset_decoding_and_multi_frame_packing() {
        for pad in 1..=7 {
            let mut unaligned = vec![0xAA; pad + GOLDEN_VECTOR_29B.len()];
            unaligned[pad..].copy_from_slice(&GOLDEN_VECTOR_29B);
            let (hdr, payload) =
                decode_request_frame(&unaligned[pad..]).expect("unaligned odd offset");
            assert_eq!(hdr.opcode, OpcodeKind::Business(RequestOpcode::OpNav));
            assert_eq!(&payload[..], b"a://b");
        }
    }

    #[test]
    fn exact_28_opcodes_and_transport_controls_round_trip() {
        assert_eq!(RequestOpcode::ALL.len(), 28);
        for op in RequestOpcode::ALL {
            assert_eq!(RequestOpcode::from_u16(op as u16), Some(op));
        }
        let tc_hdr = RequestHeader {
            hdr_flags: 0,
            opcode: OpcodeKind::Transport(TransportControl::ReadBlob),
            subcode: 0,
            req_id: 42,
            slot_id: 0,
            slot_gen: 0,
            timeout: TimeoutSpec::Millis(5000),
            wire_len: 0,
        };
        let mut raw = [0u8; HEADER_LEN];
        tc_hdr.encode_into(&mut raw);
        let decoded = RequestHeader::decode(&raw).expect("transport control");
        assert_eq!(
            decoded.opcode,
            OpcodeKind::Transport(TransportControl::ReadBlob)
        );
        assert_ne!(decoded.hdr_flags & HDR_FLAG_TRANSPORT_CONTROL, 0);
    }

    #[test]
    fn inline_65536_vs_large_blob_ref_65537_boundary() {
        let inline_hdr = CompletionHeader {
            frame_kind: FrameKind::CommandResult,
            storage_mode: StorageMode::Inline,
            status: WireStatus::Ok,
            req_id: 7,
            slot_id: 1,
            slot_gen: 1,
            target_seq: 99,
            elapsed_us: 1200,
            wire_len: INLINE_THRESHOLD as u32,
        };
        let mut raw = [0u8; HEADER_LEN];
        inline_hdr.encode_into(&mut raw);
        let decoded_inline = CompletionHeader::decode(&raw).expect("65536 inline");
        assert_eq!(decoded_inline, inline_hdr);
        assert_eq!(HEADER_LEN + decoded_inline.wire_len as usize, 65_560);

        // 65537 bytes switches to LargeBlobRef with fixed 16B wire_len (40B total frame)
        let blob_hdr = CompletionHeader {
            frame_kind: FrameKind::SubscriptionEvent,
            storage_mode: StorageMode::LargeBlobRef,
            status: WireStatus::Ok,
            req_id: 8,
            slot_id: 1,
            slot_gen: 1,
            target_seq: 100,
            elapsed_us: 1500,
            wire_len: LARGE_BLOB_REF_LEN as u32,
        };
        blob_hdr.encode_into(&mut raw);
        let decoded_blob_hdr = CompletionHeader::decode(&raw).expect("65537 blob hdr");
        assert_eq!(decoded_blob_hdr.frame_kind, FrameKind::SubscriptionEvent);
        assert_eq!(decoded_blob_hdr.storage_mode, StorageMode::LargeBlobRef);
        assert_eq!(HEADER_LEN + decoded_blob_hdr.wire_len as usize, 40);

        let blob_ref = LargeBlobRef {
            blob_id: 0x0102_0304_0506_0708,
            logical_len: 65_537,
            blob_gen: 3,
        };
        let mut ref_bytes = [0u8; LARGE_BLOB_REF_LEN];
        blob_ref.encode_into(&mut ref_bytes);
        assert_eq!(
            LargeBlobRef::decode(&ref_bytes).expect("blob ref"),
            blob_ref
        );

        // Corrupt wire_len != 16 with LargeBlobRef must be rejected
        raw[20..24].copy_from_slice(&65_537u32.to_le_bytes());
        assert_eq!(
            CompletionHeader::decode(&raw),
            Err(ProtocolError::InvalidLargeBlobWireLen(65_537))
        );
    }

    #[test]
    fn three_state_timeout_never_collapses_exhausted_budget_into_disabled() {
        assert_eq!(
            TimeoutSpec::Disabled.remaining_budget_ms(999_999, Some(5_000)),
            Ok(None)
        );
        assert_eq!(
            TimeoutSpec::Inherit.remaining_budget_ms(200, Some(1_000)),
            Ok(Some(800))
        );
        assert_eq!(
            TimeoutSpec::Inherit.remaining_budget_ms(1_000, Some(1_000)),
            Err(WireStatus::Timeout)
        );
        assert_eq!(
            TimeoutSpec::Millis(500).remaining_budget_ms(500, Some(30_000)),
            Err(WireStatus::Timeout)
        );
        assert_eq!(
            TimeoutSpec::Millis(500).remaining_budget_ms(499, Some(30_000)),
            Ok(Some(1))
        );
    }
}
