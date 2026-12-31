import { dlopen, FFIType, ptr, suffix } from "bun:ffi";
import { existsSync } from "node:fs";
import { Socket } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  decodeCompletionHeader,
  decodeLargeBlobRef,
  encodeJsonPayload,
  encodeRequestFrame,
  FrameKind,
  HDR_FLAG_CHUNKED_LARGE_REQ,
  HDR_FLAG_TRANSPORT_CONTROL,
  HEADER_LEN,
  MAX_CHUNKED_REQ_BYTES,
  Opcode,
  type OpcodeValue,
  StorageMode,
  TransportControl,
  WireStatus,
} from "./protocol";

const ERR_BACKPRESSURE = -2;
const ERR_SHORT_BUF = -7;
const ERR_INSUFFICIENT_RESOURCES = -10n;
const ISIZE_MIN_64 = -9223372036854775808n;
const LARGE_UPLOAD_THRESHOLD_BYTES = 8 * 1024 * 1024;
const UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024;

export class PlayweftWireError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = status === WireStatus.AssertFail ? "PlayweftAssertionError" : "PlayweftWireError";
    this.status = status;
  }
}

export function resolveNativeLibPath(): string {
  if (process.env.PLAYWEFT_NATIVE_LIB && existsSync(process.env.PLAYWEFT_NATIVE_LIB)) {
    return process.env.PLAYWEFT_NATIVE_LIB;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const libName = `libplayweft.${suffix}`;
  const candidates = [
    resolve(here, "../native", libName),
    resolve(here, "../../../target/release", libName),
    resolve(here, "../../../target/debug", libName),
  ];
  for (const cand of candidates) {
    if (existsSync(cand)) {
      return cand;
    }
  }
  throw new Error(
    `Playweft native library (${libName}) not found. Run 'bun run build:rust' first.`,
  );
}

export function resolveWatchdogBinPath(): string {
  if (process.env.PLAYWEFT_WATCHDOG_BIN && existsSync(process.env.PLAYWEFT_WATCHDOG_BIN)) {
    return process.env.PLAYWEFT_WATCHDOG_BIN;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const binName = process.platform === "win32" ? "playweft-watchdog.exe" : "playweft-watchdog";
  const candidates = [
    resolve(here, "../native", binName),
    resolve(here, "../../../target/release", binName),
    resolve(here, "../../../target/debug", binName),
  ];
  for (const cand of candidates) {
    if (existsSync(cand)) {
      return cand;
    }
  }
  throw new Error(
    `Playweft watchdog binary (${binName}) not found. Run 'bun run build:rust' first.`,
  );
}

type NativeSymbols = ReturnType<typeof loadSymbols>;

function loadSymbols() {
  const libPath = resolveNativeLibPath();
  return dlopen(libPath, {
    pw_engine_init: {
      args: [FFIType.ptr, FFIType.u64],
      returns: FFIType.i64,
    },
    pw_engine_shutdown: {
      args: [FFIType.u64],
      returns: FFIType.i64,
    },
    pw_engine_target_concurrency: {
      args: [FFIType.u64, FFIType.u32, FFIType.u32, FFIType.u32],
      returns: FFIType.i32,
    },
    pw_engine_peak_active_leases: {
      args: [FFIType.u64],
      returns: FFIType.u32,
    },
    pw_port_open: {
      args: [FFIType.u64],
      returns: FFIType.u64,
    },
    pw_port_close: {
      args: [FFIType.u64, FFIType.u64],
      returns: FFIType.i64,
    },
    pw_port_notify_fd: {
      args: [FFIType.u64, FFIType.u64],
      returns: FFIType.i32,
    },
    pw_port_dup_notify_fd: {
      args: [FFIType.u64, FFIType.u64],
      returns: FFIType.i32,
    },
    pw_close_fd: {
      args: [FFIType.i32],
      returns: FFIType.i32,
    },
    pw_submit: {
      args: [FFIType.u64, FFIType.u64, FFIType.ptr, FFIType.u64],
      returns: FFIType.i64,
    },
    pw_drain: {
      args: [FFIType.u64, FFIType.u64, FFIType.ptr, FFIType.u64],
      returns: FFIType.i64,
    },
    pw_take_blob: {
      args: [FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u32, FFIType.ptr, FFIType.u64],
      returns: FFIType.i64,
    },
    pw_encode_diagnostic_jsonl: {
      args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64],
      returns: FFIType.i64,
    },
    pw_encode_diagnostic_yaml: {
      args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64],
      returns: FFIType.i64,
    },
    pw_redact_sensitive: {
      args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64],
      returns: FFIType.i64,
    },
  });
}

