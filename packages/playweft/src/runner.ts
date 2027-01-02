import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { cpus, totalmem } from "node:os";
import { dirname, extname, relative, resolve, sep } from "node:path";
import type { Writable } from "node:stream";
import { setDefaultExpectTimeout } from "./expect";
import { DaemonEngineClient, type EngineController, shouldUseDaemon } from "./daemon-client";
import {
  encodeDiagnosticJsonlNative,
  encodeDiagnosticYamlNative,
  NativeEngine,
  redactSensitiveNative,
  resolveWatchdogBinPath,
} from "./ffi-client";
import { globToRegExp } from "./glob";
import { type LifecycleCheckpoint, TEARDOWN_TIMEOUT_MS, type WorkUnitMeta } from "./lane-exec";
import { EXPECTED_MICROKERNEL_SHA256 } from "./microkernel-hash";
import { type CollectedTest, collectTestsFromFile, type SuiteNode } from "./test-api";
import type {
  PlaywrightProjectConfig,
  PlaywrightTestConfig,
  UseOptions,
  WebServerConfig,
} from "./types";
import { createWorkerLaneHandler, type LaneRequest, type LaneResponse } from "./worker-lane";

export {
  executeSingleCaseInLane,
  runSuiteAfterAllHooks,
  TEARDOWN_TIMEOUT_MS,
  withBoundedTeardown,
  type WorkerFixtureEntry,
  type WorkerSlot,
  type WorkUnitMeta,
} from "./lane-exec";

export interface RunnerCliOptions {
  configPath?: string;
  projectsFilter?: string[];
  workers?: number | string;
  shard?: { index: number; total: number };
  grep?: RegExp;
  fileFilters?: string[];
  listOnly?: boolean;
  passWithNoTests?: boolean;
  forbidOnly?: boolean;
  fullyParallel?: boolean;
  maxFailures?: number;
  retries?: number;
  timeout?: number;
  noDaemon?: boolean;
  isolateWorkers?: boolean;
  reporter?: "line" | "ai" | "jsonl" | string;
  cwd?: string;
}

export interface RunTestResultRecord {
  project: string;
  file: string;
  titlePath: string[];
  status: "passed" | "failed" | "flaky" | "skipped";
}

export interface RunSummary {
  runId: string;
  passed: number;
  failed: number;
  flaky: number;
  skipped: number;
  durationMs: number;
  peakActiveLeases?: number;
  daemonPid?: number | null;
  requestedTransport?: "daemon" | "ffi";
  actualTransport?: "daemon" | "ffi";
  daemonFallbackReason?: string | null;
  failureFramesPath: string | null;
  failureYamlPath: string | null;
  results?: RunTestResultRecord[];
}

interface WorkUnit extends WorkUnitMeta {
  tests: CollectedTest[];
}

/**
 * Independently terminable Bun `Worker` execution lane (`docs/04` & `R3-P1-07`).
 * On non-cooperative timeout or teardown quarantine, `terminateHard()` kills the JS isolate
 * and closes its native FFI port handle immediately so abandoned promises/timers cannot resume.
 */
class RunCancelledError extends Error {
  constructor() {
    super("Playweft run cancelled");
    this.name = "RunCancelledError";
  }
}

function effectiveCaseTimeout(t: CollectedTest, projectTimeout: number): number {
  let out = projectTimeout;
  for (const s of t.suiteChain) {
    if (s.timeout !== undefined) {
      out = s.timeout;
    }
  }
  return out;
}

const NATIVE_WORKER_CTOR = globalThis.Worker;

class TerminableWorkerLane {
  private engine: EngineController | null;
  private readonly defaultTimeoutMs: number;
  private readonly initProjectIdx: number;
  readonly inProcess: boolean;
  private initSent = false;
  projectIdx: number | null;
  quarantined = false;
  readonly loadedFiles = new Set<string>();
  private readonly registry: Set<TerminableWorkerLane>;
  private readonly worker: Worker | null;
  private readonly inProcessSend: ((msg: LaneRequest) => void) | null;
  private portHandle = 0n;
  private nextReqId = 1;
  private terminated = false;
  private readonly pending = new Map<
    number,
    {
      resolve: (res: LaneResponse) => void;
      reject: (err: Error) => void;
      resetWatchdog?: (caseTimeoutMs: number) => void;
    }
  >();
  private readonly lifecycleByReq = new Map<number, LifecycleCheckpoint>();
  private readonly readyPromise: Promise<void>;
  private readonly exitPromise: Promise<void>;
  private abortReady!: (err: Error) => void;
  private resolveExit!: () => void;

  constructor(
    engine: EngineController | null,
    defaultTimeoutMs: number,
    projectIdx: number,
    registry: Set<TerminableWorkerLane>,
    inProcess = false,
    precollectedFiles?: ReadonlyMap<string, CollectedTest[]>,
  ) {
    this.engine = engine;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.initProjectIdx = projectIdx;
    this.projectIdx = projectIdx;
    this.registry = registry;
    this.inProcess = inProcess;

    // Initialize ALL settlement primitives BEFORE constructing `Worker` or publishing to `registry` (`R7-P1-01`).
    let exitSettled = false;
    this.exitPromise = new Promise<void>((res) => {
      this.resolveExit = () => {
        if (exitSettled) return;
        exitSettled = true;
        this.registry.delete(this);
        res();
      };
    });

    let resolveReady!: () => void;
    let rejectReady!: (err: Error) => void;
    let readySettled = false;
    let readyTimer: ReturnType<typeof setTimeout> | null = null;
    this.readyPromise = new Promise<void>((res, rej) => {
      resolveReady = () => {
        if (readySettled) return;
        readySettled = true;
        if (readyTimer !== null) clearTimeout(readyTimer);
        res();
      };
      rejectReady = (err: Error) => {
        if (readySettled) return;
        readySettled = true;
        if (readyTimer !== null) clearTimeout(readyTimer);
        rej(err);
      };
    });
    // Suppress unhandled rejection if `readyPromise` is aborted before `waitReady()` attaches.
    void this.readyPromise.catch(() => {});
    this.abortReady = rejectReady;

    readyTimer = setTimeout(() => {
      this.quarantined = true;
      this.terminateHard();
      rejectReady(new Error("Worker lane initialization timed out after 10000ms"));
    }, 10_000);

    const failAllPending = (err: Error) => {
      rejectReady(err);
      for (const entry of this.pending.values()) {
        entry.reject(err);
      }
      this.pending.clear();
      this.quarantined = true;
    };

    const handleMsg = (msg: LaneResponse) => {
      if (this.terminated) return;
      if (msg.type === "ready") {
        this.portHandle = BigInt(msg.portHandle);
        resolveReady();
        return;
      }
      if (msg.type === "deadline_update") {
        const entry = this.pending.get(msg.reqId);
        entry?.resetWatchdog?.(msg.timeoutMs);
        return;
      }
      if (msg.type === "lifecycle_update") {
        this.lifecycleByReq.set(msg.reqId, {
          pendingAfterAllSuiteIds: msg.pendingAfterAllSuiteIds,
          pendingAfterEachKeys: msg.pendingAfterEachKeys,
          indeterminateHook: msg.indeterminateHook,
        });
        return;
      }
      if ("reqId" in msg && msg.reqId !== undefined) {
        const entry = this.pending.get(msg.reqId);
        if (entry) {
          this.pending.delete(msg.reqId);
          if (msg.type === "error") {
            entry.reject(new Error(msg.message));
          } else {
            entry.resolve(msg);
          }
        }
        return;
      }
      if (msg.type === "error") {
        failAllPending(new Error(msg.message));
      }
    };

    if (this.inProcess) {
      this.worker = null;
      const handler = createWorkerLaneHandler(
        (resp) => queueMicrotask(() => handleMsg(resp)),
        precollectedFiles,
      );
      this.inProcessSend = (req) => {
        void handler(req);
      };
    } else {
      this.inProcessSend = null;
      let worker: Worker;
      try {
        worker = new Worker(new URL("./worker-lane.ts", import.meta.url).href, { smol: true });
      } catch (err) {
        if (readyTimer !== null) clearTimeout(readyTimer);
        this.terminated = true;
        this.quarantined = true;
        rejectReady(err instanceof Error ? err : new Error(String(err)));
        this.resolveExit();
        throw err;
      }
      this.worker = worker;
      this.worker.onmessage = (event: MessageEvent<LaneResponse>) => handleMsg(event.data);
      this.worker.onerror = (ev) => {
        failAllPending(new Error(ev.message || "Worker lane crashed"));
      };
      this.worker.addEventListener("close", () => {
        if (!this.terminated) {
          failAllPending(new Error("Worker lane exited unexpectedly"));
        }
        this.resolveExit();
      });
    }

    this.registry.add(this);

    if (engine) {
      this.attachEngine(engine);
    }
  }

  private dispatchMessage(msg: LaneRequest): void {
    if (this.inProcessSend) {
      this.inProcessSend(msg);
    } else if (this.worker) {
      this.worker.postMessage(msg);
    }
  }

  attachEngine(engine: EngineController): void {
    if (this.terminated || this.initSent) {
      return;
    }
    this.engine = engine;
    this.initSent = true;
    try {
      const initMsg: LaneRequest = {
        type: "init",
        engineId: engine.engineId.toString(),
        daemonSocketPath: engine.socketPath,
        daemonSessionToken: engine.sessionToken,
        defaultTimeoutMs: this.defaultTimeoutMs,
        projectIdx: this.initProjectIdx,
      };
      this.dispatchMessage(initMsg);
    } catch (err) {
      this.terminateHard();
      throw err;
    }
  }

  async waitReady(): Promise<void> {
    await this.readyPromise;
  }

  waitExited(): Promise<void> {
    return this.exitPromise;
  }

