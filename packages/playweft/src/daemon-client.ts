import { spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { resolveDaemonBinPath } from "./ffi-client";
import { EXPECTED_MICROKERNEL_SHA256 } from "./microkernel-hash";

export const PLAYWEFT_ABI_VERSION = 1;
export const PLAYWEFT_DAEMON_VERSION = "0.2.0";
const CONTROL_RPC_TIMEOUT_MS = 3_000;

const DAEMON_BYPASS_ENV_VARS = [
  "PLAYWEFT_MEM_LIMIT_MB",
  "PLAYWEFT_RLIMIT_NOFILE",
  "PLAYWEFT_FORCE_M_RATIO",
  "PLAYWEFT_MAX_RENDERERS",
  "PLAYWEFT_SCHED_TICK_STEP_MS",
  "PLAYWEFT_SCHED_NOW_MS",
  "PLAYWEFT_RECYCLE_CAP",
  "PLAYWEFT_NATIVE_LIB",
] as const;

export interface EngineController {
  readonly mode: "ffi" | "daemon";
  readonly engineId: bigint;
  readonly socketPath?: string;
  readonly sessionToken?: string;
  readonly daemonPid: number | null;
  recommendTargetConcurrency(
    activeTotal: number,
    completedDelta: number,
    bunLagUs?: number,
  ): number;
  closePortFromCoordinator(portHandle: bigint): void;
  finishAndShutdown(): Promise<number>;
}

/**
 * Resolves the effective IANA timezone ID of the client process (`P1-03`),
 * preferring a validated `process.env.TZ` and falling back to the host's
 * `Intl.DateTimeFormat().resolvedOptions().timeZone` so warm `playweftd`
 * browsers never inherit a stale timezone across different CLI environments.
 */
let cachedTzEnvKey: string | null = null;
let cachedEffectiveTz: string | null = null;

export function resolveEffectiveTimezoneId(): string | null {
  const envKey = process.env.TZ ?? "";
  if (cachedTzEnvKey === envKey) {
    return cachedEffectiveTz;
  }
  let resolved: string | null = null;
  const raw = envKey.trim().replace(/^:/, "");
  if (raw) {
    try {
      Intl.DateTimeFormat(undefined, { timeZone: raw });
      resolved = raw;
    } catch {
      // ignore invalid TZ override and fall back to resolved host IANA zone
    }
  }
  if (!resolved) {
    try {
      const hostTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (hostTz) {
        Intl.DateTimeFormat(undefined, { timeZone: hostTz });
        resolved = hostTz;
      }
    } catch {
      // ignore host timezone lookup failure
    }
  }
  cachedTzEnvKey = envKey;
  cachedEffectiveTz = resolved;
  return resolved;
}

export function computeMicrokernelSha256(source: string): string {
  return new Bun.CryptoHasher("sha256").update(source).digest("hex");
}

export function shouldUseDaemon(explicitDisable = false): boolean {
  if (explicitDisable || process.platform === "win32") {
    return false;
  }
  if (process.env.PLAYWEFT_NO_DAEMON === "1") {
    return false;
  }
  for (const key of DAEMON_BYPASS_ENV_VARS) {
    if (process.env[key] !== undefined && process.env[key] !== "") {
      return false;
    }
  }
  return true;
}

export function resolveSecureDaemonDir(): string {
  const euid = typeof process.geteuid === "function" ? process.geteuid() : 0;
  const custom = process.env.PLAYWEFT_DAEMON_DIR?.trim();
  const dir = custom && custom.length > 0 ? custom : `/tmp/playweft-${euid}`;
  const sockPath = join(dir, "daemon.sock");
  if (Buffer.byteLength(sockPath, "utf8") >= 100) {
    throw new Error(`Daemon socket path exceeds sun_path limit: ${sockPath}`);
  }
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Daemon runtime path is not a real directory: ${dir}`);
  }
  if (typeof process.geteuid === "function" && st.uid !== euid) {
    throw new Error(`Daemon runtime directory ${dir} owned by uid ${st.uid} (expected ${euid})`);
  }
  if ((st.mode & 0o077) !== 0) {
    chmodSync(dir, 0o700);
  }
  return dir;
}

export function readRunningDaemonMeta(dir = resolveSecureDaemonDir()): {
  pid: number;
  version: string;
  abi_version: number;
  socket_path: string;
} | null {
  const metaPath = join(dir, "daemon.json");
  if (!existsSync(metaPath)) return null;
  try {
    return JSON.parse(readFileSync(metaPath, "utf8")) as {
      pid: number;
      version: string;
      abi_version: number;
      socket_path: string;
    };
  } catch {
    return null;
  }
}

async function sendOneShotJsonRpc<T = Record<string, unknown>>(
  socketPath: string,
  payload: Record<string, unknown>,
  timeoutMs = 1_500,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const sock = createConnection(socketPath);
    let buf = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      sock.destroy();
      reject(new Error(`Daemon RPC timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const finish = (err?: Error, val?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) reject(err);
      else resolve(val!);
    };

    sock.once("connect", () => {
      sock.write(`${JSON.stringify(payload)}\n`);
    });
    sock.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl !== -1) {
        try {
          finish(undefined, JSON.parse(buf.slice(0, nl)) as T);
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });
    sock.once("error", (err) => finish(err));
    sock.once("close", () => finish(new Error("Daemon connection closed before response")));
  });
}