let cachedLib: NativeSymbols | null = null;

function getNative(): NativeSymbols {
  if (!cachedLib) {
    cachedLib = loadSymbols();
  }
  return cachedLib;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function encodeDiagnosticJsonlNative(frame: Record<string, unknown>): string {
  const lib = getNative();
  const src = encodeJsonPayload(frame);
  const dst = new Uint8Array(2048);
  const n = Number(
    lib.symbols.pw_encode_diagnostic_jsonl(ptr(src), src.byteLength, ptr(dst), dst.byteLength),
  );
  if (n <= 0) {
    throw new Error(`pw_encode_diagnostic_jsonl failed (${n})`);
  }
  return textDecoder.decode(dst.subarray(0, n));
}

export function encodeDiagnosticYamlNative(frame: Record<string, unknown>): string {
  const lib = getNative();
  const src = encodeJsonPayload(frame);
  const dst = new Uint8Array(2048);
  const n = Number(
    lib.symbols.pw_encode_diagnostic_yaml(ptr(src), src.byteLength, ptr(dst), dst.byteLength),
  );
  if (n <= 0) {
    throw new Error(`pw_encode_diagnostic_yaml failed (${n})`);
  }
  return textDecoder.decode(dst.subarray(0, n));
}

export function redactSensitiveNative(input: string): string {
  if (!input) return input;
  try {
    const lib = getNative();
    const src = textEncoder.encode(input);
    let cap = Math.max(256, src.byteLength * 2 + 64);
    for (let attempt = 0; attempt < 3; attempt++) {
      const dst = new Uint8Array(cap);
      const n = Number(
        lib.symbols.pw_redact_sensitive(ptr(src), src.byteLength, ptr(dst), dst.byteLength),
      );
      if (n >= 0) {
        return textDecoder.decode(dst.subarray(0, n));
      }
      if (n === ERR_SHORT_BUF) {
        cap *= 2;
        continue;
      }
      break;
    }
  } catch {
    // Fail-closed on unrecoverable native redactor failure (`R3-P2-06`)
  }
  return "[REDACTED_DIAGNOSTIC_UNAVAILABLE]";
}

export function openWorkerPort(engineId: bigint, defaultTimeoutMs = 30_000): PortClient {
  const handle = BigInt(getNative().symbols.pw_port_open(engineId));
  if (handle === 0n) {
    throw new Error("Failed to open Worker FFI PortHandle");
  }
  return new PortClient(engineId, handle, defaultTimeoutMs, () => {});
}

export function closeRawPortHandle(engineId: bigint, portHandle: bigint): void {
  getNative().symbols.pw_port_close(engineId, portHandle);
}

export interface EngineInitOptions {
  headless_executable?: string;
  renderer_limit?: number;
  warm_target?: number;
  default_timeout_ms?: number;
  queue_cap_frames?: number;
  inflight_cap?: number;
  microkernel_source?: string;
  lazy_browser?: boolean;
  cpu_cores?: number;
  total_mem_mb?: number;
  global_workers_cap?: number;
  has_local_server?: boolean;
}

export class NativeEngine {
  readonly engineId: bigint;
  readonly defaultTimeoutMs: number;
  private closed = false;
  private readonly openPorts = new Set<PortClient>();

  constructor(opts: EngineInitOptions = {}) {
    const lib = getNative();
    this.defaultTimeoutMs = opts.default_timeout_ms ?? 30_000;
    const cfgBytes = encodeJsonPayload(opts);
    const id = BigInt(lib.symbols.pw_engine_init(ptr(cfgBytes), cfgBytes.byteLength));
    if (id === ERR_INSUFFICIENT_RESOURCES) {
      throw new Error("InsufficientResourceError: startup CPU, memory, or FD hard cap is 0");
    }
    if (id <= 0n) {
      throw new Error(`Failed to initialize Playweft Rust engine (rc=${id})`);
    }
    this.engineId = id;
  }

  recommendTargetConcurrency(activeTotal: number, completedDelta: number, bunLagUs = 0): number {
    if (this.closed) {
      return 0;
    }
    const rc = Number(
      getNative().symbols.pw_engine_target_concurrency(
        this.engineId,
        Math.max(0, activeTotal) >>> 0,
        Math.max(0, completedDelta) >>> 0,
        Math.max(0, Math.round(bunLagUs)) >>> 0,
      ),
    );
    if (rc === -2) {
      throw new Error("ResourceExhaustedError: scheduler DRAIN exceeded 30s deadline");
    }
    if (rc < 0) {
      return 0;
    }
    return rc;
  }

  peakActiveLeases(): number {
    if (this.closed) {
      return 0;
    }
    return Number(getNative().symbols.pw_engine_peak_active_leases(this.engineId));
  }

  openPort(): PortClient {
    if (this.closed) {
      throw new Error("Playweft engine is closed");
    }
    const lib = getNative();
    const handle = BigInt(lib.symbols.pw_port_open(this.engineId));
    if (handle === 0n) {
      throw new Error("Failed to open FFI PortHandle");
    }
    const port = new PortClient(this.engineId, handle, this.defaultTimeoutMs, () => {
      this.openPorts.delete(port);
    });
    this.openPorts.add(port);
    return port;
  }

  shutdown(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const p of [...this.openPorts]) {
      p.close();
    }
    getNative().symbols.pw_engine_shutdown(this.engineId);
  }
}