  private async rpc(
    msg: LaneRequest & { reqId: number },
    watchdogMs?: number,
    isCaseAttempt = false,
  ): Promise<LaneResponse> {
    await this.readyPromise;
    if (this.terminated) {
      throw new Error("Worker lane already terminated");
    }
    const startedAt = performance.now();
    return new Promise<LaneResponse>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cleanupAndResolve = (res: LaneResponse) => {
        if (timer !== null) clearTimeout(timer);
        resolve(res);
      };
      const cleanupAndReject = (err: Error) => {
        if (timer !== null) clearTimeout(timer);
        reject(err);
      };
      const armWatchdog = (ms?: number) => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (!ms || ms <= 0) return;
        const elapsed = performance.now() - startedAt;
        const rem = Math.max(1, Math.ceil(ms - elapsed));
        timer = setTimeout(() => {
          this.pending.delete(msg.reqId);
          this.quarantined = true;
          this.terminateHard();
          reject(new Error(`Worker lane watchdog exceeded ${ms}ms`));
        }, rem);
      };
      this.pending.set(msg.reqId, {
        resolve: cleanupAndResolve,
        reject: cleanupAndReject,
        resetWatchdog: isCaseAttempt
          ? (nextCaseTimeoutMs: number) => {
              armWatchdog(
                nextCaseTimeoutMs > 0 ? nextCaseTimeoutMs + TEARDOWN_TIMEOUT_MS + 4_000 : undefined,
              );
            }
          : undefined,
      });
      armWatchdog(watchdogMs);
      this.dispatchMessage(msg);
    });
  }

  async runCase(params: {
    unit: WorkUnitMeta;
    file: string;
    testId: string;
    attempt: number;
    isFinalAttempt: boolean;
    expectTimeout: number;
    cwd: string;
    runId: string;
    shardStr: string;
    suiteScopeKey: string;
    caseTimeoutMs: number;
    finishScope?: boolean;
  }): Promise<{
    outcome: "passed" | "failed" | "skipped";
    quarantined: boolean;
    needsAfterEach: boolean;
    pendingAfterAllSuiteIds: number[];
    pendingAfterEachKeys: string[];
    indeterminateHook: string | null;
    scopeFinished: boolean;
    scopeError: string | null;
    diagnostics: Array<Record<string, unknown>>;
  }> {
    this.loadedFiles.add(params.file);
    const reqId = this.nextReqId++;
    this.lifecycleByReq.set(reqId, {
      pendingAfterAllSuiteIds: [],
      pendingAfterEachKeys: [],
      indeterminateHook: null,
    });
    const watchdogMs =
      params.caseTimeoutMs > 0 ? params.caseTimeoutMs + TEARDOWN_TIMEOUT_MS + 4_000 : undefined;
    try {
      const res = await this.rpc(
        {
          type: "run_case",
          reqId,
          unit: params.unit,
          file: params.file,
          testId: params.testId,
          attempt: params.attempt,
          isFinalAttempt: params.isFinalAttempt,
          expectTimeout: params.expectTimeout,
          cwd: params.cwd,
          runId: params.runId,
          shardStr: params.shardStr,
          suiteScopeKey: params.suiteScopeKey,
          finishScope: params.finishScope,
        },
        watchdogMs,
        true,
      );
      if (res.type !== "case_done") {
        throw new Error(`Unexpected lane response '${res.type}'`);
      }
      if (res.quarantined) {
        this.quarantined = true;
      }
      const lc = this.lifecycleByReq.get(reqId);
      this.lifecycleByReq.delete(reqId);
      return {
        outcome: res.outcome,
        quarantined: res.quarantined,
        needsAfterEach: Boolean(res.needsAfterEach),
        pendingAfterAllSuiteIds: res.pendingAfterAllSuiteIds ?? lc?.pendingAfterAllSuiteIds ?? [],
        pendingAfterEachKeys: res.pendingAfterEachKeys ?? lc?.pendingAfterEachKeys ?? [],
        indeterminateHook: res.indeterminateHook ?? lc?.indeterminateHook ?? null,
        scopeFinished: Boolean(res.scopeFinished),
        scopeError: res.scopeError ?? null,
        diagnostics: res.diagnostics,
      };
    } catch (err) {
      // Preserve incrementally reported cleanup obligations even when hard watchdog kills the Worker (`R5-P1-04` & `R6-P1-03`)!
      const lc = this.lifecycleByReq.get(reqId);
      this.lifecycleByReq.delete(reqId);
      const wrapped = err instanceof Error ? err : new Error(String(err));
      (wrapped as Error & { lifecycle?: LifecycleCheckpoint }).lifecycle = lc;
      throw wrapped;
    }
  }

  async runAfterEach(params: {
    unit: WorkUnitMeta;
    file: string;
    testId: string;
    attempt: number;
    expectTimeout: number;
    hookKeys?: string[];
  }): Promise<{ error: string | null; quarantined: boolean; remainingHookKeys: string[] }> {
    if (this.terminated || this.quarantined) {
      return { error: null, quarantined: false, remainingHookKeys: [] };
    }
    const reqId = this.nextReqId++;
    const res = await this.rpc(
      {
        type: "run_after_each",
        reqId,
        unit: params.unit,
        file: params.file,
        testId: params.testId,
        attempt: params.attempt,
        expectTimeout: params.expectTimeout,
        hookKeys: params.hookKeys,
      },
      TEARDOWN_TIMEOUT_MS + 2_000,
    );
    if (res.type === "after_each_done") {
      if (res.quarantined) {
        this.quarantined = true;
      }
      return {
        error: res.error,
        quarantined: Boolean(res.quarantined),
        remainingHookKeys: res.remainingHookKeys ?? [],
      };
    }
    return { error: null, quarantined: false, remainingHookKeys: [] };
  }

  async runAfterAllForSuites(
    file: string,
    suiteIds: number[],
    projectName: string,
    projectTimeout: number,
  ): Promise<string | null> {
    if (this.terminated || this.quarantined || suiteIds.length === 0) return null;
    const reqId = this.nextReqId++;
    const res = await this.rpc(
      {
        type: "run_after_all_for_suites",
        reqId,
        file,
        suiteIds,
        projectName,
        projectTimeout,
      },
      TEARDOWN_TIMEOUT_MS + 2_000,
    );
    if (res.type === "scope_done") return res.error;
    return null;
  }

  async finishSuiteScope(
    suiteScopeKey: string,
    projectName: string,
    projectTimeout: number,
  ): Promise<string | null> {
    if (this.terminated || this.quarantined) return null;
    const reqId = this.nextReqId++;
    const res = await this.rpc(
      {
        type: "finish_suite_scope",
        reqId,
        suiteScopeKey,
        projectName,
        projectTimeout,
      },
      TEARDOWN_TIMEOUT_MS + 2_000,
    );
    if (res.type !== "scope_done") {
      throw new Error(`Unexpected lane response '${res.type}'`);
    }
    return res.error;
  }

  async teardownWorkerFixtures(nextProjectIdx: number | null): Promise<Error[]> {
    if (this.terminated) return [];
    const reqId = this.nextReqId++;
    const res = await this.rpc(
      {
        type: "teardown_worker_fixtures",
        reqId,
        nextProjectIdx,
      },
      TEARDOWN_TIMEOUT_MS + 2_000,
    );
    this.projectIdx = nextProjectIdx;
    if (res.type !== "teardown_done") {
      return [];
    }
    return res.errors.map((m) => new Error(m));
  }

  async shutdownGraceful(): Promise<Error[]> {
    if (this.terminated) return [];
    if (this.quarantined) {
      this.terminateHard();
      return [];
    }
    try {
      const reqId = this.nextReqId++;
      const res = await this.rpc({ type: "shutdown", reqId }, TEARDOWN_TIMEOUT_MS + 2_000);
      this.terminateHard();
      if (res.type === "teardown_done") {
        return res.errors.map((m) => new Error(m));
      }
      return [];
    } catch (err) {
      this.terminateHard();
      return [err instanceof Error ? err : new Error(String(err))];
    }
  }

  terminateHard(): void {
    if (this.terminated) {
      return;
    }
    this.terminated = true;
    const err = new Error("Worker lane terminated");
    // Immediately abort any pending init waiter and clear its 10s timer (`R6-P1-05`).
    this.abortReady(err);
    for (const entry of this.pending.values()) {
      entry.reject(err);
    }
    this.pending.clear();
    if (this.inProcessSend) {
      try {
        this.inProcessSend({ type: "abort" });
      } catch {
        // ignore abort error
      }
      this.resolveExit();
    } else if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        this.resolveExit();
      }
    }
    if (this.portHandle !== 0n && this.engine) {
      const ph = this.portHandle;
      this.portHandle = 0n;
      try {
        this.engine.closePortFromCoordinator(ph);
      } catch {
        // ignore if already closed
      }
    }
  }
}