export async function queryDaemonStatus(): Promise<{
  running: boolean;
  pid?: number;
  version?: string;
  activeRuns?: number;
  phase?: string;
  configFingerprint?: string;
  socketPath: string;
}> {
  const dir = resolveSecureDaemonDir();
  const socketPath = join(dir, "daemon.sock");
  if (!existsSync(socketPath)) {
    return { running: false, socketPath };
  }
  try {
    const res = await sendOneShotJsonRpc<{
      ok?: boolean;
      pid?: number;
      version?: string;
      active_runs?: number;
      phase?: string;
      config_fingerprint?: string;
    }>(socketPath, { kind: "status" }, 800);
    if (res.ok) {
      return {
        running: true,
        pid: res.pid,
        version: res.version,
        activeRuns: res.active_runs ?? 0,
        phase: res.phase,
        configFingerprint: res.config_fingerprint,
        socketPath,
      };
    }
  } catch {
    // treat stale socket as not running
  }
  return { running: false, socketPath };
}

export async function stopRunningDaemon(force = true): Promise<boolean> {
  const dir = resolveSecureDaemonDir();
  const socketPath = join(dir, "daemon.sock");
  if (!existsSync(socketPath)) {
    return false;
  }
  try {
    const res = await sendOneShotJsonRpc<{ ok?: boolean }>(
      socketPath,
      { kind: "shutdown", force },
      1_500,
    );
    if (!res.ok) {
      return false;
    }
    const deadline = performance.now() + 2_000;
    while (existsSync(socketPath) && performance.now() < deadline) {
      await Bun.sleep(15);
    }
    return !existsSync(socketPath);
  } catch {
    return false;
  }
}