interface PendingCall {
  resolve: (res: { targetSeq: number; data: Uint8Array }) => void;
  reject: (err: Error) => void;
}

interface RawRequestSpec {
  hdrFlags?: number;
  opcode: OpcodeValue;
  subcode?: number;
  slotId?: number;
  slotGen?: number;
  timeoutMs?: number;
  payload?: Uint8Array;
}

interface BackpressureEntry {
  reqId: number;
  spec: RawRequestSpec;
  deadlineAtMs: number | null;
  uploadedChunkId?: number;
  onRejected: (err: Error) => void;
}

export type SubscriptionListener = (targetSeq: number, payload: unknown) => void;

export class PortClient {
  readonly engineId: bigint;
  readonly portHandle: bigint;
  readonly defaultTimeoutMs: number;
  private nextReqId = 1;
  private nextChunkId = 1;
  private closed = false;
  private drainBuf = new Uint8Array(16 * 1024);
  private readonly pending = new Map<number, PendingCall>();
  private readonly subs = new Map<number, SubscriptionListener>();
  private readonly controlBackpressureQueue: BackpressureEntry[] = [];
  private readonly backpressureQueue: BackpressureEntry[] = [];
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private backpressureExpiryTimer: ReturnType<typeof setInterval> | null = null;
  private notifySocket: Socket | null = null;
  private readonly onClosedHook: () => void;

