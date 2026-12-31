export const MAGIC_0 = 0x50; // 'P'
export const MAGIC_1 = 0x57; // 'W'
export const PROTO_VER = 0x01;
export const HEADER_LEN = 24;
export const LARGE_BLOB_REF_LEN = 16;
export const MAX_WIRE_FRAME_LEN = 16 * 1024 * 1024;
export const MAX_CHUNKED_REQ_BYTES = 256 * 1024 * 1024;

export const HDR_FLAG_CHUNKED_LARGE_REQ = 0x01;
export const HDR_FLAG_TRANSPORT_CONTROL = 0x02;

export const TIMEOUT_INHERIT = 0xffff_ffff;
export const TIMEOUT_DISABLED = 0;

export const TransportControl = {
  ReadBlob: 0x0101,
  UploadChunk: 0x0102,
} as const;

export const Opcode = {
  OpCancel: 0x0001,
  OpClose: 0x0002,
  OpCtxLease: 0x0003,
  OpCtxRelease: 0x0004,
  OpCdpPassthrough: 0x0005,
  OpCtxCookies: 0x0006,
  OpCtxStorageState: 0x0007,
  OpCtxPermissions: 0x0008,
  OpCtxInitScript: 0x0009,
  OpCtxOffline: 0x000a,
  OpNav: 0x0010,
  OpWaitLoad: 0x0011,
  OpEmulate: 0x0012,
  OpEval: 0x0013,
  OpScreenshot: 0x0014,
  OpClock: 0x0015,
  OpLocatorAction: 0x0020,
  OpLocatorQuery: 0x0021,
  OpLocatorAssert: 0x0022,
  OpPageAssert: 0x0023,
  OpInputRaw: 0x0024,
  OpSubscribe: 0x0030,
  OpUnsubscribe: 0x0031,
  OpRouteRegister: 0x0032,
  OpRouteUnregister: 0x0033,
  OpRouteDecision: 0x0034,
  OpWsRoute: 0x0035,
  OpApiFetch: 0x0036,
} as const;

export type OpcodeValue = (typeof Opcode)[keyof typeof Opcode];

export const FrameKind = {
  CommandResult: 1,
  SubscriptionEvent: 2,
  WriteCredit: 3,
} as const;

export const StorageMode = {
  Inline: 0,
  LargeBlobRef: 1,
} as const;

export const WireStatus = {
  Ok: 0,
  AssertFail: 1,
  Timeout: 2,
  Cancelled: 3,
  TargetClosed: 4,
  InputErr: 5,
  InternalPanic: 6,
} as const;

export interface RequestFrameSpec {
  hdrFlags?: number;
  opcode: OpcodeValue;
  subcode?: number;
  reqId: number;
  slotId?: number;
  slotGen?: number;
  timeoutMs?: number; // undefined -> TIMEOUT_INHERIT, 0 -> TIMEOUT_DISABLED, >0 -> ms
  payload?: Uint8Array;
}

export interface DecodedCompletionHeader {
  frameKind: number;
  storageMode: number;
  status: number;
  reqId: number;
  slotId: number;
  slotGen: number;
  targetSeq: number;
  elapsedUs: number;
  wireLen: number;
}

export interface DecodedLargeBlobRef {
  blobId: bigint;
  logicalLen: number;
  blobGen: number;
}

const textEncoder = new TextEncoder();

export function encodeJsonPayload(value: unknown): Uint8Array {
  return textEncoder.encode(JSON.stringify(value));
}

export function normalizeTimeoutRaw(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined) {
    return TIMEOUT_INHERIT;
  }
  if (timeoutMs === 0) {
    return TIMEOUT_DISABLED;
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new RangeError(`Invalid negative or non-finite timeoutMs: ${timeoutMs}`);
  }
  return Math.min(Math.max(1, Math.ceil(timeoutMs)), 0xffff_fffe) >>> 0;
}

export function encodeRequestFrame(spec: RequestFrameSpec): Uint8Array {
  const payload = spec.payload ?? new Uint8Array(0);
  const out = new Uint8Array(HEADER_LEN + payload.byteLength);
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out[0] = MAGIC_0;
  out[1] = MAGIC_1;
  out[2] = PROTO_VER;
  out[3] = spec.hdrFlags ?? 0;
  dv.setUint16(4, spec.opcode, true);
  dv.setUint16(6, spec.subcode ?? 0, true);
  dv.setUint32(8, spec.reqId >>> 0, true);
  dv.setUint16(12, spec.slotId ?? 0, true);
  dv.setUint16(14, spec.slotGen ?? 0, true);
  dv.setUint32(16, normalizeTimeoutRaw(spec.timeoutMs), true);
  dv.setUint32(20, payload.byteLength >>> 0, true);
  if (payload.byteLength > 0) {
    out.set(payload, HEADER_LEN);
  }
  return out;
}

export function decodeCompletionHeader(buf: Uint8Array, offset = 0): DecodedCompletionHeader {
  if (buf.byteLength - offset < HEADER_LEN) {
    throw new RangeError(`Completion header requires 24 bytes, got ${buf.byteLength - offset}`);
  }
  const dv = new DataView(buf.buffer, buf.byteOffset + offset, HEADER_LEN);
  const frameKind = dv.getUint8(0);
  const storageMode = dv.getUint8(1);
  const status = dv.getUint16(2, true);
  const reqId = dv.getUint32(4, true);
  const slotId = dv.getUint16(8, true);
  const slotGen = dv.getUint16(10, true);
  const targetSeq = dv.getUint32(12, true);
  const elapsedUs = dv.getUint32(16, true);
  const wireLen = dv.getUint32(20, true);
  if (storageMode === StorageMode.LargeBlobRef && wireLen !== LARGE_BLOB_REF_LEN) {
    throw new Error(`Invalid LargeBlobRef wireLen ${wireLen}`);
  }
  return {
    frameKind,
    storageMode,
    status,
    reqId,
    slotId,
    slotGen,
    targetSeq,
    elapsedUs,
    wireLen,
  };
}

export function decodeLargeBlobRef(buf: Uint8Array, offset = 0): DecodedLargeBlobRef {
  if (buf.byteLength - offset < LARGE_BLOB_REF_LEN) {
    throw new RangeError(`LargeBlobRef requires 16 bytes, got ${buf.byteLength - offset}`);
  }
  const dv = new DataView(buf.buffer, buf.byteOffset + offset, LARGE_BLOB_REF_LEN);
  return {
    blobId: dv.getBigUint64(0, true),
    logicalLen: dv.getUint32(8, true),
    blobGen: dv.getUint32(12, true),
  };
}