export function parseWorkerSetting(
  raw: number | string | undefined,
  cpuCount = Math.max(1, cpus().length),
): number | undefined {
  if (raw === undefined || raw === "auto" || raw === "adaptive") {
    return undefined;
  }
  if (typeof raw === "number") {
    return Math.max(1, Math.floor(raw));
  }
  const trimmed = raw.trim();
  if (trimmed.endsWith("%")) {
    const pct = Number.parseFloat(trimmed.slice(0, -1));
    if (!Number.isFinite(pct) || pct <= 0) return 1;
    return Math.max(1, Math.floor((pct / 100) * cpuCount));
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : undefined;
}

/**
 * Resolves simultaneous global × per-project `workers` hard caps keyed by stable `projectIdx` (`P2-01`).
 */
export function resolveDualWorkerCaps(
  cliWorkers: number | string | undefined,
  configWorkers: number | string | undefined,
  projects: PlaywrightProjectConfig[],
  cpuCount = Math.max(1, cpus().length),
): { globalCap: number; projectCaps: Map<number, number> } {
  const defaultAuto = Math.min(8, Math.max(2, Math.floor(cpuCount * 0.5)));
  const cliExplicitAdaptive = cliWorkers === "auto" || cliWorkers === "adaptive";
  const globalCap = cliExplicitAdaptive
    ? defaultAuto
    : (parseWorkerSetting(cliWorkers, cpuCount) ??
      parseWorkerSetting(configWorkers, cpuCount) ??
      defaultAuto);

  const projectCaps = new Map<number, number>();
  for (let idx = 0; idx < projects.length; idx++) {
    const proj = projects[idx]!;
    const pCap = parseWorkerSetting(proj.workers, cpuCount) ?? globalCap;
    projectCaps.set(idx, pCap);
  }
  return { globalCap, projectCaps };
}

export function findConfigFile(cwd: string, explicit?: string): string | null {
  if (explicit !== undefined) {
    const full = resolve(cwd, explicit);
    if (!existsSync(full)) {
      throw new Error(`Config file not found: ${full}`);
    }
    return full;
  }
  for (const name of [
    "playwright.config.ts",
    "playwright.config.mts",
    "playwright.config.js",
    "playwright.config.mjs",
  ]) {
    const cand = resolve(cwd, name);
    if (existsSync(cand)) return cand;
  }
  return null;
}

function compileFileMatchers(
  pattern: string | RegExp | Array<string | RegExp> | undefined,
): RegExp[] {
  if (!pattern) return [];
  const items = Array.isArray(pattern) ? pattern : [pattern];
  return items.map((item) => {
    if (item instanceof RegExp) return item;
    const normalized = item.startsWith("**/") || item.includes("/") ? item : `**/${item}`;
    return globToRegExp(normalized);
  });
}

export function discoverSpecFiles(
  testDir: string,
  fileFilters: string[] = [],
  shard?: { index: number; total: number },
  testMatch?: string | RegExp | Array<string | RegExp>,
  testIgnore?: string | RegExp | Array<string | RegExp>,
): string[] {
  const matchers = compileFileMatchers(testMatch);
  const ignores = compileFileMatchers(testIgnore);
  const scanPattern =
    matchers.length > 0
      ? "**/*.{ts,tsx,js,jsx,mjs,mts}"
      : "**/*.{spec,test}.{ts,tsx,js,jsx,mjs,mts}";
  const glob = new Bun.Glob(scanPattern);
  let files: string[] = [];
  if (existsSync(testDir)) {
    for (const rel of glob.scanSync({ cwd: testDir })) {
      const relPosix = rel.replace(/\\/g, "/");
      if (relPosix.includes("node_modules/")) continue;
      const abs = resolve(testDir, rel);
      const absPosix = abs.replace(/\\/g, "/");
      if (matchers.length > 0 && !matchers.some((re) => re.test(relPosix) || re.test(absPosix))) {
        continue;
      }
      if (ignores.length > 0 && ignores.some((re) => re.test(relPosix) || re.test(absPosix))) {
        continue;
      }
      files.push(abs);
    }
  }
  files.sort();

  if (fileFilters.length > 0) {
    files = files.filter((f) =>
      fileFilters.some((flt) => f.includes(flt) || relative(process.cwd(), f).includes(flt)),
    );
  }

  if (shard) {
    files = files.filter((_, idx) => (idx % shard.total) + 1 === shard.index);
  }
  return files;
}

function buildWorkUnitsForFile(
  projectIdx: number,
  proj: PlaywrightProjectConfig,
  mergedUse: UseOptions,
  defaultRetries: number,
  defaultTimeout: number,
  fullyParallel: boolean,
  tests: CollectedTest[],
  quietPass = false,
): WorkUnit[] {
  if (tests.length === 0) return [];

  const units: WorkUnit[] = [];
  let currentOrderedBatch: CollectedTest[] = [];
  let currentSerialSuite: SuiteNode | null = null;
  let currentSerialTests: CollectedTest[] = [];

  const flushOrdered = () => {
    if (currentOrderedBatch.length > 0) {
      units.push({
        projectIdx,
        projectName: proj.name,
        projectUse: mergedUse,
        projectRetries: defaultRetries,
        projectTimeout: defaultTimeout,
        serialGroup: false,
        quietPass,
        tests: currentOrderedBatch,
      });
      currentOrderedBatch = [];
    }
  };

  const resolveEffectiveLock = (t: CollectedTest): string | undefined =>
    t.lock ?? [...t.suiteChain].reverse().find((s) => s.lock !== undefined)?.lock;

  const flushSerial = () => {
    if (currentSerialTests.length > 0) {
      const locks: string[] = [];
      for (const st of currentSerialTests) {
        const lk = resolveEffectiveLock(st);
        if (lk && !locks.includes(lk)) {
          locks.push(lk);
        }
      }
      units.push({
        projectIdx,
        projectName: proj.name,
        projectUse: mergedUse,
        projectRetries: currentSerialSuite?.retries ?? defaultRetries,
        projectTimeout: currentSerialSuite?.timeout ?? defaultTimeout,
        serialGroup: true,
        ...(locks.length > 0 ? { lockKey: locks[0], lockKeys: locks } : {}),
        quietPass,
        tests: currentSerialTests,
      });
      currentSerialTests = [];
      currentSerialSuite = null;
    }
  };

  for (const t of tests) {
    const serialNode = [...t.suiteChain].reverse().find((s) => s.mode === "serial");
    if (serialNode) {
      flushOrdered();
      if (currentSerialSuite && currentSerialSuite !== serialNode) {
        flushSerial();
      }
      currentSerialSuite = serialNode;
      currentSerialTests.push(t);
      continue;
    }

    flushSerial();
    const innermostMode =
      [...t.suiteChain].reverse().find((s) => s.mode !== "default")?.mode ??
      (fullyParallel ? "parallel" : "default");
    const effLock = resolveEffectiveLock(t);

    if (innermostMode === "parallel" && !effLock) {
      flushOrdered();
      units.push({
        projectIdx,
        projectName: proj.name,
        projectUse: mergedUse,
        projectRetries: defaultRetries,
        projectTimeout: defaultTimeout,
        serialGroup: false,
        quietPass,
        tests: [t],
      });
    } else if (effLock) {
      flushOrdered();
      units.push({
        projectIdx,
        projectName: proj.name,
        projectUse: mergedUse,
        projectRetries: defaultRetries,
        projectTimeout: defaultTimeout,
        serialGroup: false,
        lockKey: effLock,
        lockKeys: [effLock],
        quietPass,
        tests: [t],
      });
    } else {
      currentOrderedBatch.push(t);
    }
  }

  flushSerial();
  flushOrdered();
  return units;
}

/**
 * Computes topological execution waves across `projects[].dependencies` (`P1-18`).
 */
function buildProjectWaves(projects: PlaywrightProjectConfig[]): number[][] {
  const waves: number[][] = [];
  const completedNames = new Set<string>();
  const remaining = new Set<number>(projects.map((_, idx) => idx));

  while (remaining.size > 0) {
    const ready: number[] = [];
    for (const idx of remaining) {
      const deps = projects[idx]!.dependencies ?? [];
      for (const depName of deps) {
        if (!projects.some((p) => p.name === depName)) {
          throw new Error(
            `Project '${projects[idx]!.name}' depends on unknown or excluded project '${depName}'`,
          );
        }
      }
      if (deps.every((d) => completedNames.has(d))) {
        ready.push(idx);
      }
    }
    if (ready.length === 0) {
      throw new Error("Circular project dependencies detected in configuration");
    }
    for (const idx of ready) {
      remaining.delete(idx);
      completedNames.add(projects[idx]!.name);
    }
    waves.push(ready);
  }
  return waves;
}

/**
 * Launches owned `webServer` entries strictly under `playweft-watchdog --watch-fd 3`,
 * unwinding any partially started servers if readiness fails (`P1-17`).
 */
async function startManagedWebServers(
  configs: WebServerConfig[],
  configDir: string,
  defaultCwd: string,
): Promise<() => Promise<void>> {
  const disposers: Array<() => Promise<void>> = [];
  const unwindAll = async () => {
    for (const dispose of [...disposers].reverse()) {
      await dispose().catch(() => {});
    }
    disposers.length = 0;
  };

  try {
    for (const ws of configs) {
      const probeUrl = ws.url ?? (ws.port ? `http://127.0.0.1:${ws.port}` : null);
      if (ws.reuseExistingServer && probeUrl) {
        try {
          const res = await fetch(probeUrl, { signal: AbortSignal.timeout(800) });
          if (res.status < 500) {
            // External server is already running: never touch or kill it (`docs/02` §3.3)!
            continue;
          }
        } catch {
          // Not running yet; spawn owned server under watchdog
        }
      }

      if (ws.staticDir) {
        const rootDir = resolve(ws.cwd ? resolve(configDir, ws.cwd) : configDir, ws.staticDir);
        if (!existsSync(rootDir)) {
          throw new Error(`webServer.staticDir does not exist: ${rootDir}`);
        }
        let targetPort = ws.port;
        if (targetPort === undefined && ws.url) {
          try {
            const parsed = new URL(ws.url);
            targetPort = parsed.port
              ? Number.parseInt(parsed.port, 10)
              : parsed.protocol === "https:"
                ? 443
                : 80;
          } catch {
            // fallback to ephemeral port 0
          }
        }
        const spaFallback = ws.spaFallback !== false;
        const maxCacheEntryBytes = 4 * 1024 * 1024;
        const maxCacheTotalBytes = 64 * 1024 * 1024;
        let cachedBytesTotal = 0;
        const staticCache = new Map<
          string,
          { bytes: Uint8Array<ArrayBuffer>; contentType: string; mtimeMs: number; size: number }
        >();
        const staticServer = Bun.serve({
          hostname: "127.0.0.1",
          port: targetPort ?? 0,
          fetch(req) {
            if (req.method !== "GET" && req.method !== "HEAD") {
              return new Response("Method Not Allowed", {
                status: 405,
                headers: { allow: "GET, HEAD" },
              });
            }
            const reqUrl = new URL(req.url);
            let rawPath: string;
            try {
              rawPath = decodeURIComponent(reqUrl.pathname);
            } catch {
              return new Response("Bad Request", { status: 400 });
            }
            const relPath = rawPath.replace(/^\/+/, "");
            let candidate = resolve(rootDir, relPath);
            if (candidate !== rootDir && !candidate.startsWith(rootDir + sep)) {
              return new Response("Forbidden", { status: 403 });
            }
            if (existsSync(candidate) && statSync(candidate).isDirectory()) {
              candidate = resolve(candidate, "index.html");
            }
            if (!existsSync(candidate) && spaFallback && extname(rawPath) === "") {
              const fallbackIndex = resolve(rootDir, "index.html");
              if (existsSync(fallbackIndex)) {
                candidate = fallbackIndex;
              }
            }
            if (!existsSync(candidate)) {
              return new Response("Not Found", { status: 404 });
            }
            const st = statSync(candidate);
            if (st.isDirectory()) {
              return new Response("Not Found", { status: 404 });
            }
            const cached = staticCache.get(candidate);
            if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
              if (req.method === "HEAD") {
                return new Response(null, {
                  status: 200,
                  headers: { "cache-control": "no-store", "content-type": cached.contentType },
                });
              }
              return new Response(cached.bytes, {
                headers: { "cache-control": "no-store", "content-type": cached.contentType },
              });
            }
            const file = Bun.file(candidate);
            const contentType = file.type;
            if (req.method === "HEAD") {
              return new Response(null, {
                status: 200,
                headers: { "cache-control": "no-store", "content-type": contentType },
              });
            }
            if (st.size <= maxCacheEntryBytes) {
              if (cached) {
                cachedBytesTotal -= cached.bytes.byteLength;
                staticCache.delete(candidate);
              }
              const raw = readFileSync(candidate);
              const bytes: Uint8Array<ArrayBuffer> = new Uint8Array(raw.byteLength);
              bytes.set(raw);
              while (
                cachedBytesTotal + bytes.byteLength > maxCacheTotalBytes &&
                staticCache.size > 0
              ) {
                const oldestKey = staticCache.keys().next().value;
                if (oldestKey === undefined) break;
                const oldest = staticCache.get(oldestKey);
                staticCache.delete(oldestKey);
                if (oldest) cachedBytesTotal -= oldest.bytes.byteLength;
              }
              if (cachedBytesTotal + bytes.byteLength <= maxCacheTotalBytes) {
                staticCache.set(candidate, {
                  bytes,
                  contentType,
                  mtimeMs: st.mtimeMs,
                  size: st.size,
                });
                cachedBytesTotal += bytes.byteLength;
              }
              return new Response(bytes, {
                headers: { "cache-control": "no-store", "content-type": contentType },
              });
            }
            return new Response(file, {
              headers: { "cache-control": "no-store" },
            });
          },
        });
        disposers.push(async () => {
          staticServer.stop(true);
          staticCache.clear();
          cachedBytesTotal = 0;
        });
        continue;
      }

      if (!ws.command) {
        throw new Error("webServer entry requires either 'command' or 'staticDir'");
      }

      const watchdogBin = resolveWatchdogBinPath();
      const child = spawn(
        watchdogBin,
        ["--watch-fd", "3", "--grace-ms", "1500", "--", "sh", "-c", ws.command],
        {
          cwd: ws.cwd ? resolve(configDir, ws.cwd) : defaultCwd,
          env: { ...process.env, ...(ws.env ?? {}) },
          stdio: ["ignore", "inherit", "inherit", "pipe"],
        },
      );

      let exitCode: number | null = null;
      const exited = new Promise<number | null>((res) => {
        child.once("exit", (code) => {
          exitCode = code ?? 1;
          res(exitCode);
        });
        child.once("error", () => {
          exitCode = 1;
          res(1);
        });
      });
      const lifecyclePipe = child.stdio[3] as Writable | null;

      // Register disposer IMMEDIATELY before readiness check (`P1-17`)!
      disposers.push(async () => {
        if (exitCode !== null) return;
        try {
          lifecyclePipe?.write("Q");
          lifecyclePipe?.end();
        } catch {
          // pipe may already be closed
        }
        await Promise.race([exited, Bun.sleep(2500)]);
        if (exitCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          await Promise.race([exited, Bun.sleep(500)]);
        }
      });

      if (probeUrl) {
        const deadline = Date.now() + (ws.timeout ?? 60_000);
        let probeDelayMs = 10;
        while (true) {
          if (exitCode !== null) {
            throw new Error(`webServer '${ws.command}' exited early with code ${exitCode}`);
          }
          try {
            const res = await fetch(probeUrl, { signal: AbortSignal.timeout(1000) });
            if (res.status < 500) break;
          } catch {
            // still booting
          }
          const rem = deadline - Date.now();
          if (rem <= 0) {
            throw new Error(`webServer readiness timed out waiting for ${probeUrl}`);
          }
          await Bun.sleep(Math.min(probeDelayMs, rem));
          probeDelayMs = Math.min(100, probeDelayMs * 2);
        }
      }
    }
  } catch (err) {
    await unwindAll();
    throw err;
  }

  return unwindAll;
}

async function runGlobalHook(
  hook: PlaywrightTestConfig["globalSetup"],
  configDir: string,
  config: PlaywrightTestConfig,
): Promise<(() => unknown | Promise<unknown>) | null> {
  if (!hook) return null;
  let fn: ((cfg: PlaywrightTestConfig) => unknown | Promise<unknown>) | null = null;
  if (typeof hook === "function") {
    fn = hook;
  } else if (typeof hook === "string") {
    const abs = resolve(configDir, hook);
    const mod = await import(abs);
    const exported = mod.default ?? mod;
    if (typeof exported !== "function") {
      throw new Error(`Global hook module '${hook}' must export a default function`);
    }
    fn = exported as (cfg: PlaywrightTestConfig) => unknown | Promise<unknown>;
  }
  if (!fn) return null;
  const ret = await fn(config);
  return typeof ret === "function" ? (ret as () => unknown | Promise<unknown>) : null;
}