  constructor(
    engineId: bigint,
    portHandle: bigint,
    defaultTimeoutMs: number,
    onClosedHook: () => void,
  ) {
    this.engineId = engineId;
    this.portHandle = portHandle;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.onClosedHook = onClosedHook;
    const dupFd = Number(getNative().symbols.pw_port_dup_notify_fd(engineId, portHandle));
    if (dupFd >= 0) {
      let adopted = false;
      try {
        const sock = new Socket({ fd: dupFd, readable: true, writable: false });
        adopted = true;
        const switchToFallbackPolling = () => {
          if (this.notifySocket === sock) {
            this.notifySocket = null;
            try {
              sock.destroy();
            } catch {
              // ignore socket teardown error
            }
            if (!this.closed) {
              this.drainOnce();
              this.ensurePolling();
            }
          }
        };
        sock.on("data", () => this.drainOnce());
        sock.on("error", switchToFallbackPolling);
        sock.on("close", switchToFallbackPolling);
        sock.on("end", switchToFallbackPolling);
        sock.unref();
        this.notifySocket = sock;
      } catch {
        if (!adopted) {
          getNative().symbols.pw_close_fd(dupFd);
        }
      }
    }
  }

  private hasBackpressure(): boolean {
    return this.controlBackpressureQueue.length > 0 || this.backpressureQueue.length > 0;
  }

  private hasActiveWork(): boolean {
    return this.pending.size > 0 || this.subs.size > 0 || this.hasBackpressure();
  }

  private ensurePolling(): void {
    if (this.closed) {
      return;
    }
    if (this.hasBackpressure() && !this.backpressureExpiryTimer) {
      this.backpressureExpiryTimer = setInterval(() => {
        this.evictExpiredBackpressure();
        if (!this.hasBackpressure() && this.backpressureExpiryTimer) {
          clearInterval(this.backpressureExpiryTimer);
          this.backpressureExpiryTimer = null;
        }
      }, 10);
    }
    if (this.notifySocket) {
      if (this.hasActiveWork()) {
        this.notifySocket.ref();
      } else {
        this.notifySocket.unref();
      }
      return;
    }
    if (this.pollTimer || !this.hasActiveWork()) {
      return;
    }
    this.pollTimer = setInterval(() => {
      this.drainOnce();
      this.evictExpiredBackpressure();
      if (!this.hasActiveWork() && this.pollTimer) {
        clearInterval(this.pollTimer);
        this.pollTimer = null;
      }
    }, 1);
  }

  registerSubscription(subId: number, listener: SubscriptionListener): void {
    this.subs.set(subId, listener);
    this.ensurePolling();
  }

  unregisterSubscription(subId: number): void {
    this.subs.delete(subId);
  }

  private abortUploadedChunk(chunkId: number | undefined): void {
    if (chunkId === undefined || this.closed) return;
    const body = new Uint8Array(4);
    new DataView(body.buffer).setUint32(0, chunkId >>> 0, true);
    const frame = encodeRequestFrame({
      hdrFlags: HDR_FLAG_TRANSPORT_CONTROL,
      opcode: TransportControl.UploadChunk as unknown as OpcodeValue,
      subcode: 1,
      reqId: this.allocateReqId(),
      timeoutMs: 1_000,
      payload: body,
    });
    getNative().symbols.pw_submit(this.engineId, this.portHandle, ptr(frame), frame.byteLength);
  }

  cancelRequest(targetReqId: number): void {
    if (this.closed || !this.pending.has(targetReqId)) {
      return;
    }
    for (const q of [this.controlBackpressureQueue, this.backpressureQueue]) {
      for (let i = 0; i < q.length; i++) {
        const entry = q[i]!;
        if (entry.reqId === targetReqId) {
          q.splice(i, 1);
          this.abortUploadedChunk(entry.uploadedChunkId);
          this.pending.delete(targetReqId);
          entry.onRejected(new PlayweftWireError(WireStatus.Cancelled, "cancelled"));
          return;
        }
      }
    }
    const ackReqId = this.allocateReqId();
    const cancelBody = new Uint8Array(4);
    new DataView(cancelBody.buffer).setUint32(0, targetReqId >>> 0, true);
    const frame = encodeRequestFrame({
      opcode: Opcode.OpCancel,
      subcode: 1,
      reqId: ackReqId,
      timeoutMs: 1_000,
      payload: cancelBody,
    });
    getNative().symbols.pw_submit(this.engineId, this.portHandle, ptr(frame), frame.byteLength);
    queueMicrotask(() => this.drainOnce());
  }

