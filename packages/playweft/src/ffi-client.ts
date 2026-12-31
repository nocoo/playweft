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
  HEADER_LEN,
  MAX_CHUNKED_REQ_BYTES,
  MAX_WIRE_FRAME_LEN,
  Opcode,
  type OpcodeValue,
  StorageMode,
  WireStatus,
} from "./protocol";

const ERR_BACKPRESSURE = -2;
const ERR_SHORT_BUF = -7;
const ISIZE_MIN_64 = -9223372036854775808n;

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
      args: [FFIType.u64, FFIType.u32, FFIType.u32],
      returns: FFIType.i32,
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
  return input;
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
    if (id <= 0n) {
      throw new Error(`Failed to initialize Playweft Rust engine (rc=${id})`);
    }
    this.engineId = id;
  }

  recommendTargetConcurrency(activeTotal: number, completedDelta: number): number {
    if (this.closed) {
      return 1;
    }
    const rc = Number(
      getNative().symbols.pw_engine_target_concurrency(
        this.engineId,
        Math.max(0, activeTotal) >>> 0,
        Math.max(0, completedDelta) >>> 0,
      ),
    );
    return rc > 0 ? rc : 1;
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
  onRejected: (err: Error) => void;
}

export type SubscriptionListener = (targetSeq: number, payload: unknown) => void;

export class PortClient {
  readonly engineId: bigint;
  readonly portHandle: bigint;
  readonly defaultTimeoutMs: number;
  private nextReqId = 1;
  private closed = false;
  private drainBuf = new Uint8Array(16 * 1024);
  private readonly pending = new Map<number, PendingCall>();
  private readonly subs = new Map<number, SubscriptionListener>();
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

  private hasActiveWork(): boolean {
    return this.pending.size > 0 || this.subs.size > 0 || this.backpressureQueue.length > 0;
  }

  private ensurePolling(): void {
    if (this.closed) {
      return;
    }
    if (this.backpressureQueue.length > 0 && !this.backpressureExpiryTimer) {
      this.backpressureExpiryTimer = setInterval(() => {
        this.evictExpiredBackpressure();
        if (this.backpressureQueue.length === 0 && this.backpressureExpiryTimer) {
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

  cancelRequest(targetReqId: number): void {
    if (this.closed || !this.pending.has(targetReqId)) {
      return;
    }
    for (let i = 0; i < this.backpressureQueue.length; i++) {
      const entry = this.backpressureQueue[i]!;
      if (entry.reqId === targetReqId) {
        this.backpressureQueue.splice(i, 1);
        this.pending.delete(targetReqId);
        entry.onRejected(new PlayweftWireError(WireStatus.Cancelled, "cancelled"));
        return;
      }
    }
    const ackReqId = this.allocateReqId();
    const frame = encodeRequestFrame({
      opcode: Opcode.OpCancel,
      reqId: ackReqId,
      timeoutMs: 1_000,
      payload: encodeJsonPayload({ targetReqId }),
    });
    getNative().symbols.pw_submit(this.engineId, this.portHandle, ptr(frame), frame.byteLength);
    queueMicrotask(() => this.drainOnce());
  }

  private allocateReqId(): number {
    const reqId = this.nextReqId++;
    if (this.nextReqId >= 0xffff_fffe) {
      this.nextReqId = 1;
    }
    return reqId;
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
    const hdrFlags =
      payload.byteLength > MAX_WIRE_FRAME_LEN
        ? (spec.hdrFlags ?? 0) | HDR_FLAG_CHUNKED_LARGE_REQ
        : (spec.hdrFlags ?? 0);
    return encodeRequestFrame({
      hdrFlags,
      opcode: spec.opcode,
      subcode: spec.subcode,
      reqId,
      slotId: spec.slotId,
      slotGen: spec.slotGen,
      timeoutMs: effectiveTimeoutMs,
      payload,
    });
  }

  requestJson<T = Record<string, unknown>>(spec: {
    opcode: OpcodeValue;
    subcode?: number;
    slotId?: number;
    slotGen?: number;
    timeoutMs?: number;
    body?: unknown;
  }): Promise<{ targetSeq: number; value: T; reqId: number }> {
    const payload = spec.body !== undefined ? encodeJsonPayload(spec.body) : new Uint8Array(0);
    return this.requestRaw({
      opcode: spec.opcode,
      subcode: spec.subcode,
      slotId: spec.slotId,
      slotGen: spec.slotGen,
      timeoutMs: spec.timeoutMs,
      payload,
    }).then(({ targetSeq, data, reqId }) => {
      const value = (data.byteLength > 0 ? JSON.parse(textDecoder.decode(data)) : {}) as T;
      return { targetSeq, value, reqId };
    });
  }

  requestRaw(
    spec: RawRequestSpec,
  ): Promise<{ targetSeq: number; data: Uint8Array; reqId: number }> {
    if (this.closed) {
      return Promise.reject(new Error("PlayweftPortClosedError: port is closed"));
    }
    let deadlineAtMs: number | null;
    try {
      deadlineAtMs = this.computeDeadlineAtMs(spec.timeoutMs);
    } catch (err) {
      return Promise.reject(err);
    }
    const reqId = this.allocateReqId();

    return new Promise((resolve, reject) => {
      this.pending.set(reqId, {
        resolve: ({ targetSeq, data }) => resolve({ targetSeq, data, reqId }),
        reject,
      });
      this.trySubmitOrEnqueue(spec, reqId, deadlineAtMs, reject);
      this.ensurePolling();
      queueMicrotask(() => this.drainOnce());
    });
  }

  private trySubmitOrEnqueue(
    spec: RawRequestSpec,
    reqId: number,
    deadlineAtMs: number | null,
    reject: (err: Error) => void,
  ): void {
    let frame: Uint8Array | null;
    try {
      frame = this.buildFrameForAttempt(spec, reqId, deadlineAtMs);
    } catch (err) {
      this.pending.delete(reqId);
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    if (frame === null) {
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
      this.backpressureQueue.push({ reqId, spec, deadlineAtMs, onRejected: reject });
      return;
    }
    this.pending.delete(reqId);
    reject(new Error(`pw_submit failed with code ${rc}`));
  }

  private evictExpiredBackpressure(): void {
    if (this.backpressureQueue.length === 0) {
      return;
    }
    const now = performance.now();
    let i = 0;
    while (i < this.backpressureQueue.length) {
      const entry = this.backpressureQueue[i]!;
      if (entry.deadlineAtMs !== null && now >= entry.deadlineAtMs) {
        this.backpressureQueue.splice(i, 1);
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

  private flushBackpressureQueue(): void {
    const lib = getNative();
    this.evictExpiredBackpressure();
    while (this.backpressureQueue.length > 0 && !this.closed) {
      const head = this.backpressureQueue[0]!;
      let frame: Uint8Array | null;
      try {
        frame = this.buildFrameForAttempt(head.spec, head.reqId, head.deadlineAtMs);
      } catch (err) {
        this.backpressureQueue.shift();
        this.pending.delete(head.reqId);
        head.onRejected(err instanceof Error ? err : new Error(String(err)));
        continue;
      }
      if (frame === null) {
        this.backpressureQueue.shift();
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
        this.backpressureQueue.shift();
      } else if (rc === ERR_BACKPRESSURE) {
        break;
      } else {
        this.backpressureQueue.shift();
        this.pending.delete(head.reqId);
        head.onRejected(new Error(`pw_submit retry failed (${rc})`));
      }
    }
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
