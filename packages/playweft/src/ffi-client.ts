import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { createConnection, Socket } from "node:net";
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

export function resolvePlatformPackageName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  if (platform === "darwin" && arch === "arm64") return "@nocoo/playweft-darwin-arm64";
  if (platform === "darwin" && arch === "x64") return "@nocoo/playweft-darwin-x64";
  if (platform === "linux" && arch === "x64") return "@nocoo/playweft-linux-x64";
  if (platform === "linux" && arch === "arm64") return "@nocoo/playweft-linux-arm64";
  return null;
}

function resolveOptionalPlatformNativeDir(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  const pkgName = resolvePlatformPackageName(platform, arch);
  if (!pkgName) return null;
  try {
    const req = createRequire(import.meta.url);
    const pkgJsonPath = req.resolve(`${pkgName}/package.json`);
    return resolve(dirname(pkgJsonPath), "native");
  } catch {
    return null;
  }
}

export function resolveNativeLibPath(): string {
  if (process.env.PLAYWEFT_NATIVE_LIB && existsSync(process.env.PLAYWEFT_NATIVE_LIB)) {
    return process.env.PLAYWEFT_NATIVE_LIB;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const ext = process.platform === "darwin" ? "dylib" : process.platform === "win32" ? "dll" : "so";
  const libName = `libplayweft.${ext}`;
  const platformNativeDir = resolveOptionalPlatformNativeDir();
  const candidates = [
    ...(platformNativeDir ? [resolve(platformNativeDir, libName)] : []),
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
    `Playweft native library (${libName}) not found. Install the platform binary package (${resolvePlatformPackageName() ?? "unsupported platform"}) or run 'bun run build:rust'.`,
  );
}

export function resolveWatchdogBinPath(): string {
  if (process.env.PLAYWEFT_WATCHDOG_BIN && existsSync(process.env.PLAYWEFT_WATCHDOG_BIN)) {
    return process.env.PLAYWEFT_WATCHDOG_BIN;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const binName = process.platform === "win32" ? "playweft-watchdog.exe" : "playweft-watchdog";
  const platformNativeDir = resolveOptionalPlatformNativeDir();
  const candidates = [
    ...(platformNativeDir ? [resolve(platformNativeDir, binName)] : []),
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
    `Playweft watchdog binary (${binName}) not found. Install the platform binary package (${resolvePlatformPackageName() ?? "unsupported platform"}) or run 'bun run build:rust'.`,
  );
}

export function resolveDaemonBinPath(): string {
  if (process.env.PLAYWEFT_DAEMON_BIN) {
    if (existsSync(process.env.PLAYWEFT_DAEMON_BIN)) {
      return process.env.PLAYWEFT_DAEMON_BIN;
    }
    throw new Error(`PLAYWEFT_DAEMON_BIN does not exist: ${process.env.PLAYWEFT_DAEMON_BIN}`);
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const binName = process.platform === "win32" ? "playweftd.exe" : "playweftd";
  const platformNativeDir = resolveOptionalPlatformNativeDir();
  const candidates = [
    ...(platformNativeDir ? [resolve(platformNativeDir, binName)] : []),
    resolve(here, "../native", binName),
    resolve(here, "../../../target/daemon-release", binName),
    resolve(here, "../../../target/release", binName),
    resolve(here, "../../../target/debug", binName),
  ];
  for (const cand of candidates) {
    if (existsSync(cand)) {
      return cand;
    }
  }
  throw new Error(
    `Playweft daemon binary (${binName}) not found. Install the platform binary package (${resolvePlatformPackageName() ?? "unsupported platform"}) or run 'bun run build:rust'.`,
  );
}

type BunFfiModule = typeof import("bun:ffi");
let cachedBunFfi: BunFfiModule | null = null;

function getBunFfi(): BunFfiModule {
  if (!cachedBunFfi) {
    const req = createRequire(import.meta.url);
    cachedBunFfi = req("bun:ffi") as BunFfiModule;
  }
  return cachedBunFfi;
}

function ffiPtr(view: ArrayBufferView): ReturnType<BunFfiModule["ptr"]> {
  return getBunFfi().ptr(view as Uint8Array);
}

type NativeSymbols = ReturnType<typeof loadSymbols>;

function loadSymbols() {
  const { dlopen, FFIType } = getBunFfi();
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
    lib.symbols.pw_encode_diagnostic_jsonl(
      ffiPtr(src),
      src.byteLength,
      ffiPtr(dst),
      dst.byteLength,
    ),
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
    lib.symbols.pw_encode_diagnostic_yaml(ffiPtr(src), src.byteLength, ffiPtr(dst), dst.byteLength),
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
        lib.symbols.pw_redact_sensitive(ffiPtr(src), src.byteLength, ffiPtr(dst), dst.byteLength),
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

export function openDaemonWorkerPort(
  socketPath: string,
  sessionToken: string,
  defaultTimeoutMs = 30_000,
): Promise<PortClient> {
  return new Promise<PortClient>((resolvePort, rejectPort) => {
    const sock = createConnection(socketPath);
    let settled = false;
    let buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      sock.destroy();
      rejectPort(new Error("Daemon port_open handshake timed out"));
    }, 4_000);

    sock.once("connect", () => {
      sock.write(`${JSON.stringify({ kind: "port_open", session_token: sessionToken })}\n`);
    });

    const onHandshakeData = (chunk: Buffer) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      const nlIdx = buf.indexOf(0x0a);
      if (nlIdx === -1 || settled) return;
      settled = true;
      clearTimeout(timer);
      sock.removeListener("data", onHandshakeData);
      sock.removeAllListeners("error");
      sock.removeAllListeners("close");
      try {
        const parsed = JSON.parse(buf.subarray(0, nlIdx).toString("utf8")) as {
          ok?: boolean;
          port_handle?: string;
          error?: string;
        };
        if (!parsed.ok || !parsed.port_handle) {
          sock.destroy();
          rejectPort(new Error(parsed.error ?? "Daemon port_open rejected"));
          return;
        }
        const rest = buf.subarray(nlIdx + 1);
        const initialBytes = rest.byteLength > 0 ? new Uint8Array(rest) : undefined;
        resolvePort(
          new PortClient(
            0n,
            BigInt(parsed.port_handle),
            defaultTimeoutMs,
            () => {},
            sock,
            initialBytes,
          ),
        );
      } catch (err) {
        sock.destroy();
        rejectPort(err instanceof Error ? err : new Error(String(err)));
      }
    };

    sock.on("data", onHandshakeData);
    sock.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      rejectPort(err);
    });
    sock.once("close", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPort(new Error("Daemon socket closed before port_open completed"));
    });
  });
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
  readonly mode = "ffi" as const;
  readonly daemonPid = null;
  readonly engineId: bigint;
  readonly defaultTimeoutMs: number;
  private closed = false;
  private readonly openPorts = new Set<PortClient>();

  constructor(opts: EngineInitOptions = {}) {
    const lib = getNative();
    this.defaultTimeoutMs = opts.default_timeout_ms ?? 30_000;
    const cfgBytes = encodeJsonPayload(opts);
    const id = BigInt(lib.symbols.pw_engine_init(ffiPtr(cfgBytes), cfgBytes.byteLength));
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

  closePortFromCoordinator(portHandle: bigint): void {
    if (this.closed || portHandle === 0n) return;
    closeRawPortHandle(this.engineId, portHandle);
  }

  async finishAndShutdown(): Promise<number> {
    const peak = this.peakActiveLeases();
    this.shutdown();
    return peak;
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

interface BlobReaderState {
  origFrameKind: number;
  origStatus: number;
  origReqId: number;
  origTargetSeq: number;
  expectedLen: number;
  chunks: Uint8Array[];
  totalBytes: number;
  subQueueSlot?: { ready: boolean; targetSeq: number; payload: Uint8Array | null };
}

interface SubQueueSlot {
  ready: boolean;
  targetSeq: number;
  payload: Uint8Array | null;
}

const UDS_BUSINESS_INFLIGHT_CAP = 64;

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
  private readonly subEventQueues = new Map<number, SubQueueSlot[]>();
  private readonly controlBackpressureQueue: BackpressureEntry[] = [];
  private readonly backpressureQueue: BackpressureEntry[] = [];
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private backpressureExpiryTimer: ReturnType<typeof setInterval> | null = null;
  private notifySocket: Socket | null = null;
  private udsSocket: Socket | null = null;
  private udsSocketWritable = true;
  private udsBusinessInFlight = 0;
  private readonly udsBusinessReqIds = new Set<number>();
  private udsRecvBuf = new Uint8Array(0);
  private readonly blobReaders = new Map<number, BlobReaderState>();
  private readonly onClosedHook: () => void;

  constructor(
    engineId: bigint,
    portHandle: bigint,
    defaultTimeoutMs: number,
    onClosedHook: () => void,
    udsSocket: Socket | null = null,
    initialUdsBytes?: Uint8Array,
  ) {
    this.engineId = engineId;
    this.portHandle = portHandle;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.onClosedHook = onClosedHook;
    if (udsSocket) {
      this.udsSocket = udsSocket;
      udsSocket.on("data", (chunk: Buffer) => this.onUdsData(chunk));
      udsSocket.on("drain", () => {
        this.udsSocketWritable = true;
        this.flushBackpressureQueue();
      });
      udsSocket.on("error", () => this.close());
      udsSocket.on("close", () => this.close());
      udsSocket.unref();
      if (initialUdsBytes && initialUdsBytes.byteLength > 0) {
        this.onUdsData(initialUdsBytes);
      }
      return;
    }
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
    if (this.udsSocket) {
      if (this.hasActiveWork()) {
        this.udsSocket.ref();
      } else {
        this.udsSocket.unref();
      }
      return;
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
    this.subEventQueues.delete(subId);
  }

  private submitRawFrame(frame: Uint8Array, isPriorityControl = true, reqId?: number): number {
    if (this.closed) {
      return -4;
    }
    if (this.udsSocket) {
      if (!isPriorityControl) {
        if (!this.udsSocketWritable || this.udsBusinessInFlight >= UDS_BUSINESS_INFLIGHT_CAP) {
          return ERR_BACKPRESSURE;
        }
        if (reqId !== undefined) {
          this.udsBusinessReqIds.add(reqId);
          this.udsBusinessInFlight = this.udsBusinessReqIds.size;
        }
      }
      const ok = this.udsSocket.write(frame);
      if (!ok) {
        this.udsSocketWritable = false;
      }
      return 0;
    }
    return Number(
      getNative().symbols.pw_submit(
        this.engineId,
        this.portHandle,
        ffiPtr(frame),
        frame.byteLength,
      ),
    );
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
    this.submitRawFrame(frame);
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
    this.submitRawFrame(frame);
    if (!this.udsSocket) {
      queueMicrotask(() => this.drainOnce());
    }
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
      if (!this.udsSocket) {
        queueMicrotask(() => this.drainOnce());
      }
    });
  }

  private isPriorityControlSpec(spec: RawRequestSpec): boolean {
    return (
      ((spec.hdrFlags ?? 0) & HDR_FLAG_TRANSPORT_CONTROL) !== 0 ||
      spec.opcode === Opcode.OpRouteDecision ||
      spec.opcode === Opcode.OpCancel
    );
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
    const isPriority = this.isPriorityControlSpec(spec);
    const rc = this.submitRawFrame(frame, isPriority, reqId);
    if (rc === 0) {
      return;
    }
    if (rc === ERR_BACKPRESSURE) {
      const targetQueue = isPriority ? this.controlBackpressureQueue : this.backpressureQueue;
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
      const isPriority = this.isPriorityControlSpec(head.spec);
      const rc = this.submitRawFrame(frame, isPriority, head.reqId);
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

  private releaseUdsBusinessCredit(reqId: number): boolean {
    if (this.udsBusinessReqIds.delete(reqId)) {
      this.udsBusinessInFlight = this.udsBusinessReqIds.size;
      return true;
    }
    return false;
  }

  private deliverSubscriptionEventNow(subId: number, targetSeq: number, payload: Uint8Array): void {
    const listener = this.subs.get(subId);
    if (!listener) return;
    try {
      listener(targetSeq, JSON.parse(textDecoder.decode(payload)));
    } catch {
      // ignore malformed event payload
    }
  }

  private flushOrderedSubscriptionQueue(subId: number): void {
    const q = this.subEventQueues.get(subId);
    if (!q) return;
    while (q.length > 0 && q[0]!.ready) {
      const head = q.shift()!;
      if (head.payload !== null) {
        this.deliverSubscriptionEventNow(subId, head.targetSeq, head.payload);
      }
    }
    if (q.length === 0) {
      this.subEventQueues.delete(subId);
    }
  }

  private settlePendingResult(
    reqId: number,
    status: number,
    targetSeq: number,
    payload: Uint8Array,
  ) {
    this.releaseUdsBusinessCredit(reqId);
    const waiter = this.pending.get(reqId);
    if (!waiter) return;
    this.pending.delete(reqId);
    if (status === WireStatus.Ok) {
      waiter.resolve({ targetSeq, data: payload });
    } else {
      let msg = `Wire error (status=${status})`;
      try {
        const parsed = JSON.parse(textDecoder.decode(payload)) as { error?: string };
        if (parsed.error) {
          msg = parsed.error;
        }
      } catch {
        // keep default message
      }
      waiter.reject(new PlayweftWireError(status, msg));
    }
  }

  private onUdsData(chunk: Uint8Array): void {
    if (this.closed || chunk.byteLength === 0) return;
    if (this.udsRecvBuf.byteLength === 0) {
      this.udsRecvBuf =
        chunk instanceof Buffer
          ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
          : chunk;
    } else {
      const merged = new Uint8Array(this.udsRecvBuf.byteLength + chunk.byteLength);
      merged.set(this.udsRecvBuf, 0);
      merged.set(chunk, this.udsRecvBuf.byteLength);
      this.udsRecvBuf = merged;
    }

    let offset = 0;
    let sawWriteCredit = false;
    while (this.udsRecvBuf.byteLength - offset >= HEADER_LEN) {
      const hdr = decodeCompletionHeader(this.udsRecvBuf, offset);
      const bodyStart = offset + HEADER_LEN;
      const bodyEnd = bodyStart + hdr.wireLen;
      if (bodyEnd > this.udsRecvBuf.byteLength) {
        break;
      }

      if (hdr.frameKind === FrameKind.WriteCredit) {
        sawWriteCredit = true;
        offset = bodyEnd;
        continue;
      }

      if (hdr.storageMode === StorageMode.LargeBlobRef) {
        if (hdr.wireLen !== 16) {
          if (hdr.frameKind === FrameKind.CommandResult) {
            sawWriteCredit = this.releaseUdsBusinessCredit(hdr.reqId) || sawWriteCredit;
            this.settlePendingResult(
              hdr.reqId,
              WireStatus.InputErr,
              hdr.targetSeq,
              encodeJsonPayload({ error: `Invalid LargeBlobRef wireLen ${hdr.wireLen}` }),
            );
          }
          offset = bodyEnd;
          continue;
        }
        const bref = decodeLargeBlobRef(this.udsRecvBuf, bodyStart);
        const refBytes = this.udsRecvBuf.slice(bodyStart, bodyStart + 16);
        const readReqId = this.allocateReqId();
        let subQueueSlot: SubQueueSlot | undefined;
        if (hdr.frameKind === FrameKind.SubscriptionEvent) {
          subQueueSlot = { ready: false, targetSeq: hdr.targetSeq, payload: null };
          let q = this.subEventQueues.get(hdr.reqId);
          if (!q) {
            q = [];
            this.subEventQueues.set(hdr.reqId, q);
          }
          q.push(subQueueSlot);
        } else if (hdr.frameKind === FrameKind.CommandResult) {
          sawWriteCredit = this.releaseUdsBusinessCredit(hdr.reqId) || sawWriteCredit;
        }
        // Preserve the COMPLETE original envelope (`origFrameKind`, `origStatus`, `expectedLen`)
        // so >64 KiB `AssertFail`/`ScriptException` NEVER becomes `WireStatus.Ok` (`P0-01`)!
        this.blobReaders.set(readReqId, {
          origFrameKind: hdr.frameKind,
          origStatus: hdr.status,
          origReqId: hdr.reqId,
          origTargetSeq: hdr.targetSeq,
          expectedLen: bref.logicalLen,
          chunks: [],
          totalBytes: 0,
          subQueueSlot,
        });
        const readFrame = encodeRequestFrame({
          hdrFlags: HDR_FLAG_TRANSPORT_CONTROL,
          opcode: TransportControl.ReadBlob as unknown as OpcodeValue,
          subcode: 0,
          reqId: readReqId,
          timeoutMs: 30_000,
          payload: refBytes,
        });
        this.submitRawFrame(readFrame, true);
        offset = bodyEnd;
        continue;
      }

      const payload = this.udsRecvBuf.slice(bodyStart, bodyEnd);
      if (hdr.frameKind === FrameKind.CommandResult) {
        const blobState = this.blobReaders.get(hdr.reqId);
        if (blobState) {
          if (hdr.status !== WireStatus.Ok) {
            this.blobReaders.delete(hdr.reqId);
            if (blobState.origFrameKind === FrameKind.SubscriptionEvent) {
              if (blobState.subQueueSlot) {
                blobState.subQueueSlot.ready = true;
                blobState.subQueueSlot.payload = null;
                this.flushOrderedSubscriptionQueue(blobState.origReqId);
              }
            } else {
              this.settlePendingResult(
                blobState.origReqId,
                hdr.status,
                blobState.origTargetSeq,
                payload,
              );
            }
          } else {
            blobState.chunks.push(payload);
            blobState.totalBytes += payload.byteLength;
            if (hdr.targetSeq === 0) {
              this.blobReaders.delete(hdr.reqId);
              if (blobState.totalBytes !== blobState.expectedLen) {
                if (blobState.origFrameKind === FrameKind.SubscriptionEvent) {
                  if (blobState.subQueueSlot) {
                    blobState.subQueueSlot.ready = true;
                    blobState.subQueueSlot.payload = null;
                    this.flushOrderedSubscriptionQueue(blobState.origReqId);
                  }
                } else {
                  this.settlePendingResult(
                    blobState.origReqId,
                    WireStatus.InputErr,
                    blobState.origTargetSeq,
                    encodeJsonPayload({
                      error: `LargeBlobRef length mismatch (expected ${blobState.expectedLen}, received ${blobState.totalBytes})`,
                    }),
                  );
                }
              } else {
                let assembled: Uint8Array;
                if (blobState.chunks.length === 1) {
                  assembled = blobState.chunks[0]!;
                } else {
                  assembled = new Uint8Array(blobState.totalBytes);
                  let pos = 0;
                  for (const c of blobState.chunks) {
                    assembled.set(c, pos);
                    pos += c.byteLength;
                  }
                }
                if (blobState.origFrameKind === FrameKind.SubscriptionEvent) {
                  if (blobState.subQueueSlot) {
                    blobState.subQueueSlot.payload = assembled;
                    blobState.subQueueSlot.ready = true;
                    this.flushOrderedSubscriptionQueue(blobState.origReqId);
                  } else {
                    this.deliverSubscriptionEventNow(
                      blobState.origReqId,
                      blobState.origTargetSeq,
                      assembled,
                    );
                  }
                } else {
                  this.settlePendingResult(
                    blobState.origReqId,
                    blobState.origStatus,
                    blobState.origTargetSeq,
                    assembled,
                  );
                }
              }
            }
          }
        } else {
          sawWriteCredit = this.releaseUdsBusinessCredit(hdr.reqId) || sawWriteCredit;
          this.settlePendingResult(hdr.reqId, hdr.status, hdr.targetSeq, payload);
        }
      } else if (hdr.frameKind === FrameKind.SubscriptionEvent) {
        const q = this.subEventQueues.get(hdr.reqId);
        if (q && q.length > 0) {
          q.push({ ready: true, targetSeq: hdr.targetSeq, payload });
          this.flushOrderedSubscriptionQueue(hdr.reqId);
        } else {
          this.deliverSubscriptionEventNow(hdr.reqId, hdr.targetSeq, payload);
        }
      }
      offset = bodyEnd;
    }

    if (offset >= this.udsRecvBuf.byteLength) {
      this.udsRecvBuf = new Uint8Array(0);
    } else if (offset > 0) {
      this.udsRecvBuf = this.udsRecvBuf.slice(offset);
    }

    if (sawWriteCredit) {
      this.flushBackpressureQueue();
    }
    if (this.udsSocket && !this.hasActiveWork()) {
      this.udsSocket.unref();
    }
  }

  drainOnce(): void {
    if (this.closed || this.udsSocket) {
      return;
    }
    const lib = getNative();
    while (!this.closed) {
      const rawRc = BigInt(
        lib.symbols.pw_drain(
          this.engineId,
          this.portHandle,
          ffiPtr(this.drainBuf),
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
              ffiPtr(payload),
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
    const hadUds = this.udsSocket !== null;
    if (this.udsSocket) {
      const sock = this.udsSocket;
      this.udsSocket = null;
      try {
        sock.destroy();
      } catch {
        // ignore socket close error
      }
    }
    if (!hadUds) {
      getNative().symbols.pw_port_close(this.engineId, this.portHandle);
    }
    this.blobReaders.clear();
    this.subEventQueues.clear();
    this.udsBusinessReqIds.clear();
    this.udsBusinessInFlight = 0;
    const err = new Error("PlayweftPortClosedError: port closed");
    for (const waiter of this.pending.values()) {
      waiter.reject(err);
    }
    this.pending.clear();
    this.subs.clear();
    this.controlBackpressureQueue.length = 0;
    this.backpressureQueue.length = 0;
    this.onClosedHook();
  }
}