  private allocateReqId(): number {
    let cand = this.nextReqId++;
    if (this.nextReqId >= 0xffff_fffe) {
      this.nextReqId = 1;
    }
    while (this.pending.has(cand)) {
      cand = this.nextReqId++;
      if (this.nextReqId >= 0xffff_fffe) {
        this.nextReqId = 1;
      }
    }
    return cand;
  }

  private allocateChunkId(): number {
    const id = this.nextChunkId++;
    if (this.nextChunkId >= 0xffff_fffe) {
      this.nextChunkId = 1;
    }
    return id;
  }

  private computeDeadlineAtMs(timeoutMs: number | undefined): number | null {
    if (timeoutMs === 0) {
      return null;
    }
    if (timeoutMs === undefined) {
      return this.defaultTimeoutMs === 0 ? null : performance.now() + this.defaultTimeoutMs;
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new RangeError(`Invalid timeoutMs: ${timeoutMs}`);
    }
    return performance.now() + Math.max(1, Math.ceil(timeoutMs));
  }

  private buildFrameForAttempt(
    spec: RawRequestSpec,
    reqId: number,
    deadlineAtMs: number | null,
  ): Uint8Array | null {
    const payload = spec.payload ?? new Uint8Array(0);
    if (payload.byteLength > MAX_CHUNKED_REQ_BYTES) {
      throw new RangeError(`Payload length ${payload.byteLength} exceeds 256 MiB limit`);
    }
    let effectiveTimeoutMs: number | undefined;
    if (deadlineAtMs === null) {
      effectiveTimeoutMs = 0;
    } else {
      const rem = deadlineAtMs - performance.now();
      if (rem <= 0) {
        return null;
      }
      effectiveTimeoutMs = Math.max(1, Math.ceil(rem));
    }
    return encodeRequestFrame({
      hdrFlags: spec.hdrFlags ?? 0,
      opcode: spec.opcode,
      subcode: spec.subcode,
      reqId,
      slotId: spec.slotId,
      slotGen: spec.slotGen,
      timeoutMs: effectiveTimeoutMs,
      payload,
    });
  }

  private async uploadLargePayloadChunks(
    payload: Uint8Array,
    deadlineAtMs: number | null,
  ): Promise<number> {
    if (payload.byteLength > MAX_CHUNKED_REQ_BYTES) {
      throw new RangeError(`Payload length ${payload.byteLength} exceeds 256 MiB limit`);
    }
    const chunkId = this.allocateChunkId();
    let offset = 0;
    try {
      while (offset < payload.byteLength) {
        let chunkTimeoutMs = 0;
        if (deadlineAtMs !== null) {
          const rem = Math.ceil(deadlineAtMs - performance.now());
          if (rem <= 0) {
            throw new PlayweftWireError(
              WireStatus.Timeout,
              "Large payload upload timed out before completing chunks",
            );
          }
          chunkTimeoutMs = rem;
        }
        const take = Math.min(UPLOAD_CHUNK_BYTES, payload.byteLength - offset);
        const chunkBody = new Uint8Array(4 + take);
        new DataView(chunkBody.buffer).setUint32(0, chunkId >>> 0, true);
        chunkBody.set(payload.subarray(offset, offset + take), 4);
        await this.requestRawInternal(
          {
            hdrFlags: HDR_FLAG_TRANSPORT_CONTROL,
            opcode: TransportControl.UploadChunk as unknown as OpcodeValue,
            subcode: 0,
            timeoutMs: chunkTimeoutMs,
            payload: chunkBody,
          },
          undefined,
          deadlineAtMs,
        );
        offset += take;
      }
      return chunkId;
    } catch (err) {
      this.abortUploadedChunk(chunkId);
      throw err;
    }
  }