export async function runPlayweftSuite(cli: RunnerCliOptions = {}): Promise<RunSummary> {
  const startedAt = performance.now();
  const cwd = resolve(cli.cwd ?? process.cwd());
  const cfgPath = findConfigFile(cwd, cli.configPath);
  let config: PlaywrightTestConfig = {};
  let configDir = cwd;

  if (cfgPath) {
    configDir = dirname(cfgPath);
    const mod = await import(cfgPath);
    config = (mod.default ?? mod) as PlaywrightTestConfig;
  }

  const defaultTimeout = cli.timeout ?? config.timeout ?? 30_000;
  const expectTimeout = config.expect?.timeout ?? 5_000;
  setDefaultExpectTimeout(expectTimeout);

  const rawProjects: PlaywrightProjectConfig[] =
    config.projects && config.projects.length > 0
      ? config.projects
      : [{ name: "chromium", use: {} }];

  let primaryCandidateNames: Set<string>;
  if (cli.projectsFilter && cli.projectsFilter.length > 0) {
    const requested = new Set(cli.projectsFilter);
    for (const reqName of requested) {
      if (!rawProjects.some((p) => p.name === reqName)) {
        throw new Error(`Project '${reqName}' not found in configuration`);
      }
    }
    primaryCandidateNames = requested;
  } else {
    primaryCandidateNames = new Set(rawProjects.map((p) => p.name));
  }

  // Chrome-only runtime contract (`docs/01` §1.1 & `docs/04` §4)
  const isChromiumProject = (p: PlaywrightProjectConfig): boolean => {
    const bt = p.use?.browserName ?? p.use?.defaultBrowserType ?? "chromium";
    return bt === "chromium";
  };

  const primaryProjects = rawProjects.filter(
    (p) => primaryCandidateNames.has(p.name) && isChromiumProject(p),
  );

  if (cli.projectsFilter && cli.projectsFilter.length > 0 && primaryProjects.length === 0) {
    throw new Error(
      `Requested project(s) (${cli.projectsFilter.join(", ")}) use unsupported non-Chromium browsers`,
    );
  }

  const fullyParallel = Boolean(cli.fullyParallel ?? config.fullyParallel);
  const cpuCount = Math.max(1, cpus().length);
  const wsList = config.webServer
    ? Array.isArray(config.webServer)
      ? config.webServer
      : [config.webServer]
    : [];
  const prelimCaps = resolveDualWorkerCaps(
    cli.workers,
    config.workers,
    primaryProjects.length > 0 ? primaryProjects : rawProjects,
    cpuCount,
  );
  let engine: EngineController | null = null;
  let daemonPid: number | null = null;
  let stopWebServers: (() => Promise<void>) | null = null;
  let globalSetupExecuted = false;
  let globalSetupTeardown: (() => unknown | Promise<unknown>) | null = null;
  let globalTeardownErr: Error | null = null;
  let peakActiveLeases = 0;
  let runCancelled = false;
  const allLanes = new Set<TerminableWorkerLane>();
  const idleLanes: TerminableWorkerLane[] = [];
  const activeUnitTasks = new Set<Promise<void>>();
  let passed = 0;
  let failed = 0;
  let flaky = 0;
  let skipped = 0;
  const runResults: RunTestResultRecord[] = [];
  const runId = `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  let failureFramesPath: string | null = null;
  let failureYamlPath: string | null = null;
  let shutdownTimeoutErr: Error | null = null;

  const requestedTransport: "daemon" | "ffi" = shouldUseDaemon(Boolean(cli.noDaemon))
    ? "daemon"
    : "ffi";
  let actualTransport: "daemon" | "ffi" = "ffi";
  let daemonFallbackReason: string | null = null;

  const reporterMode =
    cli.reporter ??
    (typeof config.reporter === "string"
      ? config.reporter
      : Array.isArray(config.reporter) && typeof config.reporter[0] === "string"
        ? config.reporter[0]
        : "line");
  const isAiReporter = reporterMode === "ai";
  const isJsonlReporter = reporterMode === "jsonl";
  const quietPass = isAiReporter || isJsonlReporter;

  const useIsolatedWorkers =
    Boolean(cli.isolateWorkers ?? config.isolateWorkers) ||
    process.env.PLAYWEFT_ISOLATE_WORKERS === "1" ||
    globalThis.Worker !== NATIVE_WORKER_CTOR;
  const collectedTestsByFile = new Map<string, CollectedTest[]>();

  try {
    // Discover primary spec files ONCE per project and overlap Engine/Daemon boot + Worker prewarm
    // concurrently with spec module imports on the main thread!
    const discoveredFilesByProj = new Map<PlaywrightProjectConfig, string[]>();
    for (const proj of primaryProjects) {
      discoveredFilesByProj.set(
        proj,
        discoverSpecFiles(
          resolve(configDir, proj.testDir ?? config.testDir ?? "."),
          cli.fileFilters,
          cli.shard,
          proj.testMatch ?? config.testMatch,
          proj.testIgnore ?? config.testIgnore,
        ),
      );
    }

    // Pre-spawn Bun Worker threads ONLY when OS Worker isolation is explicitly enabled;
    // in default in-process mode, zero Worker threads are needed (`0 ms` spawn, `0 MB` extra heap)!
    const prewarmedLanes: TerminableWorkerLane[] = [];
    if (
      useIsolatedWorkers &&
      !cli.listOnly &&
      primaryProjects.length === 1 &&
      !primaryProjects[0]?.dependencies?.length
    ) {
      const p0 = primaryProjects[0]!;
      const p0Files = discoveredFilesByProj.get(p0) ?? [];
      const prewarmWorkers = Math.min(
        prelimCaps.globalCap,
        fullyParallel ? Math.max(p0Files.length, prelimCaps.globalCap) : p0Files.length,
      );
      for (let i = 0; i < prewarmWorkers; i++) {
        prewarmedLanes.push(new TerminableWorkerLane(null, defaultTimeout, 0, allLanes, false));
      }
    }

    let totalDiscoveredFiles = 0;
    for (const files of discoveredFilesByProj.values()) {
      totalDiscoveredFiles += files.length;
    }

    const engineAndPrewarmPromise: Promise<void> = (async () => {
      if (cli.listOnly || primaryProjects.length === 0 || totalDiscoveredFiles === 0) {
        return;
      }
      const loadMicrokernelSource = async () =>
        (await import("./injected-microkernel")).MICROKERNEL_SOURCE;
      const totalMemMb = Math.round(totalmem() / (1024 * 1024));
      const rendererLimit = Math.max(1, prelimCaps.globalCap);
      const warmTarget = fullyParallel
        ? Math.min(rendererLimit, 6)
        : Math.min(rendererLimit, Math.max(1, totalDiscoveredFiles), 6);
      if (requestedTransport === "daemon") {
        try {
          const daemonClient = await DaemonEngineClient.connectOrStart({
            runId,
            rendererLimit,
            warmTarget,
            defaultTimeoutMs: defaultTimeout,
            microkernelHash: EXPECTED_MICROKERNEL_SHA256,
            loadMicrokernelSource,
            globalWorkersCap: prelimCaps.globalCap,
            hasLocalServer: wsList.length > 0,
          });
          engine = daemonClient;
          actualTransport = "daemon";
          daemonPid = daemonClient.daemonPid;
        } catch (err) {
          daemonFallbackReason = err instanceof Error ? err.message : String(err);
          engine = null;
        }
      }
      if (!engine) {
        actualTransport = "ffi";
        engine = new NativeEngine({
          renderer_limit: rendererLimit,
          warm_target: warmTarget,
          default_timeout_ms: defaultTimeout,
          microkernel_source: await loadMicrokernelSource(),
          lazy_browser: false,
          cpu_cores: cpuCount,
          total_mem_mb: totalMemMb,
          global_workers_cap: prelimCaps.globalCap,
          has_local_server: wsList.length > 0,
        });
      }

      if (prewarmedLanes.length > 0) {
        await Promise.all(
          prewarmedLanes.map(async (lane) => {
            try {
              lane.attachEngine(engine!);
              await lane.waitReady();
              if (!runCancelled && !lane.quarantined) {
                idleLanes.push(lane);
              } else {
                lane.terminateHard();
              }
            } catch {
              lane.terminateHard();
            }
          }),
        );
      }
    })();

    // Step 1: Collect primary tests concurrently with Engine/Daemon warmup under CLI filters (`R2-P1-11`).
    const collectForProject = async (
      pIdx: number,
      proj: PlaywrightProjectConfig,
      exemptFromPrimaryFilters: boolean,
    ): Promise<{
      units: WorkUnit[];
      listed: Array<{ project: string; file: string; titlePath: string[] }>;
      hasOnly: boolean;
    }> => {
      const files = !exemptFromPrimaryFilters
        ? (discoveredFilesByProj.get(proj) ??
          discoverSpecFiles(
            resolve(configDir, proj.testDir ?? config.testDir ?? "."),
            cli.fileFilters,
            cli.shard,
            proj.testMatch ?? config.testMatch,
            proj.testIgnore ?? config.testIgnore,
          ))
        : discoverSpecFiles(
            resolve(configDir, proj.testDir ?? config.testDir ?? "."),
            [],
            undefined,
            proj.testMatch ?? config.testMatch,
            proj.testIgnore ?? config.testIgnore,
          );
      const mergedUse: UseOptions = { ...(config.use ?? {}), ...(proj.use ?? {}) };
      const retries =
        cli.retries ?? proj.retries ?? (config.retries === "smart" ? 2 : (config.retries ?? 0));
      const pTimeout = proj.timeout ?? defaultTimeout;
      const units: WorkUnit[] = [];
      const listed: Array<{ project: string; file: string; titlePath: string[] }> = [];
      let hasOnly = false;

      for (const file of files) {
        let rawTests = collectedTestsByFile.get(file);
        if (!rawTests) {
          const collected = await collectTestsFromFile(file);
          rawTests = collected.tests;
          collectedTestsByFile.set(file, rawTests);
        }
        let tests = rawTests;
        if (!exemptFromPrimaryFilters && cli.grep) {
          tests = tests.filter((t) => cli.grep!.test(t.titlePath.join(" ")));
        }
        if (tests.some((t) => t.only)) {
          hasOnly = true;
        }
        for (const t of tests) {
          listed.push({ project: proj.name, file, titlePath: t.titlePath });
        }
        units.push(
          ...buildWorkUnitsForFile(
            pIdx,
            proj,
            mergedUse,
            retries,
            pTimeout,
            fullyParallel,
            tests,
            quietPass,
          ).map((u) => ({
            ...u,
            ...(config.outputDir ? { outputDir: resolve(configDir, config.outputDir) } : {}),
          })),
        );
      }
      return {
        units: units.filter((u) => u.tests.length > 0),
        listed,
        hasOnly,
      };
    };

    // Key primary collections by project object identity rather than display name (`R4-P1-05`)
    // so duplicate project names with different testDirs/use options never overwrite one another.
    const primaryCollectedByProj = new Map<
      PlaywrightProjectConfig,
      Awaited<ReturnType<typeof collectForProject>>
    >();
    for (const proj of primaryProjects) {
      primaryCollectedByProj.set(proj, await collectForProject(0, proj, false));
    }
    await engineAndPrewarmPromise;

    // Step 2: Expand transitive dependency projects ONLY for primary projects that actually matched >=1 test (`R2-P1-11`).
    const matchedPrimaryProjs = new Set<PlaywrightProjectConfig>();
    for (const [proj, col] of primaryCollectedByProj) {
      if (col.units.length > 0) {
        matchedPrimaryProjs.add(proj);
      }
    }

    const requiredDependencyProjs = new Set<PlaywrightProjectConfig>();
    const neededProjs = new Set<PlaywrightProjectConfig>(matchedPrimaryProjs);
    let expandedDeps = true;
    while (expandedDeps) {
      expandedDeps = false;
      for (const p of rawProjects) {
        if (neededProjs.has(p)) {
          for (const dep of p.dependencies ?? []) {
            const matches = rawProjects.filter((cand) => cand.name === dep);
            if (matches.length === 0) {
              throw new Error(
                `Dependency project '${dep}' required by '${p.name}' not found in configuration`,
              );
            }
            if (matches.length > 1) {
              throw new Error(
                `Ambiguous dependency project '${dep}' required by '${p.name}' (${matches.length} projects share this name)`,
              );
            }
            const depProj = matches[0]!;
            if (!isChromiumProject(depProj)) {
              throw new Error(
                `Dependency project '${dep}' required by '${p.name}' uses unsupported non-Chromium browser`,
              );
            }
            if (!requiredDependencyProjs.has(depProj)) {
              requiredDependencyProjs.add(depProj);
              expandedDeps = true;
            }
            if (!neededProjs.has(depProj)) {
              neededProjs.add(depProj);
              expandedDeps = true;
            }
          }
        }
      }
    }

    const activeProjects =
      neededProjs.size > 0
        ? rawProjects.filter((p) => neededProjs.has(p) && isChromiumProject(p))
        : primaryProjects;

    const projectWaves = buildProjectWaves(activeProjects);
    const { globalCap, projectCaps } = resolveDualWorkerCaps(
      cli.workers,
      config.workers,
      activeProjects,
      cpuCount,
    );
    const unitsByProject = new Map<number, WorkUnit[]>();
    const allListedTests: Array<{ project: string; file: string; titlePath: string[] }> = [];
    let sawOnly = false;

    for (let pIdx = 0; pIdx < activeProjects.length; pIdx++) {
      const proj = activeProjects[pIdx]!;
      const isRequiredDep = requiredDependencyProjs.has(proj);
      // Reuse primary collection by project identity instead of display name (`R3-P2-01` & `R4-P1-05`)!
      const cachedPrimary = !isRequiredDep ? primaryCollectedByProj.get(proj) : undefined;
      const col = cachedPrimary
        ? {
            ...cachedPrimary,
            units: cachedPrimary.units.map((u) => ({ ...u, projectIdx: pIdx })),
          }
        : await collectForProject(pIdx, proj, isRequiredDep);
      if (col.hasOnly) {
        sawOnly = true;
      }
      allListedTests.push(...col.listed);
      if (isRequiredDep && col.units.length === 0) {
        throw new Error(`Dependency setup project '${proj.name}' produced zero runnable tests`);
      }
      unitsByProject.set(pIdx, col.units);
    }
    primaryCollectedByProj.clear();
    if (actualTransport === "ffi") {
      Bun.gc(true);
    }

    if (sawOnly) {
      if (cli.forbidOnly || config.forbidOnly || process.env.CI) {
        throw new Error("test.only is forbidden when forbidOnly or CI is enabled");
      }
      for (const [pIdx, list] of unitsByProject.entries()) {
        const proj = activeProjects[pIdx];
        const listHasOnly = list.some((u) => u.tests.some((t) => t.only));
        // Do not strip required dependency setup units unless `.only` was placed inside that setup project itself!
        if (proj && requiredDependencyProjs.has(proj) && !listHasOnly) {
          continue;
        }
        for (const u of list) {
          u.tests = u.tests.filter((t) => t.only);
        }
      }
    }

    if (cli.listOnly) {
      for (const item of allListedTests) {
        console.log(
          `  [${item.project}] › ${relative(cwd, item.file)} › ${item.titlePath.join(" › ")}`,
        );
      }
      console.log(`Total: ${allListedTests.length} tests`);
      return {
        runId: "list_only",
        passed: 0,
        failed: 0,
        flaky: 0,
        skipped: 0,
        durationMs: performance.now() - startedAt,
        failureFramesPath: null,
        failureYamlPath: null,
      };
    }

    let totalRunnableUnits = 0;
    for (const [pIdx, list] of unitsByProject) {
      const filtered = list.filter((u) => u.tests.length > 0);
      unitsByProject.set(pIdx, filtered);
      totalRunnableUnits += filtered.length;
    }

    if (totalRunnableUnits === 0) {
      if (cli.passWithNoTests) {
        return {
          runId,
          passed: 0,
          failed: 0,
          flaky: 0,
          skipped: 0,
          durationMs: performance.now() - startedAt,
          failureFramesPath: null,
          failureYamlPath: null,
        };
      }
      throw new Error("No tests found (pass --pass-with-no-tests to allow empty runs)");
    }

    stopWebServers = await startManagedWebServers(wsList, configDir, cwd);
    globalSetupExecuted = true;
    globalSetupTeardown = await runGlobalHook(config.globalSetup, configDir, config);

    const shardStr = cli.shard ? `${cli.shard.index}/${cli.shard.total}` : "1/1";

    const writeDiagnosticFailure = (frame: Record<string, unknown>) => {
      if (!failureFramesPath || !failureYamlPath) {
        const outDir = resolve(cwd, ".playweft", "runs", runId);
        mkdirSync(outDir, { recursive: true });
        failureFramesPath = resolve(outDir, "failures.jsonl");
        failureYamlPath = resolve(outDir, "failures.yaml");
      }
      const jsonl = encodeDiagnosticJsonlNative(frame);
      const yaml = encodeDiagnosticYamlNative(frame);
      appendFileSync(failureFramesPath, jsonl, "utf8");
      appendFileSync(failureYamlPath, yaml, "utf8");
      if (isAiReporter) {
        process.stdout.write(yaml.startsWith("---") ? yaml : `---\n${yaml}`);
      } else if (isJsonlReporter) {
        process.stdout.write(jsonl);
      }
    };

    const createFreshLane = async (
      projectIdx: number,
      forceIsolated = false,
    ): Promise<TerminableWorkerLane> => {
      if (runCancelled) {
        throw new RunCancelledError();
      }
      const lane = new TerminableWorkerLane(
        engine!,
        defaultTimeout,
        projectIdx,
        allLanes,
        !useIsolatedWorkers && !forceIsolated,
        collectedTestsByFile,
      );
      try {
        await lane.waitReady();
        if (runCancelled) {
          lane.terminateHard();
          throw new RunCancelledError();
        }
      } catch (err) {
        lane.terminateHard();
        throw err;
      }
      return lane;
    };

    const failedProjectNames = new Set<string>();
    const emitWorkerTeardownDiagnostics = (projectIdx: number, errs: unknown[]) => {
      const pName = activeProjects[projectIdx]?.name ?? "default";
      failed += errs.length;
      failedProjectNames.add(pName);
      for (const e of errs) {
        const msg = redactSensitiveNative(e instanceof Error ? e.message : String(e));
        console.error(`  ✗ [worker teardown] ${msg}`);
        writeDiagnosticFailure({
          schema_version: 1,
          run_id: runId,
          project_idx: projectIdx,
          project_name: pName,
          shard: shardStr,
          test_uid: "worker-teardown",
          attempt: 1,
          is_final_attempt: true,
          status: "failed",
          truncated: false,
          location: "<worker-teardown>",
          test_title: "worker fixture teardown",
          failed_op: "worker_teardown",
          error_code: "CLEANUP_INFRASTRUCTURE_ERROR",
          untrusted_evidence: {
            correlated_events: [
              {
                dt_ms: 0,
                kind: "worker_teardown_error",
                summary: msg.slice(0, 240),
              },
            ],
            aria_snapshot: {
              state: "unavailable",
              scope: "none",
              reason: "page_closed",
              nodes: [],
            },
          },
        });
      }
    };

    const acquireLaneForProject = async (
      projectIdx: number,
      preferredFile?: string,
      forceIsolated = false,
    ): Promise<TerminableWorkerLane> => {
      const wantInProcess = !useIsolatedWorkers && !forceIsolated;
      const modeMatches = (l: TerminableWorkerLane) => l.inProcess === wantInProcess;
      if (preferredFile) {
        const affineIdx = idleLanes.findIndex(
          (l) =>
            !l.quarantined &&
            l.projectIdx === projectIdx &&
            modeMatches(l) &&
            l.loadedFiles.has(preferredFile),
        );
        if (affineIdx !== -1) {
          return idleLanes.splice(affineIdx, 1)[0]!;
        }
      }
      const matchingIdx = idleLanes.findIndex(
        (l) => !l.quarantined && l.projectIdx === projectIdx && modeMatches(l),
      );
      if (matchingIdx !== -1) {
        return idleLanes.splice(matchingIdx, 1)[0]!;
      }
      if (!forceIsolated) {
        // Retire Workers from incompatible projects instead of reusing stale spec module state (`R4-P1-05`).
        const other = idleLanes.pop();
        if (other) {
          const otherProjIdx = other.projectIdx ?? 0;
          const errs = await other.shutdownGraceful();
          if (errs.length > 0) {
            emitWorkerTeardownDiagnostics(otherProjIdx, errs);
            throw errs[0];
          }
        }
      }
      return createFreshLane(projectIdx, forceIsolated);
    };

    let completedDeltaSinceTick = 0;

    for (const wave of projectWaves) {
      const waveUnits: WorkUnit[] = [];
      for (const pIdx of wave) {
        const proj = activeProjects[pIdx]!;
        const blockedDep = (proj.dependencies ?? []).find((d) => failedProjectNames.has(d));
        if (blockedDep) {
          for (const u of unitsByProject.get(pIdx) ?? []) {
            skipped += u.tests.length;
            for (const st of u.tests) {
              runResults.push({
                project: proj.name,
                file: relative(cwd, st.file),
                titlePath: st.titlePath,
                status: "skipped",
              });
            }
          }
          failedProjectNames.add(proj.name);
          continue;
        }
        waveUnits.push(...(unitsByProject.get(pIdx) ?? []));
      }
      if (waveUnits.length === 0) continue;

      // Dispatch multi-test serial groups before single-test units while preserving per-file
      // locality so worker lanes reuse cached spec modules without redundant re-imports.
      const pendingUnits = [...waveUnits];
      if (globalCap > 1 && pendingUnits.some((u) => u.tests.length > 1)) {
        pendingUnits.sort((a, b) => b.tests.length - a.tests.length);
      }
      let activeTotal = 0;
      const activeByProjectIdx = new Map<number, number>();
      const heldLocks = new Set<string>();

      await new Promise<void>((resolveWave, rejectWave) => {
        let waveSettled = false;
        let currentAimdCap = globalCap;
        let expectedTickAt = performance.now() + 200;

        const finishWave = (err?: unknown) => {
          if (waveSettled) return;
          waveSettled = true;
          clearInterval(schedTimer);
          if (err !== undefined) {
            // Set run-wide cancellation barrier FIRST (`R5-P1-01`) so sibling catch/retry paths
            // cannot construct replacement Workers while shutting down!
            runCancelled = true;
            pendingUnits.length = 0;
            for (const l of [...allLanes]) {
              try {
                l.terminateHard();
              } catch {
                // Never allow individual lane cleanup to prevent `rejectWave` (`R7-P1-01`).
              }
            }
            idleLanes.length = 0;
            rejectWave(err instanceof Error ? err : new Error(String(err)));
          } else {
            resolveWave();
          }
        };

        const refreshSchedulerCap = (bunLagUs: number): boolean => {
          try {
            currentAimdCap = engine!.recommendTargetConcurrency(
              activeTotal,
              completedDeltaSinceTick,
              bunLagUs,
            );
            completedDeltaSinceTick = 0;
            return true;
          } catch (schedErr) {
            pendingUnits.length = 0;
            finishWave(schedErr);
            return false;
          }
        };

        // Independent 200 ms monotonic AIMD control clock (`docs/05` §4 & `R2-P1-04`)!
        const schedTimer = setInterval(() => {
          const now = performance.now();
          const lagUs = Math.max(0, Math.round((now - expectedTickAt) * 1000));
          expectedTickAt = now + 200;
          if (refreshSchedulerCap(lagUs)) {
            pump();
          }
        }, 200);
        schedTimer.unref?.();

        if (!refreshSchedulerCap(0)) {
          return;
        }

        const pump = () => {
          if (waveSettled) return;
          if (cli.maxFailures && failed >= cli.maxFailures) {
            pendingUnits.length = 0;
          }
          if (pendingUnits.length === 0 && activeTotal === 0) {
            finishWave();
            return;
          }

          // Preserve `currentAimdCap === 0` (`DRAIN` / FD zero block) without `Math.max(1, ...)` (`R2-P1-04`)!
          const effectiveGlobalCap = Math.max(0, Math.min(globalCap, currentAimdCap));

          let dispatched = true;
          while (dispatched && activeTotal < effectiveGlobalCap && pendingUnits.length > 0) {
            dispatched = false;
            for (let i = 0; i < pendingUnits.length; i++) {
              const cand = pendingUnits[i]!;
              const pActive = activeByProjectIdx.get(cand.projectIdx) ?? 0;
              const pCap = projectCaps.get(cand.projectIdx) ?? globalCap;
              if (pActive >= pCap) continue;
              const candLocks = cand.lockKeys ?? (cand.lockKey ? [cand.lockKey] : []);
              if (candLocks.some((lk) => heldLocks.has(lk))) continue;

              pendingUnits.splice(i, 1);
              activeTotal += 1;
              activeByProjectIdx.set(cand.projectIdx, pActive + 1);
              for (const lk of candLocks) heldLocks.add(lk);
              dispatched = true;

              const forceIsolatedForLocks = candLocks.length > 0;
              const task = (async () => {
                let lane: TerminableWorkerLane | null = null;
                let keepLocksPoisoned = false;
                const ensureLockedLaneExited = async (target: TerminableWorkerLane) => {
                  const LOCK_EXIT_TIMEOUT = Symbol("lock_exit_timeout");
                  const waitRes = await Promise.race([
                    target.waitExited().then(() => "exited" as const),
                    Bun.sleep(2_000).then(() => LOCK_EXIT_TIMEOUT),
                  ]);
                  if (waitRes === LOCK_EXIT_TIMEOUT) {
                    keepLocksPoisoned = true;
                    const errMsg = `LockedWorkerExitTimeoutError: isolated worker holding lock(s) [${candLocks.join(", ")}] did not exit within 2000ms`;
                    writeDiagnosticFailure({
                      schema_version: 1,
                      run_id: runId,
                      project_idx: cand.projectIdx,
                      project_name: cand.projectName,
                      shard: shardStr,
                      test_uid: cand.tests[0]?.id ?? "locked-worker-exit",
                      attempt: 1,
                      is_final_attempt: true,
                      status: "failed",
                      truncated: false,
                      location: cand.tests[0]
                        ? relative(cwd, cand.tests[0].file)
                        : "<lock-barrier>",
                      test_title:
                        cand.tests[0]?.titlePath.join(" > ") ?? "locked worker exit barrier",
                      failed_op: "cleanup",
                      error_code: "CLEANUP_INFRASTRUCTURE_ERROR",
                      untrusted_evidence: {
                        correlated_events: [
                          { dt_ms: 0, kind: "lock_barrier_timeout", summary: errMsg },
                        ],
                        aria_snapshot: {
                          state: "unavailable",
                          scope: "none",
                          reason: "page_closed",
                          nodes: [],
                        },
                      },
                    });
                    throw new Error(errMsg);
                  }
                };
                try {
                  if (runCancelled) throw new RunCancelledError();
                  // Slot/lane acquisition is strictly INSIDE `try/finally` (`R3-P1-06`) so any
                  // prior teardown error or port init failure settles wave accounting cleanly!
                  lane = await acquireLaneForProject(
                    cand.projectIdx,
                    cand.tests[0]?.file,
                    forceIsolatedForLocks,
                  );
                  const replaceQuarantinedLane = async (): Promise<TerminableWorkerLane> => {
                    const prev = lane;
                    prev?.terminateHard();
                    if (forceIsolatedForLocks && prev) {
                      await ensureLockedLaneExited(prev);
                    }
                    if (runCancelled) throw new RunCancelledError();
                    lane = await createFreshLane(cand.projectIdx, forceIsolatedForLocks);
                    return lane;
                  };
                  const stats = await executeWorkUnitInLanes(
                    cand,
                    () => lane!,
                    replaceQuarantinedLane,
                    () => runCancelled,
                    cwd,
                    runId,
                    shardStr,
                    expectTimeout,
                    Boolean(config.failOnFlakyTests),
                    writeDiagnosticFailure,
                  );
                  passed += stats.passed;
                  failed += stats.failed;
                  flaky += stats.flaky;
                  skipped += stats.skipped;
                  runResults.push(...stats.results);
                  completedDeltaSinceTick += stats.passed + stats.failed;
                  if (stats.failed > 0) {
                    failedProjectNames.add(cand.projectName);
                  }
                  if (lane.quarantined || runCancelled) {
                    lane.terminateHard();
                    if (forceIsolatedForLocks) {
                      await ensureLockedLaneExited(lane);
                    }
                  } else {
                    idleLanes.push(lane);
                  }
                } catch (err) {
                  lane?.terminateHard();
                  if (forceIsolatedForLocks && lane && !keepLocksPoisoned) {
                    try {
                      await ensureLockedLaneExited(lane);
                    } catch (exitErr) {
                      if (!(err instanceof RunCancelledError)) {
                        finishWave(exitErr);
                      }
                    }
                  }
                  if (!(err instanceof RunCancelledError)) {
                    finishWave(err);
                  }
                } finally {
                  activeTotal -= 1;
                  activeByProjectIdx.set(
                    cand.projectIdx,
                    Math.max(0, (activeByProjectIdx.get(cand.projectIdx) ?? 1) - 1),
                  );
                  if (!keepLocksPoisoned) {
                    for (const lk of candLocks) heldLocks.delete(lk);
                  }
                  pump();
                }
              })();
              activeUnitTasks.add(task);
              void task.finally(() => activeUnitTasks.delete(task));
              break;
            }
          }
        };

        pump();
      });
    }

    const teardownResults = await Promise.all(
      idleLanes.splice(0).map(async (lane) => ({
        projectIdx: lane.projectIdx ?? 0,
        errs: await lane.shutdownGraceful(),
      })),
    );
    for (const { projectIdx: tdProjIdx, errs } of teardownResults) {
      if (errs.length > 0) {
        emitWorkerTeardownDiagnostics(tdProjIdx, errs);
      }
    }
  } finally {
    runCancelled = true;
    const lanesToExit = [...allLanes];
    for (const lane of lanesToExit) {
      lane.terminateHard();
    }
    idleLanes.length = 0;
    // Join BOTH dispatched unit closures AND confirmed Worker `close` exit events BEFORE `engine.finishAndShutdown()` (`R6-P1-05`).
    const pendingJoins: Array<Promise<unknown>> = [
      ...activeUnitTasks,
      ...lanesToExit.map((l) => l.waitExited()),
    ];
    if (pendingJoins.length > 0) {
      const TIMED_OUT = Symbol("shutdown_join_timeout");
      const joinRes = await Promise.race([
        Promise.allSettled(pendingJoins).then(() => "ok" as const),
        Bun.sleep(3_000).then(() => TIMED_OUT),
      ]);
      if (joinRes === TIMED_OUT) {
        shutdownTimeoutErr = new Error(
          `WorkerShutdownTimeoutError: ${activeUnitTasks.size} unit task(s) and ${allLanes.size} Worker lane(s) did not exit within 3000ms`,
        );
        console.error(`  ✗ [shutdown] ${shutdownTimeoutErr.message}`);
      }
    }
    for (const lane of [...allLanes]) {
      lane.terminateHard();
    }
    if (engine) {
      peakActiveLeases = Math.max(peakActiveLeases, await engine.finishAndShutdown());
    }
    if (globalSetupTeardown) {
      try {
        await globalSetupTeardown();
      } catch (err) {
        if (!globalTeardownErr) {
          globalTeardownErr = err instanceof Error ? err : new Error(String(err));
        }
      }
    }
    if (globalSetupExecuted && config.globalTeardown && !cli.listOnly) {
      try {
        await runGlobalHook(config.globalTeardown, configDir, config);
      } catch (err) {
        if (!globalTeardownErr) {
          globalTeardownErr = err instanceof Error ? err : new Error(String(err));
        }
      }
    }
    if (stopWebServers) {
      await stopWebServers();
    }
  }
  if (shutdownTimeoutErr) {
    throw shutdownTimeoutErr;
  }
  if (globalTeardownErr) {
    throw globalTeardownErr;
  }

  const durationMs = performance.now() - startedAt;
  const summary: RunSummary = {
    runId,
    passed,
    failed,
    flaky,
    skipped,
    durationMs,
    peakActiveLeases,
    daemonPid,
    requestedTransport,
    actualTransport,
    daemonFallbackReason,
    failureFramesPath,
    failureYamlPath,
    results: runResults,
  };
  try {
    const metaDir = resolve(cwd, ".playweft");
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(resolve(metaDir, "last-run.json"), JSON.stringify(summary), "utf8");
  } catch {
    // Read-only working directories may skip optional run summary persistence.
  }

  if (isAiReporter) {
    console.log(
      `playweft: ${passed} passed` +
        (flaky > 0 ? `, ${flaky} flaky` : "") +
        (skipped > 0 ? `, ${skipped} skipped` : "") +
        (failed > 0 ? `, ${failed} failed` : "") +
        ` (${(durationMs / 1000).toFixed(2)}s)`,
    );
  } else if (!isJsonlReporter) {
    console.log(
      `\n  ${passed} passed` +
        (flaky > 0 ? `, ${flaky} flaky` : "") +
        (skipped > 0 ? `, ${skipped} skipped` : "") +
        (failed > 0 ? `, ${failed} failed` : "") +
        ` (${(durationMs / 1000).toFixed(2)}s)`,
    );
  }

  return summary;
}

function emitFlakyRejectedDiagnostic(
  t: CollectedTest,
  unit: WorkUnit,
  cwd: string,
  runId: string,
  shardStr: string,
  attempt: number,
  writeDiagnostic: (frame: Record<string, unknown>) => void,
): void {
  writeDiagnostic({
    schema_version: 1,
    run_id: runId,
    project_idx: unit.projectIdx,
    project_name: unit.projectName,
    shard: shardStr,
    test_uid: t.id,
    attempt,
    is_final_attempt: true,
    status: "flaky_failed",
    truncated: false,
    location: relative(cwd, t.file),
    test_title: t.titlePath.join(" > "),
    failed_op: "retry_policy",
    error_code: "FLAKY_TEST_REJECTED",
    untrusted_evidence: {
      correlated_events: [
        {
          dt_ms: 0,
          kind: "flaky_policy",
          summary: `Passed on retry attempt ${attempt} while failOnFlakyTests is enabled`,
        },
      ],
      aria_snapshot: {
        state: "unavailable",
        scope: "none",
        reason: "page_closed",
        nodes: [],
      },
    },
  });
}

let nextSuiteScopeSeq = 1;

async function executeWorkUnitInLanes(
  unit: WorkUnit,
  getLane: () => TerminableWorkerLane,
  replaceQuarantinedLane: () => Promise<TerminableWorkerLane>,
  isCancelled: () => boolean,
  cwd: string,
  runId: string,
  shardStr: string,
  expectTimeout: number,
  failOnFlaky: boolean,
  writeDiagnostic: (frame: Record<string, unknown>) => void,
): Promise<{
  passed: number;
  failed: number;
  flaky: number;
  skipped: number;
  results: RunTestResultRecord[];
}> {
  const unitMeta: WorkUnitMeta = {
    projectIdx: unit.projectIdx,
    projectName: unit.projectName,
    projectUse: unit.projectUse,
    projectRetries: unit.projectRetries,
    projectTimeout: unit.projectTimeout,
    serialGroup: unit.serialGroup,
    lockKey: unit.lockKey,
    quietPass: unit.quietPass,
    outputDir: unit.outputDir,
  };

  const reportCleanupFailure = (t: CollectedTest, attempt: number, rawErr: string) => {
    const safeMsg = redactSensitiveNative(rawErr);
    console.error(
      `  ✗ [${unit.projectName}] cleanup failed for ${relative(cwd, t.file)} › ${t.titlePath.join(" › ")}:\n    ${safeMsg}`,
    );
    writeDiagnostic({
      schema_version: 1,
      run_id: runId,
      project_idx: unit.projectIdx,
      project_name: unit.projectName,
      shard: shardStr,
      test_uid: t.id,
      attempt,
      is_final_attempt: true,
      status: "failed",
      truncated: false,
      location: relative(cwd, t.file),
      test_title: t.titlePath.join(" > "),
      failed_op: "cleanup",
      error_code: "CLEANUP_INFRASTRUCTURE_ERROR",
      untrusted_evidence: {
        correlated_events: [
          {
            dt_ms: 0,
            kind: "cleanup_error",
            summary: safeMsg,
          },
        ],
        aria_snapshot: {
          state: "unavailable",
          scope: "none",
          reason: "page_closed",
          nodes: [],
        },
      },
    });
  };

  const formatIndeterminateMsg = (hook: string, context: string): string =>
    hook === "fixture:teardown"
      ? `Indeterminate fixture teardown ${context}`
      : `Indeterminate afterEach hook '${hook}' ${context}`;

  const runBoundedEmergencyAfterEach = async (
    initialLane: TerminableWorkerLane,
    t: CollectedTest,
    attempt: number,
    initialHookKeys: string[],
  ): Promise<{ lane: TerminableWorkerLane; error: string | null }> => {
    let lane = initialLane;
    let firstErr: string | null = null;
    let hops = 0;
    // Dispatch ONE hook per RPC (`R9-P1-02`) so each hook gets its own independent `TEARDOWN_TIMEOUT_MS + 2s`
    // watchdog budget, catch RPC watchdog rejections without cancelling sibling work, and cap replacements at 3 hops.
    for (let i = 0; i < initialHookKeys.length; i++) {
      const hookKey = initialHookKeys[i]!;
      if (isCancelled()) throw new RunCancelledError();
      let needReplace: boolean;
      try {
        const res = await lane.runAfterEach({
          unit: unitMeta,
          file: t.file,
          testId: t.id,
          attempt,
          expectTimeout,
          hookKeys: [hookKey],
        });
        firstErr ??= res.error;
        needReplace = res.quarantined;
      } catch (err) {
        if (isCancelled() || err instanceof RunCancelledError) throw new RunCancelledError();
        lane.quarantined = true;
        needReplace = true;
        firstErr ??= `Indeterminate afterEach hook '${hookKey}' failed during clean-lane recovery: ${err instanceof Error ? err.message : String(err)}`;
      }
      if (needReplace) {
        if (hops >= 3) {
          lane.terminateHard();
          const remaining = initialHookKeys.slice(i + 1);
          if (remaining.length > 0) {
            firstErr ??= `Emergency cleanup hop limit exceeded; skipped remaining hooks [${remaining.join(", ")}]`;
          }
          break;
        }
        hops += 1;
        lane = await replaceQuarantinedLane();
      }
    }
    return { lane, error: firstErr };
  };

  const runPendingAfterAllOnLane = async (
    lane: TerminableWorkerLane,
    t: CollectedTest,
    attempt: number,
    pendingIds: number[],
  ): Promise<string | null> => {
    if (pendingIds.length === 0) return null;
    const toRun = pendingIds.splice(0);
    if (lane.quarantined) {
      return `Emergency cleanup replacement budget exhausted; abandoned pending afterAll for suites [${toRun.join(", ")}]`;
    }
    return lane.runAfterAllForSuites(t.file, toRun, unit.projectName, unit.projectTimeout);
  };

  if (unit.serialGroup) {
    let hadGroupCleanupFailure = false;
    const everFailedByTestId = new Set<string>();
    for (let attempt = 1; attempt <= unit.projectRetries + 1; attempt++) {
      const isFinalAttempt = attempt === unit.projectRetries + 1;
      let groupFailed = false;
      let attemptPassed = 0;
      let attemptSkipped = 0;
      let lastExecutedTest = unit.tests[0]!;
      const attemptOutcomeByTestId = new Map<string, "passed" | "failed" | "skipped">();
      const scopeKey = `scope_${nextSuiteScopeSeq++}`;
      const scopePendingAfterAllSuiteIds: number[] = [];

      for (const t of unit.tests) {
        if (groupFailed) {
          attemptSkipped += 1;
          attemptOutcomeByTestId.set(t.id, "skipped");
          continue;
        }
        lastExecutedTest = t;
        const curLane = getLane();
        let outcome: "passed" | "failed" | "skipped";
        let testCleanupFailed = false;
        let needsAfterEach = false;
        let pendingAfterEachKeys: string[] = [];
        try {
          if (isCancelled()) throw new RunCancelledError();
          const res = await curLane.runCase({
            unit: unitMeta,
            file: t.file,
            testId: t.id,
            attempt,
            isFinalAttempt,
            expectTimeout,
            cwd,
            runId,
            shardStr,
            suiteScopeKey: scopeKey,
            caseTimeoutMs: effectiveCaseTimeout(t, unit.projectTimeout),
          });
          for (const frame of res.diagnostics) {
            writeDiagnostic(frame);
          }
          outcome = res.outcome;
          needsAfterEach = res.needsAfterEach;
          pendingAfterEachKeys = res.pendingAfterEachKeys;
          if (res.indeterminateHook) {
            groupFailed = true;
            hadGroupCleanupFailure = true;
            testCleanupFailed = true;
            reportCleanupFailure(
              t,
              attempt,
              formatIndeterminateMsg(res.indeterminateHook, "timed out inside poisoned Worker"),
            );
          }
          for (const sid of res.pendingAfterAllSuiteIds) {
            if (!scopePendingAfterAllSuiteIds.includes(sid)) {
              scopePendingAfterAllSuiteIds.push(sid);
            }
          }
        } catch (err) {
          if (isCancelled() || err instanceof RunCancelledError) {
            throw new RunCancelledError();
          }
          curLane.quarantined = true;
          outcome = "failed";
          const lc = (err as Error & { lifecycle?: LifecycleCheckpoint }).lifecycle;
          let emittedIndeterminate = false;
          if (lc) {
            for (const sid of lc.pendingAfterAllSuiteIds) {
              if (!scopePendingAfterAllSuiteIds.includes(sid)) {
                scopePendingAfterAllSuiteIds.push(sid);
              }
            }
            if (lc.indeterminateHook) {
              hadGroupCleanupFailure = true;
              emittedIndeterminate = true;
              reportCleanupFailure(
                t,
                attempt,
                formatIndeterminateMsg(
                  lc.indeterminateHook,
                  "interrupted by hard Worker termination",
                ),
              );
              pendingAfterEachKeys = lc.pendingAfterEachKeys.filter(
                (k) => k !== lc.indeterminateHook,
              );
            } else {
              pendingAfterEachKeys = lc.pendingAfterEachKeys;
            }
            needsAfterEach = pendingAfterEachKeys.length > 0;
          }
          if (isFinalAttempt && !emittedIndeterminate) {
            const rpcMsg = redactSensitiveNative(err instanceof Error ? err.message : String(err));
            writeDiagnostic({
              schema_version: 1,
              run_id: runId,
              project_idx: unit.projectIdx,
              project_name: unit.projectName,
              shard: shardStr,
              test_uid: t.id,
              attempt,
              is_final_attempt: true,
              status: "failed",
              truncated: false,
              location: relative(cwd, t.file),
              test_title: t.titlePath.join(" > "),
              failed_op: "worker_rpc",
              error_code: rpcMsg.includes("timed out") ? "TIMEOUT" : "WORKER_RPC_ERROR",
              untrusted_evidence: {
                correlated_events: [
                  {
                    dt_ms: 0,
                    kind: "worker_rpc_error",
                    summary: rpcMsg.slice(0, 240),
                  },
                ],
                aria_snapshot: {
                  state: "unavailable",
                  scope: "none",
                  reason: "page_closed",
                  nodes: [],
                },
              },
            });
          }
        }
        if (outcome === "passed") {
          attemptPassed += 1;
        } else if (outcome === "skipped") {
          attemptSkipped += 1;
        } else {
          groupFailed = true;
        }
        if (curLane.quarantined) {
          if (isCancelled()) throw new RunCancelledError();
          // Immediately terminate poisoned Worker BEFORE running external afterEach/afterAll (`R4-P1-06` & `R6-P1-02`).
          let freshLane = await replaceQuarantinedLane();
          if (needsAfterEach) {
            const aeRes = await runBoundedEmergencyAfterEach(
              freshLane,
              t,
              attempt,
              pendingAfterEachKeys,
            );
            freshLane = aeRes.lane;
            if (aeRes.error) {
              groupFailed = true;
              hadGroupCleanupFailure = true;
              testCleanupFailed = true;
              reportCleanupFailure(t, attempt, aeRes.error);
            }
          }
          const aaErr = await runPendingAfterAllOnLane(
            freshLane,
            t,
            attempt,
            scopePendingAfterAllSuiteIds,
          );
          if (aaErr) {
            groupFailed = true;
            hadGroupCleanupFailure = true;
            testCleanupFailed = true;
            reportCleanupFailure(t, attempt, aaErr);
          }
        }
        const effectiveTestOutcome: "passed" | "failed" | "skipped" =
          testCleanupFailed || outcome === "failed" ? "failed" : outcome;
        attemptOutcomeByTestId.set(t.id, effectiveTestOutcome);
        if (effectiveTestOutcome === "failed") {
          everFailedByTestId.add(t.id);
        }
      }

      let afterAllErr: string | null;
      try {
        afterAllErr = await getLane().finishSuiteScope(
          scopeKey,
          unit.projectName,
          unit.projectTimeout,
        );
      } catch (scopeRpcErr) {
        if (isCancelled() || scopeRpcErr instanceof RunCancelledError) {
          throw new RunCancelledError();
        }
        getLane().quarantined = true;
        afterAllErr = scopeRpcErr instanceof Error ? scopeRpcErr.message : String(scopeRpcErr);
      }
      scopePendingAfterAllSuiteIds.length = 0;
      if (afterAllErr) {
        groupFailed = true;
        hadGroupCleanupFailure = true;
        attemptOutcomeByTestId.set(lastExecutedTest.id, "failed");
        everFailedByTestId.add(lastExecutedTest.id);
        reportCleanupFailure(lastExecutedTest, attempt, afterAllErr);
      }

      const buildSerialRecords = (rejectFlaky: boolean): RunTestResultRecord[] => {
        const out: RunTestResultRecord[] = [];
        for (const st of unit.tests) {
          const raw = attemptOutcomeByTestId.get(st.id) ?? "skipped";
          let status: RunTestResultRecord["status"];
          if (raw === "skipped") {
            status = "skipped";
          } else if (raw === "failed") {
            status = "failed";
          } else if (everFailedByTestId.has(st.id)) {
            status = rejectFlaky ? "failed" : "flaky";
          } else {
            status = "passed";
          }
          out.push({
            project: unit.projectName,
            file: relative(cwd, st.file),
            titlePath: st.titlePath,
            status,
          });
        }
        return out;
      };

      if (!groupFailed && !hadGroupCleanupFailure) {
        if (attempt > 1) {
          if (failOnFlaky) {
            emitFlakyRejectedDiagnostic(
              lastExecutedTest,
              unit,
              cwd,
              runId,
              shardStr,
              attempt,
              writeDiagnostic,
            );
            return {
              passed: 0,
              failed: 1,
              flaky: 1,
              skipped: attemptSkipped,
              results: buildSerialRecords(true),
            };
          }
          return {
            passed: attemptPassed,
            failed: 0,
            flaky: 1,
            skipped: attemptSkipped,
            results: buildSerialRecords(false),
          };
        }
        return {
          passed: attemptPassed,
          failed: 0,
          flaky: 0,
          skipped: attemptSkipped,
          results: buildSerialRecords(false),
        };
      }

      if (isFinalAttempt) {
        // Ensure serial outcome totals never exceed `unit.tests.length` when a cleanup failure is latched (`R7-P2-02` & `R8-P2-01`).
        const adjustedPassed =
          attemptPassed > 0 && attemptPassed + attemptSkipped >= unit.tests.length
            ? attemptPassed - 1
            : attemptPassed;
        return {
          passed: adjustedPassed,
          failed: 1,
          flaky: 0,
          skipped: attemptSkipped,
          results: buildSerialRecords(false),
        };
      }
      if (getLane().quarantined) {
        await replaceQuarantinedLane();
      }
    }
  }

  let passed = 0;
  let failed = 0;
  let flaky = 0;
  let skipped = 0;
  const results: RunTestResultRecord[] = [];
  let scopeKey = `scope_${nextSuiteScopeSeq++}`;
  const scopePendingAfterAllSuiteIds: number[] = [];
  let scopeFinishedInline = false;
  let inlineScopeError: string | null = null;

  for (let tIdx = 0; tIdx < unit.tests.length; tIdx++) {
    const t = unit.tests[tIdx]!;
    if (t.skip) {
      skipped += 1;
      results.push({
        project: unit.projectName,
        file: relative(cwd, t.file),
        titlePath: t.titlePath,
        status: "skipped",
      });
      continue;
    }
    const isLastUnitTest = tIdx === unit.tests.length - 1;
    const maxRetries =
      [...t.suiteChain].reverse().find((s) => s.retries !== undefined)?.retries ??
      unit.projectRetries;

    let hadTestCleanupFailure = false;
    for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
      const isFinal = attempt === maxRetries + 1;
      if (getLane().quarantined) {
        await replaceQuarantinedLane();
        scopeKey = `scope_${nextSuiteScopeSeq++}`;
      }
      const curLane = getLane();
      let outcome: "passed" | "failed" | "skipped";
      let needsAfterEach = false;
      let pendingAfterEachKeys: string[] = [];
      try {
        if (isCancelled()) throw new RunCancelledError();
        const res = await curLane.runCase({
          unit: unitMeta,
          file: t.file,
          testId: t.id,
          attempt,
          isFinalAttempt: isFinal,
          expectTimeout,
          cwd,
          runId,
          shardStr,
          suiteScopeKey: scopeKey,
          caseTimeoutMs: effectiveCaseTimeout(t, unit.projectTimeout),
          finishScope: isLastUnitTest,
        });
        for (const frame of res.diagnostics) {
          writeDiagnostic(frame);
        }
        outcome = res.outcome;
        needsAfterEach = res.needsAfterEach;
        pendingAfterEachKeys = res.pendingAfterEachKeys;
        if (res.scopeFinished) {
          scopeFinishedInline = true;
          inlineScopeError = res.scopeError;
          scopePendingAfterAllSuiteIds.length = 0;
          for (const sid of res.pendingAfterAllSuiteIds) {
            scopePendingAfterAllSuiteIds.push(sid);
          }
        }
        if (res.indeterminateHook) {
          outcome = "failed";
          hadTestCleanupFailure = true;
          reportCleanupFailure(
            t,
            attempt,
            formatIndeterminateMsg(res.indeterminateHook, "timed out inside poisoned Worker"),
          );
        }
        if (!res.scopeFinished) {
          for (const sid of res.pendingAfterAllSuiteIds) {
            if (!scopePendingAfterAllSuiteIds.includes(sid)) {
              scopePendingAfterAllSuiteIds.push(sid);
            }
          }
        }
      } catch (err) {
        if (isCancelled() || err instanceof RunCancelledError) {
          throw new RunCancelledError();
        }
        curLane.quarantined = true;
        outcome = "failed";
        const lc = (err as Error & { lifecycle?: LifecycleCheckpoint }).lifecycle;
        let emittedIndeterminate = false;
        if (lc) {
          if (lc.indeterminateHook?.startsWith("afterAll:")) {
            // Fused `afterAll` already popped started suites from `lc.pendingAfterAllSuiteIds` (`P1-09`)!
            scopeFinishedInline = true;
            scopePendingAfterAllSuiteIds.length = 0;
            for (const sid of lc.pendingAfterAllSuiteIds) {
              scopePendingAfterAllSuiteIds.push(sid);
            }
          } else {
            for (const sid of lc.pendingAfterAllSuiteIds) {
              if (!scopePendingAfterAllSuiteIds.includes(sid)) {
                scopePendingAfterAllSuiteIds.push(sid);
              }
            }
          }
          if (lc.indeterminateHook) {
            hadTestCleanupFailure = true;
            emittedIndeterminate = true;
            reportCleanupFailure(
              t,
              attempt,
              formatIndeterminateMsg(
                lc.indeterminateHook,
                "interrupted by hard Worker termination",
              ),
            );
            pendingAfterEachKeys = lc.pendingAfterEachKeys.filter(
              (k) => k !== lc.indeterminateHook,
            );
          } else {
            pendingAfterEachKeys = lc.pendingAfterEachKeys;
          }
          needsAfterEach = pendingAfterEachKeys.length > 0;
        }
        if (isFinal && !emittedIndeterminate) {
          const rpcMsg = redactSensitiveNative(err instanceof Error ? err.message : String(err));
          writeDiagnostic({
            schema_version: 1,
            run_id: runId,
            project_idx: unit.projectIdx,
            project_name: unit.projectName,
            shard: shardStr,
            test_uid: t.id,
            attempt,
            is_final_attempt: true,
            status: "failed",
            truncated: false,
            location: relative(cwd, t.file),
            test_title: t.titlePath.join(" > "),
            failed_op: "worker_rpc",
            error_code: rpcMsg.includes("timed out") ? "TIMEOUT" : "WORKER_RPC_ERROR",
            untrusted_evidence: {
              correlated_events: [
                {
                  dt_ms: 0,
                  kind: "worker_rpc_error",
                  summary: rpcMsg.slice(0, 240),
                },
              ],
              aria_snapshot: {
                state: "unavailable",
                scope: "none",
                reason: "page_closed",
                nodes: [],
              },
            },
          });
        }
      }
      if (curLane.quarantined) {
        if (isCancelled()) throw new RunCancelledError();
        // Immediately kill poisoned Worker BEFORE running external afterEach/afterAll (`R4-P1-06` & `R6-P1-02`).
        if (
          needsAfterEach ||
          scopePendingAfterAllSuiteIds.length > 0 ||
          !isFinal ||
          tIdx + 1 < unit.tests.length
        ) {
          let freshLane = await replaceQuarantinedLane();
          scopeKey = `scope_${nextSuiteScopeSeq++}`;
          if (needsAfterEach) {
            const aeRes = await runBoundedEmergencyAfterEach(
              freshLane,
              t,
              attempt,
              pendingAfterEachKeys,
            );
            freshLane = aeRes.lane;
            if (aeRes.error) {
              outcome = "failed";
              hadTestCleanupFailure = true;
              reportCleanupFailure(t, attempt, aeRes.error);
            }
          }
          const aaErr = await runPendingAfterAllOnLane(
            freshLane,
            t,
            attempt,
            scopePendingAfterAllSuiteIds,
          );
          if (aaErr) {
            hadTestCleanupFailure = true;
            reportCleanupFailure(t, attempt, aaErr);
          }
        } else {
          curLane.terminateHard();
        }
      }
      if (outcome === "skipped") {
        // Unresolved cleanup infrastructure failure overrides a subsequent skipped retry (`R7-P1-02`)!
        if (hadTestCleanupFailure) {
          failed += 1;
          results.push({
            project: unit.projectName,
            file: relative(cwd, t.file),
            titlePath: t.titlePath,
            status: "failed",
          });
        } else {
          skipped += 1;
          results.push({
            project: unit.projectName,
            file: relative(cwd, t.file),
            titlePath: t.titlePath,
            status: "skipped",
          });
        }
        break;
      }
      if (outcome === "passed") {
        // Never allow a passing retry to silently swallow an unresolved cleanup failure (`R6-P1-04`)!
        if (hadTestCleanupFailure) {
          failed += 1;
          results.push({
            project: unit.projectName,
            file: relative(cwd, t.file),
            titlePath: t.titlePath,
            status: "failed",
          });
          break;
        }
        if (attempt > 1) {
          flaky += 1;
          if (failOnFlaky) {
            failed += 1;
            emitFlakyRejectedDiagnostic(t, unit, cwd, runId, shardStr, attempt, writeDiagnostic);
            results.push({
              project: unit.projectName,
              file: relative(cwd, t.file),
              titlePath: t.titlePath,
              status: "failed",
            });
          } else {
            passed += 1;
            results.push({
              project: unit.projectName,
              file: relative(cwd, t.file),
              titlePath: t.titlePath,
              status: "flaky",
            });
          }
        } else {
          passed += 1;
          results.push({
            project: unit.projectName,
            file: relative(cwd, t.file),
            titlePath: t.titlePath,
            status: "passed",
          });
        }
        break;
      }
      if (isFinal) {
        failed += 1;
        results.push({
          project: unit.projectName,
          file: relative(cwd, t.file),
          titlePath: t.titlePath,
          status: "failed",
        });
        break;
      }
    }
  }

  let afterAllErr: string | null;
  if (scopeFinishedInline) {
    afterAllErr = inlineScopeError;
  } else {
    try {
      afterAllErr = await getLane().finishSuiteScope(
        scopeKey,
        unit.projectName,
        unit.projectTimeout,
      );
    } catch (scopeRpcErr) {
      if (isCancelled() || scopeRpcErr instanceof RunCancelledError) {
        throw new RunCancelledError();
      }
      getLane().quarantined = true;
      afterAllErr = scopeRpcErr instanceof Error ? scopeRpcErr.message : String(scopeRpcErr);
    }
  }
  scopePendingAfterAllSuiteIds.length = 0;
  if (afterAllErr) {
    failed += 1;
    const repTest = unit.tests[unit.tests.length - 1];
    if (repTest) {
      reportCleanupFailure(repTest, 1, afterAllErr);
    } else {
      const redacted = redactSensitiveNative(afterAllErr);
      console.error(`  ✗ [${unit.projectName}] afterAll hook failed:\n    ${redacted}`);
      writeDiagnostic({
        schema_version: 1,
        run_id: runId,
        project_idx: unit.projectIdx,
        project_name: unit.projectName,
        shard: shardStr,
        test_uid: "suite-after-all",
        attempt: 1,
        is_final_attempt: true,
        status: "failed",
        truncated: false,
        location: "<afterAll>",
        test_title: "afterAll hook",
        failed_op: "cleanup",
        error_code: "CLEANUP_INFRASTRUCTURE_ERROR",
        untrusted_evidence: {
          correlated_events: [
            {
              dt_ms: 0,
              kind: "cleanup_error",
              summary: redacted.slice(0, 240),
            },
          ],
          aria_snapshot: {
            state: "unavailable",
            scope: "none",
            reason: "page_closed",
            nodes: [],
          },
        },
      });
    }
  }
  return { passed, failed, flaky, skipped, results };
}