function spawnDaemonDetached(): void {
  const bin = resolveDaemonBinPath();
  const child = spawn(bin, [], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.on("error", () => {});
  child.unref();
}

export interface DaemonControlInitParams {
  runId: string;
  rendererLimit: number;
  warmTarget: number;
  defaultTimeoutMs: number;
  microkernelSource?: string;
  microkernelHash?: string;
  loadMicrokernelSource?: () => Promise<string>;
  headlessExecutable?: string;
  globalWorkersCap: number;
  hasLocalServer: boolean;
}

export class DaemonEngineClient implements EngineController {
  readonly mode = "daemon" as const;
  readonly engineId = 0n;
  readonly socketPath: string;
  readonly sessionToken: string;
  readonly daemonPid: number;
  private readonly sock: Socket;
  private cachedCap: number;
  private terminalErr: Error | null = null;
  private gracefulFinishStarted = false;
  private closed = false;
  private recvBuf = "";
  private readonly pendingReplies: Array<{
    resolve: (val: Record<string, unknown>) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  private concurrencyRefreshInFlight = false;

  private constructor(
    sock: Socket,
    socketPath: string,
    sessionToken: string,
    daemonPid: number,
    initialCap: number,
    leftoverBuf: string,
  ) {
    this.sock = sock;
    this.socketPath = socketPath;
    this.sessionToken = sessionToken;
    this.daemonPid = daemonPid;
    this.cachedCap = Math.max(1, initialCap);
    this.recvBuf = leftoverBuf;

    sock.on("data", (chunk: Buffer) => this.onData(chunk.toString("utf8")));
    sock.on("error", (err) =>
      this.failAll(
        new Error(`DaemonDisconnectedError: daemon control socket error: ${err.message}`),
      ),
    );
    sock.on("close", () =>
      this.failAll(
        new Error("DaemonDisconnectedError: daemon control connection closed unexpectedly"),
      ),
    );
    sock.unref();
    if (this.recvBuf.includes("\n")) {
      this.onData("");
    }
  }

  static async connectOrStart(params: DaemonControlInitParams): Promise<DaemonEngineClient> {
    const dir = resolveSecureDaemonDir();
    const socketPath = join(dir, "daemon.sock");
    const headlessExe =
      params.headlessExecutable ?? process.env.PLAYWEFT_CHROMIUM_EXECUTABLE?.trim() ?? "";
    const browsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH?.trim() ?? "";
    const effectiveTz = resolveEffectiveTimezoneId() ?? "default";

    let resolvedMk = params.microkernelSource ?? "";
    const ensureMk = async (): Promise<string> => {
      if (!resolvedMk) {
        resolvedMk = params.loadMicrokernelSource
          ? await params.loadMicrokernelSource()
          : (await import("./injected-microkernel")).MICROKERNEL_SOURCE;
      }
      return resolvedMk;
    };

    const currentMkHash = resolvedMk
      ? computeMicrokernelSha256(resolvedMk)
      : (params.microkernelHash ?? EXPECTED_MICROKERNEL_SHA256);
    const buildFingerprint = (mkHash: string): string =>
      [
        PLAYWEFT_DAEMON_VERSION,
        String(PLAYWEFT_ABI_VERSION),
        mkHash,
        headlessExe || "auto",
        browsersPath || "default-cache",
        effectiveTz,
        String(Math.max(1, params.rendererLimit)),
      ].join("|");

    const tryConnectOnce = (
      mkSource: string,
      mkHash: string,
    ): Promise<
      | { kind: "ok"; client: DaemonEngineClient }
      | { kind: "mismatch" }
      | { kind: "busy"; err: Error }
      | { kind: "need_microkernel" }
      | { kind: "unavailable"; err: Error }
    > =>
      new Promise((resolve) => {
        const sock = createConnection(socketPath);
        let settled = false;
        let buf = "";
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          sock.destroy();
          resolve({ kind: "unavailable", err: new Error("control_init handshake timeout") });
        }, 4_000);

        sock.once("connect", () => {
          const line = JSON.stringify({
            kind: "control_init",
            version: PLAYWEFT_DAEMON_VERSION,
            abi_version: PLAYWEFT_ABI_VERSION,
            run_id: params.runId,
            renderer_limit: params.rendererLimit,
            warm_target: params.warmTarget,
            default_timeout_ms: params.defaultTimeoutMs,
            microkernel_source: mkSource,
            mk_hash: mkHash,
            config_fingerprint: buildFingerprint(mkHash),
            headless_executable: headlessExe || undefined,
            global_workers_cap: params.globalWorkersCap,
            has_local_server: params.hasLocalServer,
          });
          sock.write(`${line}\n`);
        });

        const onData = (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          const nl = buf.indexOf("\n");
          if (nl === -1 || settled) return;
          settled = true;
          clearTimeout(timer);
          sock.removeListener("data", onData);
          sock.removeAllListeners("error");
          sock.removeAllListeners("close");
          const line = buf.slice(0, nl);
          const rest = buf.slice(nl + 1);
          try {
            const parsed = JSON.parse(line) as {
              ok?: boolean;
              code?: string;
              error?: string;
              session_token?: string;
              daemon_pid?: number;
              initial_cap?: number;
            };
            if (!parsed.ok) {
              sock.destroy();
              if (parsed.code === "VERSION_MISMATCH") {
                resolve({ kind: "mismatch" });
              } else if (parsed.code === "DAEMON_BUSY" || parsed.code === "VERSION_MISMATCH_BUSY") {
                resolve({
                  kind: "busy",
                  err: new Error(`${parsed.code}: ${parsed.error ?? "Daemon busy"}`),
                });
              } else if (parsed.code === "NEED_MICROKERNEL") {
                resolve({ kind: "need_microkernel" });
              } else {
                resolve({
                  kind: "unavailable",
                  err: new Error(parsed.error ?? "Daemon rejected control_init"),
                });
              }
              return;
            }
            resolve({
              kind: "ok",
              client: new DaemonEngineClient(
                sock,
                socketPath,
                parsed.session_token ?? "",
                parsed.daemon_pid ?? 0,
                parsed.initial_cap ?? params.globalWorkersCap,
                rest,
              ),
            });
          } catch (err) {
            sock.destroy();
            resolve({
              kind: "unavailable",
              err: err instanceof Error ? err : new Error(String(err)),
            });
          }
        };

        sock.on("data", onData);
        sock.once("error", (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          sock.destroy();
          resolve({ kind: "unavailable", err });
        });
        sock.once("close", () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ kind: "unavailable", err: new Error("socket closed during control_init") });
        });
      });

    if (existsSync(socketPath)) {
      const first = await tryConnectOnce(resolvedMk, currentMkHash);
      if (first.kind === "ok") {
        return first.client;
      }
      if (first.kind === "busy") {
        throw first.err;
      }
      if (first.kind === "need_microkernel") {
        const fullMk = await ensureMk();
        const fullHash = computeMicrokernelSha256(fullMk);
        const withMk = await tryConnectOnce(fullMk, fullHash);
        if (withMk.kind === "ok") {
          return withMk.client;
        }
        if (withMk.kind === "busy") {
          throw withMk.err;
        }
      }
      if (first.kind === "mismatch") {
        // Non-force shutdown (`P1-06`): never terminate an incompatible daemon that owns an active run!
        const stopped = await stopRunningDaemon(false);
        if (!stopped) {
          throw new Error("Incompatible playweftd is currently busy with an active run");
        }
      }
    }

    const coldMk = await ensureMk();
    const coldHash = computeMicrokernelSha256(coldMk);
    spawnDaemonDetached();
    const deadline = performance.now() + 5_000;
    let lastErr = new Error("Failed to connect to playweftd");
    while (performance.now() < deadline) {
      if (existsSync(socketPath)) {
        const res = await tryConnectOnce(coldMk, coldHash);
        if (res.kind === "ok") {
          return res.client;
        }
        if (res.kind === "busy") {
          throw res.err;
        }
        if (res.kind === "unavailable") {
          lastErr = res.err;
        }
      }
      await Bun.sleep(10);
    }
    throw lastErr;
  }

  private onData(str: string): void {
    this.recvBuf += str;
    while (true) {
      const nl = this.recvBuf.indexOf("\n");
      if (nl === -1) break;
      const line = this.recvBuf.slice(0, nl);
      this.recvBuf = this.recvBuf.slice(nl + 1);
      const waiter = this.pendingReplies.shift();
      if (!waiter) continue;
      clearTimeout(waiter.timer);
      try {
        waiter.resolve(JSON.parse(line) as Record<string, unknown>);
      } catch (err) {
        waiter.reject(err instanceof Error ? err : new Error(String(err)));
      }
    }
    if (this.pendingReplies.length === 0 && !this.closed) {
      this.sock.unref();
    }
  }

  private failAll(err: Error): void {
    if (!this.gracefulFinishStarted && !this.terminalErr) {
      this.terminalErr = err;
    }
    this.closed = true;
    while (this.pendingReplies.length > 0) {
      const w = this.pendingReplies.shift();
      if (w) {
        clearTimeout(w.timer);
        w.reject(err);
      }
    }
  }

  private sendCmd(
    cmdObj: Record<string, unknown>,
    timeoutMs = CONTROL_RPC_TIMEOUT_MS,
  ): Promise<Record<string, unknown>> {
    if (this.terminalErr) {
      return Promise.reject(this.terminalErr);
    }
    if (this.closed) {
      return Promise.reject(new Error("DaemonDisconnectedError: daemon control client is closed"));
    }
    return new Promise((resolve, reject) => {
      const entry = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const idx = this.pendingReplies.indexOf(entry);
          if (idx !== -1) {
            this.pendingReplies.splice(idx, 1);
          }
          const err = new Error(
            `DaemonDisconnectedError: control command '${String(cmdObj.cmd ?? "")}' timed out after ${timeoutMs}ms`,
          );
          this.failAll(err);
          try {
            this.sock.destroy();
          } catch {
            // ignore destroy error
          }
          reject(err);
        }, timeoutMs),
      };
      this.pendingReplies.push(entry);
      this.sock.ref();
      this.sock.write(`${JSON.stringify(cmdObj)}\n`);
    });
  }

  recommendTargetConcurrency(activeTotal: number, completedDelta: number, bunLagUs = 0): number {
    if (this.terminalErr) {
      throw this.terminalErr;
    }
    if (this.closed) {
      if (!this.gracefulFinishStarted) {
        throw new Error("DaemonDisconnectedError: daemon control connection closed unexpectedly");
      }
      return 0;
    }
    if (!this.concurrencyRefreshInFlight) {
      this.concurrencyRefreshInFlight = true;
      void this.sendCmd({
        cmd: "target_concurrency",
        active_total: Math.max(0, activeTotal) >>> 0,
        completed_delta: Math.max(0, completedDelta) >>> 0,
        bun_lag_us: Math.max(0, Math.round(bunLagUs)) >>> 0,
      })
        .then((res) => {
          const rc = typeof res.rc === "number" ? res.rc : this.cachedCap;
          if (rc === -2) {
            this.terminalErr = new Error(
              "ResourceExhaustedError: scheduler DRAIN exceeded 30s deadline",
            );
          } else if (rc >= 0) {
            this.cachedCap = rc;
          }
        })
        .catch((err) => {
          if (!this.gracefulFinishStarted && !this.terminalErr) {
            this.terminalErr = err instanceof Error ? err : new Error(String(err));
          }
        })
        .finally(() => {
          this.concurrencyRefreshInFlight = false;
        });
    }
    return this.cachedCap;
  }

  closePortFromCoordinator(portHandle: bigint): void {
    if (this.closed || portHandle === 0n) return;
    void this.sendCmd({
      cmd: "close_port",
      port_handle: portHandle.toString(),
    }).catch(() => {});
  }

  async finishAndShutdown(): Promise<number> {
    this.gracefulFinishStarted = true;
    if (this.closed) return 0;
    let peak = 0;
    try {
      const res = await this.sendCmd({ cmd: "run_finish" }, 2_000);
      if (typeof res.peak_active_leases === "number") {
        peak = res.peak_active_leases;
      }
    } catch {
      // ignore disconnect error during graceful teardown
    } finally {
      this.closed = true;
      try {
        this.sock.destroy();
      } catch {
        // ignore socket teardown error
      }
    }
    return peak;
  }
}