  requestJson<T = Record<string, unknown>>(spec: {
    opcode: OpcodeValue;
    subcode?: number;
    slotId?: number;
    slotGen?: number;
    timeoutMs?: number;
    body?: unknown;
  }): Promise<{ targetSeq: number; value: T; reqId: number }> {
    // Establish absolute deadline BEFORE JSON serialization (`R4-P1-07`) so large-body encoding
    // counts against the same end-to-end budget as chunk upload and CDP execution.
    const deadlineAtMs = this.computeDeadlineAtMs(spec.timeoutMs);
    const payload = spec.body !== undefined ? encodeJsonPayload(spec.body) : new Uint8Array(0);
    return this.requestRaw({
      opcode: spec.opcode,
      subcode: spec.subcode,
      slotId: spec.slotId,
      slotGen: spec.slotGen,
      timeoutMs: spec.timeoutMs,
      deadlineAtMs,
      payload,
    }).then(({ targetSeq, data, reqId }) => {
      const value = (data.byteLength > 0 ? JSON.parse(textDecoder.decode(data)) : {}) as T;
      return { targetSeq, value, reqId };
    });
  }

  async requestRaw(
    spec: RawRequestSpec & { deadlineAtMs?: number | null },
  ): Promise<{ targetSeq: number; data: Uint8Array; reqId: number }> {
    if (this.closed) {
      throw new Error("PlayweftPortClosedError: port is closed");
    }
    const rawPayload = spec.payload ?? new Uint8Array(0);
    if (rawPayload.byteLength > MAX_CHUNKED_REQ_BYTES) {
      throw new RangeError(`Payload length ${rawPayload.byteLength} exceeds 256 MiB limit`);
    }
    // Establish the single absolute operation deadline BEFORE chunk upload (`R3-P1-08` & `R4-P1-07`)!
    const deadlineAtMs =
      spec.deadlineAtMs !== undefined
        ? spec.deadlineAtMs
        : this.computeDeadlineAtMs(spec.timeoutMs);
    if (
      rawPayload.byteLength > LARGE_UPLOAD_THRESHOLD_BYTES &&
      ((spec.hdrFlags ?? 0) & HDR_FLAG_TRANSPORT_CONTROL) === 0
    ) {
      const chunkId = await this.uploadLargePayloadChunks(rawPayload, deadlineAtMs);
      const refPayload = new Uint8Array(4);
      new DataView(refPayload.buffer).setUint32(0, chunkId >>> 0, true);
      return this.requestRawInternal(
        {
          ...spec,
          hdrFlags: (spec.hdrFlags ?? 0) | HDR_FLAG_CHUNKED_LARGE_REQ,
          payload: refPayload,
        },
        chunkId,
        deadlineAtMs,
      );
    }
    return this.requestRawInternal(spec, undefined, deadlineAtMs);
  }

  private requestRawInternal(
    spec: RawRequestSpec,
    uploadedChunkId: number | undefined,
    precomputedDeadlineAtMs?: number | null,
  ): Promise<{ targetSeq: number; data: Uint8Array; reqId: number }> {
    if (this.closed) {
      this.abortUploadedChunk(uploadedChunkId);
      return Promise.reject(new Error("PlayweftPortClosedError: port is closed"));
    }
    let deadlineAtMs: number | null;
    try {
      deadlineAtMs =
        precomputedDeadlineAtMs !== undefined
          ? precomputedDeadlineAtMs
          : this.computeDeadlineAtMs(spec.timeoutMs);
    } catch (err) {
      this.abortUploadedChunk(uploadedChunkId);
      return Promise.reject(err);
    }
    const reqId = this.allocateReqId();

    return new Promise((resolve, reject) => {
      this.pending.set(reqId, {
        resolve: ({ targetSeq, data }) => resolve({ targetSeq, data, reqId }),
        reject,
      });
      this.trySubmitOrEnqueue(spec, reqId, deadlineAtMs, uploadedChunkId, reject);
      this.ensurePolling();
      queueMicrotask(() => this.drainOnce());
    });
  }

