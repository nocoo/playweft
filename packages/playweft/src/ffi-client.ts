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
  HEADER_LEN,
  type OpcodeValue,
  StorageMode,
  WireStatus,
} from "./protocol";

const ERR_BACKPRESSURE = -2;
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
  });
}

let cachedLib: NativeSymbols | null = null;

function getNative(): NativeSymbols {
  if (!cachedLib) {
    cachedLib = loadSymbols();
  }
  return cachedLib;
}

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

export interface EngineInitOptions {
  headless_executable?: string;
  renderer_limit?: number;
  warm_target?: number;
  default_timeout_ms?: number;
  queue_cap_frames?: number;
  inflight_cap?: number;
  microkernel_source?: string;
  lazy_browser?: boolean;
}

export class NativeEngine {
  readonly engineId: bigint;
  private closed = false;
  private readonly openPorts = new Set<PortClient>();

  constructor(opts: EngineInitOptions = {}) {
    const lib = getNative();
    const cfgBytes = encodeJsonPayload(opts);
    const id = BigInt(lib.symbols.pw_engine_init(ptr(cfgBytes), cfgBytes.byteLength));
    if (id <= 0n) {
      throw new Error(`Failed to initialize Playweft Rust engine (rc=${id})`);
    }
    this.engineId = id;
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
    const port = new PortClient(this.engineId, handle, () => {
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

interface BackpressureEntry {
  frame: Uint8Array;
  onRejected: (err: Error) => void;
}

export type SubscriptionListener = (targetSeq: number, payload: unknown) => void;

export class PortClient {
  readonly engineId: bigint;
  readonly portHandle: bigint;
  private nextReqId = 1;
  private closed = false;
  private drainBuf = new Uint8Array(128 * 1024);
  private readonly pending = new Map<number, PendingCall>();
  private readonly subs = new Map<number, SubscriptionListener>();
  private readonly backpressureQueue: BackpressureEntry[] = [];
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private notifySocket: Socket | null = null;
  private readonly onClosedHook: () => void;

  constructor(engineId: bigint, portHandle: bigint, onClosedHook: () => void) {
    this.engineId = engineId;
    this.portHandle = portHandle;
    this.onClosedHook = onClosedHook;
    const dupFd = Number(getNative().symbols.pw_port_dup_notify_fd(engineId, portHandle));
    if (dupFd >= 0) {
      try {
        const sock = new Socket({ fd: dupFd, readable: true, writable: false });
        sock.on("data", () => this.drainOnce());
        sock.on("error", () => {});
        sock.unref();
        this.notifySocket = sock;
      } catch {
        // Fallback to timer polling if fd socket wrapping is unavailable
      }
    }
  }

  private ensurePolling(): void {
    if (this.notifySocket) {
      this.notifySocket.ref();
      if (this.pending.size === 0 && this.subs.size === 0 && this.backpressureQueue.length === 0) {
        this.notifySocket.unref();
      }
      return;
    }
    if (this.pollTimer || this.closed) {
      return;
    }
    this.pollTimer = setInterval(() => {
      this.drainOnce();
      if (this.pending.size === 0 && this.subs.size === 0 && this.backpressureQueue.length === 0) {
        if (this.pollTimer) {
          clearInterval(this.pollTimer);
          this.pollTimer = null;
        }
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

  requestJson<T = Record<string, unknown>>(spec: {
    opcode: OpcodeValue;
    subcode?: number;
    slotId?: number;
    slotGen?: number;
    timeoutMs?: number;
    body?: unknown;
  }): Promise<{ targetSeq: number; value: T }> {
    const payload = spec.body !== undefined ? encodeJsonPayload(spec.body) : new Uint8Array(0);
    return this.requestRaw({
      opcode: spec.opcode,
      subcode: spec.subcode,
      slotId: spec.slotId,
      slotGen: spec.slotGen,
      timeoutMs: spec.timeoutMs,
      payload,
    }).then(({ targetSeq, data }) => {
      const value = (data.byteLength > 0 ? JSON.parse(textDecoder.decode(data)) : {}) as T;
      return { targetSeq, value };
    });
  }

  requestRaw(spec: {
    opcode: OpcodeValue;
    subcode?: number;
    slotId?: number;
    slotGen?: number;
    timeoutMs?: number;
    payload?: Uint8Array;
  }): Promise<{ targetSeq: number; data: Uint8Array }> {
    if (this.closed) {
      return Promise.reject(new Error("PlayweftPortClosedError: port is closed"));
    }
    const reqId = this.nextReqId++;
    if (this.nextReqId >= 0xffff_fffe) {
      this.nextReqId = 1;
    }
    const frame = encodeRequestFrame({
      opcode: spec.opcode,
      subcode: spec.subcode,
      reqId,
      slotId: spec.slotId,
      slotGen: spec.slotGen,
      timeoutMs: spec.timeoutMs,
      payload: spec.payload,
    });

    return new Promise((resolve, reject) => {
      this.pending.set(reqId, { resolve, reject });
      this.trySubmitOrEnqueue(frame, reqId, reject);
      this.ensurePolling();
      queueMicrotask(() => this.drainOnce());
    });
  }

  private trySubmitOrEnqueue(frame: Uint8Array, reqId: number, reject: (err: Error) => void): void {
    const lib = getNative();
    const rc = Number(
      lib.symbols.pw_submit(this.engineId, this.portHandle, ptr(frame), frame.byteLength),
    );
    if (rc === 0) {
      return;
    }
    if (rc === ERR_BACKPRESSURE) {
      this.backpressureQueue.push({ frame, onRejected: reject });
      return;
    }
    this.pending.delete(reqId);
    reject(new Error(`pw_submit failed with code ${rc}`));
  }

  private flushBackpressureQueue(): void {
    const lib = getNative();
    while (this.backpressureQueue.length > 0 && !this.closed) {
      const head = this.backpressureQueue[0]!;
      const rc = Number(
        lib.symbols.pw_submit(
          this.engineId,
          this.portHandle,
          ptr(head.frame),
          head.frame.byteLength,
        ),
      );
      if (rc === 0) {
        this.backpressureQueue.shift();
      } else if (rc === ERR_BACKPRESSURE) {
        break;
      } else {
        this.backpressureQueue.shift();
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
      if (
        this.notifySocket &&
        this.pending.size === 0 &&
        this.subs.size === 0 &&
        this.backpressureQueue.length === 0
      ) {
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
    if (this.notifySocket) {
      this.notifySocket.destroy();
      this.notifySocket = null;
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