  private isPriorityControlSpec(spec: RawRequestSpec): boolean {
    return spec.opcode === Opcode.OpRouteDecision || spec.opcode === Opcode.OpCancel;
  }

  private trySubmitOrEnqueue(
    spec: RawRequestSpec,
    reqId: number,
    deadlineAtMs: number | null,
    uploadedChunkId: number | undefined,
    reject: (err: Error) => void,
  ): void {
    let frame: Uint8Array | null;
    try {
      frame = this.buildFrameForAttempt(spec, reqId, deadlineAtMs);
    } catch (err) {
      this.abortUploadedChunk(uploadedChunkId);
      this.pending.delete(reqId);
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    if (frame === null) {
      this.abortUploadedChunk(uploadedChunkId);
      this.pending.delete(reqId);
      reject(new PlayweftWireError(WireStatus.Timeout, "operation timed out before submission"));
      return;
    }
    const lib = getNative();
    const rc = Number(
      lib.symbols.pw_submit(this.engineId, this.portHandle, ptr(frame), frame.byteLength),
    );
    if (rc === 0) {
      return;
    }
    if (rc === ERR_BACKPRESSURE) {
      const targetQueue = this.isPriorityControlSpec(spec)
        ? this.controlBackpressureQueue
        : this.backpressureQueue;
      targetQueue.push({ reqId, spec, deadlineAtMs, uploadedChunkId, onRejected: reject });
      return;
    }
    this.abortUploadedChunk(uploadedChunkId);
    this.pending.delete(reqId);
    reject(new Error(`pw_submit failed with code ${rc}`));
  }

  private evictExpiredBackpressure(): void {
    const now = performance.now();
    for (const q of [this.controlBackpressureQueue, this.backpressureQueue]) {
      let i = 0;
      while (i < q.length) {
        const entry = q[i]!;
        if (entry.deadlineAtMs !== null && now >= entry.deadlineAtMs) {
          q.splice(i, 1);
          this.abortUploadedChunk(entry.uploadedChunkId);
          this.pending.delete(entry.reqId);
          entry.onRejected(
            new PlayweftWireError(
              WireStatus.Timeout,
              "operation timed out while waiting for backpressure credit",
            ),
          );
        } else {
          i += 1;
        }
      }
    }
  }

  private flushSingleQueue(q: BackpressureEntry[]): void {
    const lib = getNative();
    while (q.length > 0 && !this.closed) {
      const head = q[0]!;
      let frame: Uint8Array | null;
      try {
        frame = this.buildFrameForAttempt(head.spec, head.reqId, head.deadlineAtMs);
      } catch (err) {
        q.shift();
        this.abortUploadedChunk(head.uploadedChunkId);
        this.pending.delete(head.reqId);
        head.onRejected(err instanceof Error ? err : new Error(String(err)));
        continue;
      }
      if (frame === null) {
        q.shift();
        this.abortUploadedChunk(head.uploadedChunkId);
        this.pending.delete(head.reqId);
        head.onRejected(
          new PlayweftWireError(
            WireStatus.Timeout,
            "operation timed out while waiting for backpressure credit",
          ),
        );
        continue;
      }
      const rc = Number(
        lib.symbols.pw_submit(this.engineId, this.portHandle, ptr(frame), frame.byteLength),
      );
      if (rc === 0) {
        q.shift();
      } else if (rc === ERR_BACKPRESSURE) {
        break;
      } else {
        q.shift();
        this.abortUploadedChunk(head.uploadedChunkId);
        this.pending.delete(head.reqId);
        head.onRejected(new Error(`pw_submit retry failed (${rc})`));
      }
    }
  }

  private flushBackpressureQueue(): void {
    this.evictExpiredBackpressure();
    // Always flush priority route-control decisions BEFORE ordinary data submissions (`R2-P1-02`)!
    this.flushSingleQueue(this.controlBackpressureQueue);
    this.flushSingleQueue(this.backpressureQueue);
  }

  drainOnce(): void {
    if (this.closed) {
      return;
    }
    const lib = getNative();
    while (!this.closed) {
      const rawRc = BigInt(
        lib.symbols.pw_drain(
          this.engineId,
          this.portHandle,
          ptr(this.drainBuf),
          this.drainBuf.byteLength,
        ),
      );
      // Priority check `isize::MIN` BEFORE unary negation (`docs/02` §2.2.3)!
      if (rawRc === ISIZE_MIN_64) {
        this.close();
        return;
      }
      if (rawRc === 0n) {
        return;
      }
      if (rawRc < 0n) {
        const needed = Number(-rawRc);
        this.drainBuf = new Uint8Array(Math.max(needed, this.drainBuf.byteLength * 2));
        continue;
      }

      const bytesRead = Number(rawRc);
      let offset = 0;
      let sawWriteCredit = false;
      while (offset < bytesRead) {
        const hdr = decodeCompletionHeader(this.drainBuf, offset);
        const bodyStart = offset + HEADER_LEN;
        const bodyEnd = bodyStart + hdr.wireLen;

        if (hdr.frameKind === FrameKind.WriteCredit) {
          sawWriteCredit = true;
          offset = bodyEnd;
          continue;
        }

        let payload: Uint8Array;
        if (hdr.storageMode === StorageMode.LargeBlobRef) {
          const bref = decodeLargeBlobRef(this.drainBuf, bodyStart);
          payload = new Uint8Array(bref.logicalLen);
          const taken = Number(
            lib.symbols.pw_take_blob(
              this.engineId,
              this.portHandle,
              bref.blobId,
              bref.blobGen,
              ptr(payload),
              payload.byteLength,
            ),
          );
          if (taken < 0) {
            payload = encodeJsonPayload({ error: `ERR_BLOB_GONE (${taken})` });
          }
        } else {
          payload = this.drainBuf.slice(bodyStart, bodyEnd);
        }

        if (hdr.frameKind === FrameKind.CommandResult) {
          const waiter = this.pending.get(hdr.reqId);
          if (waiter) {
            this.pending.delete(hdr.reqId);
            if (hdr.status === WireStatus.Ok) {
              waiter.resolve({ targetSeq: hdr.targetSeq, data: payload });
            } else {
              let msg = `Wire error (status=${hdr.status})`;
              try {
                const parsed = JSON.parse(textDecoder.decode(payload)) as { error?: string };
                if (parsed.error) {
                  msg = parsed.error;
                }
              } catch {
                // keep default message
              }
              waiter.reject(new PlayweftWireError(hdr.status, msg));
            }
          }
        } else if (hdr.frameKind === FrameKind.SubscriptionEvent) {
          const listener = this.subs.get(hdr.reqId);
          if (listener) {
            try {
              const ev = JSON.parse(textDecoder.decode(payload)) as unknown;
              listener(hdr.targetSeq, ev);
            } catch {
              // ignore malformed event payload
            }
          }
        }

        offset = bodyEnd;
      }

      if (sawWriteCredit) {
        this.flushBackpressureQueue();
      }
      if (this.notifySocket && !this.hasActiveWork()) {
        this.notifySocket.unref();
      }
    }
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.backpressureExpiryTimer) {
      clearInterval(this.backpressureExpiryTimer);
      this.backpressureExpiryTimer = null;
    }
    if (this.notifySocket) {
      const sock = this.notifySocket;
      this.notifySocket = null;
      try {
        sock.destroy();
      } catch {
        // ignore socket close error
      }
    }
    getNative().symbols.pw_port_close(this.engineId, this.portHandle);
    const err = new Error("PlayweftPortClosedError: port closed");
    for (const waiter of this.pending.values()) {
      waiter.reject(err);
    }
    this.pending.clear();
    this.subs.clear();
    this.backpressureQueue.length = 0;
    this.onClosedHook();
  }
}
