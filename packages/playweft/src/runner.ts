import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { dirname, relative, resolve } from "node:path";
import type { Writable } from "node:stream";
import { setDefaultExpectTimeout, withSoftErrorCollector } from "./expect";
import {
  encodeDiagnosticJsonlNative,
  encodeDiagnosticYamlNative,
  NativeEngine,
  type PortClient,
  redactSensitiveNative,
  resolveWatchdogBinPath,
} from "./ffi-client";
import { globToRegExp } from "./glob";
import { MICROKERNEL_SOURCE } from "./injected-microkernel";
import { APIRequestContext } from "./network";
import { BrowserContext, Page } from "./page";
import { Opcode } from "./protocol";
import {
  type CollectedTest,
  collectTestsFromFile,
  extractFixtureNames,
  type FixtureDefFn,
  runWithRuntimeTestInfo,
  type SuiteNode,
  type TestInfo,
  TestSkippedSignal,
} from "./test-api";
import type {
  PlaywrightProjectConfig,
  PlaywrightTestConfig,
  UseOptions,
  WebServerConfig,
} from "./types";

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
  cwd?: string;
}

export interface RunSummary {
  runId: string;
  passed: number;
  failed: number;
  flaky: number;
  skipped: number;
  durationMs: number;
  peakActiveLeases?: number;
  failureFramesPath: string | null;
  failureYamlPath: string | null;
}

const TEARDOWN_TIMEOUT_MS = 5_000;

interface WorkUnit {
  projectIdx: number;
  projectName: string;
  projectUse: UseOptions;
  projectRetries: number;
  projectTimeout: number;
  serialGroup: boolean;
  lockKey?: string;
  tests: CollectedTest[];
}

interface WorkerFixtureEntry {
  value: any;
  teardown: () => Promise<void>;
}

interface WorkerSlot {
  port: PortClient;
  projectIdx: number | null;
  workerFixtures: Map<number, WorkerFixtureEntry>;
  quarantined: boolean;
}

function withBoundedTeardown<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
        Math.max(50, timeoutMs),
      );
    }),
  ]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

export function parseWorkerSetting(
  raw: number | string | undefined,
  cpuCount = Math.max(1, cpus().length),
): number | undefined {
  if (raw === undefined || raw === "auto") {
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
  const globalCap =
    parseWorkerSetting(cliWorkers, cpuCount) ??
    parseWorkerSetting(configWorkers, cpuCount) ??
    defaultAuto;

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
    matchers.length > 0 ? "**/*.{ts,tsx,js,jsx,mjs}" : "**/*.{spec,test}.{ts,tsx,js,jsx,mjs}";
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
        tests: currentOrderedBatch,
      });
      currentOrderedBatch = [];
    }
  };

  const flushSerial = () => {
    if (currentSerialTests.length > 0) {
      units.push({
        projectIdx,
        projectName: proj.name,
        projectUse: mergedUse,
        projectRetries: currentSerialSuite?.retries ?? defaultRetries,
        projectTimeout: currentSerialSuite?.timeout ?? defaultTimeout,
        serialGroup: true,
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

    if (innermostMode === "parallel" && !t.lock) {
      flushOrdered();
      units.push({
        projectIdx,
        projectName: proj.name,
        projectUse: mergedUse,
        projectRetries: defaultRetries,
        projectTimeout: defaultTimeout,
        serialGroup: false,
        tests: [t],
      });
    } else if (t.lock) {
      flushOrdered();
      units.push({
        projectIdx,
        projectName: proj.name,
        projectUse: mergedUse,
        projectRetries: defaultRetries,
        projectTimeout: defaultTimeout,
        serialGroup: false,
        lockKey: t.lock,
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
          if (Date.now() >= deadline) {
            throw new Error(`webServer readiness timed out waiting for ${probeUrl}`);
          }
          await Bun.sleep(100);
        }
      }
    }
  } catch (err) {
    await unwindAll();
    throw err;
  }

  return unwindAll;
}

class AttemptDeadlineController {
  private readonly startedAt = performance.now();
  private timeoutMs: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private settled = false;
  public timedOut = false;
  private rejectFn!: (err: Error) => void;
  private readonly abortHooks: Array<() => void> = [];
  readonly promise: Promise<never>;

  constructor(initialTimeoutMs: number) {
    this.timeoutMs = initialTimeoutMs;
    this.promise = new Promise<never>((_, reject) => {
      this.rejectFn = reject;
    });
    this.schedule();
  }

  onAbort(fn: () => void): void {
    if (this.timedOut) {
      fn();
    } else {
      this.abortHooks.push(fn);
    }
  }

  reschedule(nextTimeoutMs: number): void {
    if (this.settled) return;
    this.timeoutMs = nextTimeoutMs;
    this.schedule();
  }

  private schedule(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.settled || this.timeoutMs <= 0) {
      return;
    }
    const elapsed = performance.now() - this.startedAt;
    const rem = this.timeoutMs - elapsed;
    if (rem <= 0) {
      this.fire();
      return;
    }
    this.timer = setTimeout(() => this.fire(), Math.max(1, Math.ceil(rem)));
  }

  private fire(): void {
    if (this.settled) return;
    this.settled = true;
    this.timedOut = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    for (const hook of this.abortHooks) {
      try {
        hook();
      } catch {
        // ignore abort hook errors
      }
    }
    this.rejectFn(new Error(`Test timeout of ${this.timeoutMs}ms exceeded`));
  }

  dispose(): void {
    this.settled = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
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

  // Step 1: Collect primary tests first under CLI file filters, `--grep`, and `--shard` (`R2-P1-11`).
  const fullyParallel = Boolean(cli.fullyParallel ?? config.fullyParallel);
  const collectForProject = async (
    pIdx: number,
    proj: PlaywrightProjectConfig,
    exemptFromPrimaryFilters: boolean,
  ): Promise<{
    units: WorkUnit[];
    listed: Array<{ project: string; file: string; titlePath: string[] }>;
    hasOnly: boolean;
  }> => {
    const testDir = resolve(configDir, proj.testDir ?? config.testDir ?? ".");
    const files = discoverSpecFiles(
      testDir,
      exemptFromPrimaryFilters ? [] : cli.fileFilters,
      exemptFromPrimaryFilters ? undefined : cli.shard,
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
      const collected = await collectTestsFromFile(file);
      let tests = collected.tests;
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
        ...buildWorkUnitsForFile(pIdx, proj, mergedUse, retries, pTimeout, fullyParallel, tests),
      );
    }
    return {
      units: units.filter((u) => u.tests.length > 0),
      listed,
      hasOnly,
    };
  };

  const primaryCollectedByName = new Map<string, Awaited<ReturnType<typeof collectForProject>>>();
  for (const proj of primaryProjects) {
    primaryCollectedByName.set(proj.name, await collectForProject(0, proj, false));
  }

  // Step 2: Expand transitive dependency projects ONLY for primary projects that actually matched >=1 test (`R2-P1-11`).
  const matchedPrimaryNames = new Set<string>();
  for (const [name, col] of primaryCollectedByName) {
    if (col.units.length > 0) {
      matchedPrimaryNames.add(name);
    }
  }

  const requiredDependencyNames = new Set<string>();
  const neededProjectNames = new Set<string>(matchedPrimaryNames);
  let expandedDeps = true;
  while (expandedDeps) {
    expandedDeps = false;
    for (const p of rawProjects) {
      if (neededProjectNames.has(p.name)) {
        for (const dep of p.dependencies ?? []) {
          const depProj = rawProjects.find((cand) => cand.name === dep);
          if (!depProj) {
            throw new Error(
              `Dependency project '${dep}' required by '${p.name}' not found in configuration`,
            );
          }
          if (!isChromiumProject(depProj)) {
            throw new Error(
              `Dependency project '${dep}' required by '${p.name}' uses unsupported non-Chromium browser`,
            );
          }
          if (!requiredDependencyNames.has(dep)) {
            requiredDependencyNames.add(dep);
            expandedDeps = true;
          }
          if (!neededProjectNames.has(dep)) {
            neededProjectNames.add(dep);
            expandedDeps = true;
          }
        }
      }
    }
  }

  const activeProjects =
    neededProjectNames.size > 0
      ? rawProjects.filter((p) => neededProjectNames.has(p.name) && isChromiumProject(p))
      : primaryProjects;

  const projectWaves = buildProjectWaves(activeProjects);
  const cpuCount = Math.max(1, cpus().length);
  const { globalCap, projectCaps } = resolveDualWorkerCaps(
    cli.workers,
    config.workers,
    activeProjects,
    cpuCount,
  );

  const wsList = config.webServer
    ? Array.isArray(config.webServer)
      ? config.webServer
      : [config.webServer]
    : [];
  let engine: NativeEngine | null = null;
  if (!cli.listOnly && matchedPrimaryNames.size > 0) {
    const totalMemMb = Math.round(totalmem() / (1024 * 1024));
    const rendererLimit = Math.max(1, globalCap);
    engine = new NativeEngine({
      renderer_limit: rendererLimit,
      warm_target: 1,
      default_timeout_ms: defaultTimeout,
      microkernel_source: MICROKERNEL_SOURCE,
      lazy_browser: false,
      cpu_cores: cpuCount,
      total_mem_mb: totalMemMb,
      global_workers_cap: globalCap,
      has_local_server: wsList.length > 0,
    });
  }

  let stopWebServers: (() => Promise<void>) | null = null;
  let peakActiveLeases = 0;
  const idleSlots: WorkerSlot[] = [];
  const teardownWorkerFixtures = async (slot: WorkerSlot): Promise<unknown[]> => {
    const errs: unknown[] = [];
    for (const entry of [...slot.workerFixtures.values()].reverse()) {
      try {
        await withBoundedTeardown(entry.teardown(), TEARDOWN_TIMEOUT_MS, "Worker fixture teardown");
      } catch (e) {
        errs.push(e);
      }
    }
    slot.workerFixtures.clear();
    slot.projectIdx = null;
    return errs;
  };
  const closeWorkerSlot = async (slot: WorkerSlot): Promise<unknown[]> => {
    const errs = await teardownWorkerFixtures(slot);
    slot.port.close();
    return errs;
  };
  let passed = 0;
  let failed = 0;
  let flaky = 0;
  let skipped = 0;
  let runId = "run_init";
  let failureFramesPath: string | null = null;
  let failureYamlPath: string | null = null;

  try {
    const unitsByProject = new Map<number, WorkUnit[]>();
    const allListedTests: Array<{ project: string; file: string; titlePath: string[] }> = [];
    let sawOnly = false;

    for (let pIdx = 0; pIdx < activeProjects.length; pIdx++) {
      const proj = activeProjects[pIdx]!;
      const isRequiredDep = requiredDependencyNames.has(proj.name);
      const col = isRequiredDep
        ? await collectForProject(pIdx, proj, true)
        : await collectForProject(pIdx, proj, false);
      if (col.hasOnly) {
        sawOnly = true;
      }
      allListedTests.push(...col.listed);
      if (isRequiredDep && col.units.length === 0) {
        throw new Error(`Dependency setup project '${proj.name}' produced zero runnable tests`);
      }
      unitsByProject.set(pIdx, col.units);
    }

    if (sawOnly) {
      if (cli.forbidOnly || config.forbidOnly || process.env.CI) {
        throw new Error("test.only is forbidden when forbidOnly or CI is enabled");
      }
      for (const [pIdx, list] of unitsByProject.entries()) {
        const projName = activeProjects[pIdx]?.name ?? "";
        const listHasOnly = list.some((u) => u.tests.some((t) => t.only));
        // Do not strip required dependency setup units unless `.only` was placed inside that setup project itself!
        if (requiredDependencyNames.has(projName) && !listHasOnly) {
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

    runId = `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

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
    };

    const createFreshSlot = (projectIdx: number): WorkerSlot => ({
      port: engine!.openPort(),
      projectIdx,
      workerFixtures: new Map(),
      quarantined: false,
    });

    const acquireSlotForProject = async (projectIdx: number): Promise<WorkerSlot> => {
      const matchingIdx = idleSlots.findIndex((s) => s.projectIdx === projectIdx);
      if (matchingIdx !== -1) {
        return idleSlots.splice(matchingIdx, 1)[0]!;
      }
      const reused = idleSlots.pop();
      if (reused) {
        if (reused.projectIdx !== null && reused.projectIdx !== projectIdx) {
          const errs = await teardownWorkerFixtures(reused);
          if (errs.length > 0) {
            throw errs[0];
          }
        }
        reused.projectIdx = projectIdx;
        return reused;
      }
      return createFreshSlot(projectIdx);
    };

    const failedProjectNames = new Set<string>();
    let completedDeltaSinceTick = 0;

    for (const wave of projectWaves) {
      const waveUnits: WorkUnit[] = [];
      for (const pIdx of wave) {
        const proj = activeProjects[pIdx]!;
        const blockedDep = (proj.dependencies ?? []).find((d) => failedProjectNames.has(d));
        if (blockedDep) {
          for (const u of unitsByProject.get(pIdx) ?? []) {
            skipped += u.tests.length;
          }
          failedProjectNames.add(proj.name);
          continue;
        }
        waveUnits.push(...(unitsByProject.get(pIdx) ?? []));
      }
      if (waveUnits.length === 0) continue;

      const pendingUnits = [...waveUnits];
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
              if (cand.lockKey && heldLocks.has(cand.lockKey)) continue;

              pendingUnits.splice(i, 1);
              activeTotal += 1;
              activeByProjectIdx.set(cand.projectIdx, pActive + 1);
              if (cand.lockKey) heldLocks.add(cand.lockKey);
              dispatched = true;

              void (async () => {
                let slot = await acquireSlotForProject(cand.projectIdx);
                const replaceQuarantinedSlot = async (): Promise<WorkerSlot> => {
                  await closeWorkerSlot(slot).catch(() => {});
                  slot = createFreshSlot(cand.projectIdx);
                  return slot;
                };
                try {
                  const stats = await executeWorkUnit(
                    cand,
                    () => slot,
                    replaceQuarantinedSlot,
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
                  completedDeltaSinceTick += stats.passed + stats.failed;
                  if (stats.failed > 0) {
                    failedProjectNames.add(cand.projectName);
                  }
                  if (slot.quarantined) {
                    const errs = await closeWorkerSlot(slot);
                    if (errs.length > 0) {
                      failed += 1;
                      failedProjectNames.add(cand.projectName);
                    }
                  } else {
                    idleSlots.push(slot);
                  }
                } catch (err) {
                  await closeWorkerSlot(slot).catch(() => {});
                  finishWave(err);
                } finally {
                  activeTotal -= 1;
                  activeByProjectIdx.set(
                    cand.projectIdx,
                    Math.max(0, (activeByProjectIdx.get(cand.projectIdx) ?? 1) - 1),
                  );
                  if (cand.lockKey) heldLocks.delete(cand.lockKey);
                  pump();
                }
              })();
              break;
            }
          }
        };

        pump();
      });
    }

    for (const slot of idleSlots.splice(0)) {
      const errs = await closeWorkerSlot(slot);
      if (errs.length > 0) {
        failed += errs.length;
        for (const e of errs) {
          const msg = redactSensitiveNative(e instanceof Error ? e.message : String(e));
          console.error(`  ✗ [worker teardown] ${msg}`);
        }
      }
    }
    if (engine) {
      peakActiveLeases = engine.peakActiveLeases();
    }
  } finally {
    if (engine) {
      peakActiveLeases = Math.max(peakActiveLeases, engine.peakActiveLeases());
    }
    for (const slot of idleSlots.splice(0)) {
      await closeWorkerSlot(slot).catch(() => {});
    }
    engine?.shutdown();
    if (stopWebServers) {
      await stopWebServers();
    }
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
    failureFramesPath,
    failureYamlPath,
  };
  try {
    const metaDir = resolve(cwd, ".playweft");
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(resolve(metaDir, "last-run.json"), JSON.stringify(summary), "utf8");
  } catch {
    // Read-only working directories may skip optional run summary persistence.
  }

  console.log(
    `\n  ${passed} passed` +
      (flaky > 0 ? `, ${flaky} flaky` : "") +
      (skipped > 0 ? `, ${skipped} skipped` : "") +
      (failed > 0 ? `, ${failed} failed` : "") +
      ` (${(durationMs / 1000).toFixed(2)}s)`,
  );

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

async function executeWorkUnit(
  unit: WorkUnit,
  getSlot: () => WorkerSlot,
  replaceQuarantinedSlot: () => Promise<WorkerSlot>,
  cwd: string,
  runId: string,
  shardStr: string,
  expectTimeout: number,
  failOnFlaky: boolean,
  writeDiagnostic: (frame: Record<string, unknown>) => void,
): Promise<{ passed: number; failed: number; flaky: number; skipped: number }> {
  if (unit.serialGroup) {
    for (let attempt = 1; attempt <= unit.projectRetries + 1; attempt++) {
      const isFinalAttempt = attempt === unit.projectRetries + 1;
      let groupFailed = false;
      let attemptPassed = 0;
      let attemptSkipped = 0;
      let lastExecutedTest = unit.tests[0]!;
      const beforeAllDone = new Set<SuiteNode>();
      const afterAllPending: SuiteNode[] = [];

      for (const t of unit.tests) {
        if (groupFailed) {
          attemptSkipped += 1;
          continue;
        }
        lastExecutedTest = t;
        const curSlot = getSlot();
        const outcome = await executeSingleCase(
          t,
          unit,
          curSlot,
          cwd,
          runId,
          shardStr,
          attempt,
          isFinalAttempt,
          expectTimeout,
          beforeAllDone,
          afterAllPending,
          writeDiagnostic,
        );
        if (outcome === "passed") {
          attemptPassed += 1;
        } else if (outcome === "skipped") {
          attemptSkipped += 1;
        } else {
          groupFailed = true;
        }
        if (curSlot.quarantined && !isFinalAttempt) {
          await replaceQuarantinedSlot();
        }
      }

      const afterAllErr = await runSuiteAfterAllHooks(
        afterAllPending,
        unit.projectName,
        unit.projectTimeout,
      );
      if (afterAllErr) {
        groupFailed = true;
      }

      if (!groupFailed) {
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
            return { passed: 0, failed: 1, flaky: 1, skipped: attemptSkipped };
          }
          return { passed: attemptPassed, failed: 0, flaky: 1, skipped: attemptSkipped };
        }
        return { passed: attemptPassed, failed: 0, flaky: 0, skipped: attemptSkipped };
      }

      if (isFinalAttempt) {
        return { passed: attemptPassed, failed: 1, flaky: 0, skipped: attemptSkipped };
      }
      if (getSlot().quarantined) {
        await replaceQuarantinedSlot();
      }
    }
  }

  let passed = 0;
  let failed = 0;
  let flaky = 0;
  let skipped = 0;
  const beforeAllDone = new Set<SuiteNode>();
  const afterAllPending: SuiteNode[] = [];

  for (let tIdx = 0; tIdx < unit.tests.length; tIdx++) {
    const t = unit.tests[tIdx]!;
    if (t.skip) {
      skipped += 1;
      continue;
    }
    const maxRetries =
      [...t.suiteChain].reverse().find((s) => s.retries !== undefined)?.retries ??
      unit.projectRetries;

    for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
      const isFinal = attempt === maxRetries + 1;
      if (getSlot().quarantined) {
        await replaceQuarantinedSlot();
      }
      const curSlot = getSlot();
      const outcome = await executeSingleCase(
        t,
        unit,
        curSlot,
        cwd,
        runId,
        shardStr,
        attempt,
        isFinal,
        expectTimeout,
        beforeAllDone,
        afterAllPending,
        writeDiagnostic,
      );
      if (curSlot.quarantined && (!isFinal || tIdx + 1 < unit.tests.length)) {
        await replaceQuarantinedSlot();
      }
      if (outcome === "skipped") {
        skipped += 1;
        break;
      }
      if (outcome === "passed") {
        if (attempt > 1) {
          flaky += 1;
          if (failOnFlaky) {
            failed += 1;
            emitFlakyRejectedDiagnostic(t, unit, cwd, runId, shardStr, attempt, writeDiagnostic);
          } else {
            passed += 1;
          }
        } else {
          passed += 1;
        }
        break;
      }
      if (isFinal) {
        failed += 1;
        break;
      }
    }
  }

  const afterAllErr = await runSuiteAfterAllHooks(
    afterAllPending,
    unit.projectName,
    unit.projectTimeout,
  );
  if (afterAllErr) {
    failed += 1;
    const redacted = redactSensitiveNative(
      afterAllErr instanceof Error ? afterAllErr.message : String(afterAllErr),
    );
    console.error(`  ✗ [${unit.projectName}] afterAll hook failed:\n    ${redacted}`);
  }
  return { passed, failed, flaky, skipped };
}

async function runSuiteAfterAllHooks(
  suites: SuiteNode[],
  projectName: string,
  timeout: number,
): Promise<unknown | null> {
  let firstErr: unknown | null = null;
  const dummyInfo: TestInfo = {
    title: "afterAll",
    titlePath: ["afterAll"],
    file: "",
    retry: 0,
    project: { name: projectName },
    timeout,
    setTimeout(ms: number) {
      dummyInfo.timeout = ms;
    },
  };
  for (const s of [...suites].reverse()) {
    for (const hook of s.afterAll) {
      try {
        await withBoundedTeardown(
          Promise.resolve(hook({}, dummyInfo)),
          TEARDOWN_TIMEOUT_MS,
          "afterAll hook",
        );
      } catch (err) {
        if (firstErr === null) firstErr = err;
      }
    }
  }
  return firstErr;
}

function instantiateCustomFixture(
  name: string,
  defFn: FixtureDefFn,
  depBag: Record<string, any>,
  testInfo: TestInfo,
): Promise<{ value: any; teardown: () => Promise<void> }> {
  let providedVal: any;
  let calledUse = false;
  let resumeAfterTest!: () => void;
  let teardownResolve!: () => void;
  let teardownReject!: (err: unknown) => void;
  const teardownDone = new Promise<void>((res, rej) => {
    teardownResolve = res;
    teardownReject = rej;
  });

  return new Promise<{ value: any; teardown: () => Promise<void> }>((resolveSetup, rejectSetup) => {
    const useFn = (val: any) => {
      if (calledUse) {
        throw new Error(`Fixture '${name}' called use() more than once`);
      }
      calledUse = true;
      providedVal = val;
      resolveSetup({
        value: providedVal,
        teardown: async () => {
          resumeAfterTest();
          await teardownDone;
        },
      });
      return new Promise<void>((r) => {
        resumeAfterTest = r;
      });
    };

    Promise.resolve()
      .then(() => defFn(depBag, useFn, testInfo))
      .then(
        () => {
          if (!calledUse) {
            rejectSetup(new Error(`Fixture '${name}' finished without calling use()`));
          } else {
            teardownResolve();
          }
        },
        (err) => {
          if (!calledUse) {
            rejectSetup(err);
          } else {
            teardownReject(err);
          }
        },
      );
  });
}

async function executeSingleCase(
  t: CollectedTest,
  unit: WorkUnit,
  slot: WorkerSlot,
  cwd: string,
  runId: string,
  shardStr: string,
  attempt: number,
  isFinalAttempt: boolean,
  expectTimeout: number,
  beforeAllDone: Set<SuiteNode>,
  afterAllPending: SuiteNode[],
  writeDiagnostic: (frame: Record<string, unknown>) => void,
): Promise<"passed" | "failed" | "skipped"> {
  if (t.skip) {
    return "skipped";
  }

  const port = slot.port;
  let mergedUse: UseOptions = { ...unit.projectUse };
  let caseTimeout = unit.projectTimeout;
  for (const s of t.suiteChain) {
    for (const u of s.useOverrides) {
      mergedUse = { ...mergedUse, ...u };
    }
    if (s.timeout !== undefined) {
      caseTimeout = s.timeout;
    }
  }

  const deadlineCtrl = new AttemptDeadlineController(caseTimeout);
  const testInfo: TestInfo = {
    title: t.title,
    titlePath: t.titlePath,
    file: t.file,
    retry: attempt - 1,
    project: { name: unit.projectName },
    timeout: caseTimeout,
    setTimeout(ms: number) {
      testInfo.timeout = ms;
      deadlineCtrl.reschedule(ms);
    },
  };

  const teardowns: Array<() => Promise<void>> = [];
  const resolvedFixtures: Record<string, any> = {};
  const holder: { page: Page | null; context: BrowserContext | null } = {
    page: null,
    context: null,
  };

  // Every test attempt leases an exclusive isolated `BrowserContext` (`P0-01`).
  const ensureContextAndPage = async (): Promise<{ context: BrowserContext; page: Page }> => {
    if (holder.context && holder.page) {
      return { context: holder.context, page: holder.page };
    }
    const { value: lease } = await port.requestJson<{
      slotId: number;
      slotGen: number;
      pageId: number;
      browserContextId: string;
      eventSeq: number;
    }>({
      opcode: Opcode.OpCtxLease,
      timeoutMs: testInfo.timeout,
      body: {
        viewport_width: mergedUse.viewport === null ? 1280 : (mergedUse.viewport?.width ?? 1280),
        viewport_height: mergedUse.viewport === null ? 720 : (mergedUse.viewport?.height ?? 720),
        device_scale_factor: mergedUse.deviceScaleFactor ?? 1,
        is_mobile: Boolean(mergedUse.isMobile),
        has_touch: Boolean(mergedUse.hasTouch),
        user_agent: mergedUse.userAgent ?? null,
        timezone_id: mergedUse.timezoneId ?? null,
        offline: Boolean(mergedUse.offline),
        extra_http_headers: mergedUse.extraHTTPHeaders ?? null,
        http_credentials: mergedUse.httpCredentials
          ? [mergedUse.httpCredentials.username, mergedUse.httpCredentials.password]
          : null,
      },
    });

    const ctx = new BrowserContext(
      port,
      lease.browserContextId,
      lease.slotId,
      lease.slotGen,
      mergedUse,
    );
    const page = new Page({
      port,
      context: ctx,
      slotId: lease.slotId,
      slotGen: lease.slotGen,
      initialEventSeq: lease.eventSeq,
      useOptions: mergedUse,
      defaultTimeoutMs: testInfo.timeout,
      expectTimeoutMs: expectTimeout,
    });
    ctx._attachPrimaryPage(page);
    holder.context = ctx;
    holder.page = page;

    // On attempt timeout, immediately release the browser slot so ongoing DOM/nav calls abort (`P1-13`)!
    deadlineCtrl.onAbort(() => {
      void ctx.close().catch(() => {});
    });

    teardowns.push(async () => {
      const routeErr = await page._drainActiveRoutes(2_000);
      await ctx.close();
      if (routeErr) {
        throw routeErr;
      }
    });
    return { context: ctx, page };
  };

  const getFixtureScope = (name: string): "test" | "worker" | null => {
    if (name in t.fixtures) {
      return t.fixtures[name]!.scope;
    }
    if (name === "page" || name === "context" || name === "request") {
      return "test";
    }
    return null;
  };

  const resolveFixture = async (
    name: string,
    stack = new Set<string>(),
    requiringScope: "test" | "worker" = "test",
  ): Promise<any> => {
    // Validate dependency scope BEFORE checking previously cached values (`R2-P1-08`)!
    const targetScope = getFixtureScope(name);
    if (requiringScope === "worker" && targetScope === "test") {
      throw new Error(`Worker-scoped fixture cannot depend on test-scoped fixture '${name}'`);
    }

    if (name in resolvedFixtures) {
      return resolvedFixtures[name];
    }
    if (stack.has(name)) {
      throw new Error(`Circular fixture dependency involving '${name}'`);
    }
    stack.add(name);

    if (name in t.fixtures) {
      const regDef = t.fixtures[name]!;
      const { defId, fn: defFn, scope } = regDef;
      if (scope === "worker" && slot.workerFixtures.has(defId)) {
        const val = slot.workerFixtures.get(defId)!.value;
        resolvedFixtures[name] = val;
        return val;
      }

      const deps = extractFixtureNames(defFn);
      const depBag: Record<string, any> = {};
      for (const d of deps) {
        depBag[d] = await resolveFixture(d, new Set(stack), scope);
      }

      const created = await instantiateCustomFixture(name, defFn, depBag, testInfo);
      resolvedFixtures[name] = created.value;
      if (scope === "worker") {
        slot.workerFixtures.set(defId, created);
      } else {
        teardowns.push(created.teardown);
      }
      return created.value;
    }

    if (requiringScope === "worker") {
      throw new Error(
        `Worker-scoped fixture cannot depend on test-scoped builtin fixture '${name}'`,
      );
    }

    if (name === "page") {
      const { page } = await ensureContextAndPage();
      resolvedFixtures.page = page;
      return page;
    }
    if (name === "context") {
      const { context } = await ensureContextAndPage();
      resolvedFixtures.context = context;
      return context;
    }
    if (name === "request") {
      const reqCtx = new APIRequestContext({
        baseURL: mergedUse.baseURL,
        extraHTTPHeaders: mergedUse.extraHTTPHeaders,
        cookieBridge: null,
      });
      resolvedFixtures.request = reqCtx;
      teardowns.push(async () => {
        await reqCtx.dispose();
      });
      return reqCtx;
    }

    return undefined;
  };

  const prepareFixturesForFn = async (fn: (...args: any[]) => unknown) => {
    for (const fname of extractFixtureNames(fn)) {
      await resolveFixture(fname);
    }
  };

  const startedCase = performance.now();
  let enteredTestLifecycle = false;
  let bodySettled = false;
  let primaryError: unknown = undefined;
  let softErrors: Error[] = [];
  const cleanupErrors: unknown[] = [];

  // Capture ARIA evidence BEFORE closing `holder.page` if primary execution failed
  let capturedAriaNodes: string[] = [];
  let capturedAriaState: "captured" | "unavailable" = "unavailable";
  let capturedAriaReason: "ax_timeout" | "page_closed" | "target_crashed" | undefined =
    "page_closed";
  let capturedPageUrl = "about:blank";

  const snapshotAriaBeforeClose = async (errMsg: string) => {
    const p = holder.page;
    capturedPageUrl = p?.url() ?? "about:blank";
    if (errMsg.includes("TargetCrashedError")) {
      capturedAriaState = "unavailable";
      capturedAriaReason = "target_crashed";
      return;
    }
    if (p && !p.isClosed() && !deadlineCtrl.timedOut) {
      try {
        const { value: snapRes } = await port.requestJson<{ result?: { value?: string[] } }>({
          opcode: Opcode.OpLocatorQuery,
          slotId: p.slotId,
          slotGen: p.slotGen,
          timeoutMs: 50,
          body: {
            expression: "__pw.captureAriaNodes(null, 3)",
            isolated: true,
            returnByValue: true,
          },
        });
        capturedAriaNodes = snapRes.result?.value ?? [];
        capturedAriaState = "captured";
        capturedAriaReason = undefined;
      } catch (snapErr) {
        const sm = snapErr instanceof Error ? snapErr.message : String(snapErr);
        capturedAriaState = "unavailable";
        capturedAriaReason = sm.includes("TargetCrashedError")
          ? "target_crashed"
          : sm.includes("closed")
            ? "page_closed"
            : "ax_timeout";
      }
    } else if (deadlineCtrl.timedOut) {
      capturedAriaState = "unavailable";
      capturedAriaReason = "ax_timeout";
    }
  };

  await runWithRuntimeTestInfo(testInfo, async () => {
    const newlyEnteredBeforeAll: SuiteNode[] = [];
    let beforeAllFailed = false;
    const collected = await withSoftErrorCollector(async () => {
      try {
        const mainFlow = (async () => {
          for (const s of t.suiteChain) {
            if (!beforeAllDone.has(s)) {
              newlyEnteredBeforeAll.push(s);
              try {
                for (const hook of s.beforeAll) {
                  await prepareFixturesForFn(hook);
                  await hook(resolvedFixtures, testInfo);
                }
                // Mark `beforeAllDone` ONLY AFTER all `s.beforeAll` hooks succeed (`R2-P1-07`)!
                beforeAllDone.add(s);
                afterAllPending.push(s);
                newlyEnteredBeforeAll.pop();
              } catch (baErr) {
                beforeAllFailed = true;
                throw baErr;
              }
            }
          }
          enteredTestLifecycle = true;
          for (const s of t.suiteChain) {
            for (const hook of s.beforeEach) {
              await prepareFixturesForFn(hook);
              await hook(resolvedFixtures, testInfo);
            }
          }
          await prepareFixturesForFn(t.fn);
          await t.fn(resolvedFixtures, testInfo);
        })();

        void mainFlow.then(
          () => {
            bodySettled = true;
          },
          () => {
            bodySettled = true;
          },
        );

        await Promise.race([mainFlow, deadlineCtrl.promise]);
      } finally {
        deadlineCtrl.dispose();
      }
    });

    primaryError = collected.error;
    softErrors = collected.softErrors;

    if (beforeAllFailed) {
      // Invalidate worker slot fixture graph and unwind partial suite setup so retries start clean (`R2-P1-07`)!
      slot.quarantined = true;
      if (newlyEnteredBeforeAll.length > 0) {
        await runSuiteAfterAllHooks(newlyEnteredBeforeAll, unit.projectName, unit.projectTimeout);
      }
    }

    const preTeardownErr =
      (primaryError instanceof TestSkippedSignal ? undefined : primaryError) ?? softErrors[0];
    if (preTeardownErr && isFinalAttempt) {
      const m = preTeardownErr instanceof Error ? preTeardownErr.message : String(preTeardownErr);
      await snapshotAriaBeforeClose(m);
    }

    // ALWAYS run `afterEach` hooks with a bounded deadline (`P1-12` & `R2-P1-06`)!
    if (enteredTestLifecycle) {
      for (const s of [...t.suiteChain].reverse()) {
        for (const hook of s.afterEach) {
          try {
            await withBoundedTeardown(
              (async () => {
                await prepareFixturesForFn(hook);
                await hook(resolvedFixtures, testInfo);
              })(),
              TEARDOWN_TIMEOUT_MS,
              "afterEach hook",
            );
          } catch (aeErr) {
            cleanupErrors.push(aeErr);
            if (aeErr instanceof Error && aeErr.message.includes("timed out after")) {
              slot.quarantined = true;
            }
          }
        }
      }
    }

    // ALWAYS run fixture teardowns with a bounded deadline (`P1-12` & `R2-P1-06`)!
    for (const td of [...teardowns].reverse()) {
      try {
        await withBoundedTeardown(td(), TEARDOWN_TIMEOUT_MS, "Fixture teardown");
      } catch (tdErr) {
        cleanupErrors.push(tdErr);
        if (tdErr instanceof Error && tdErr.message.includes("timed out after")) {
          slot.quarantined = true;
        }
      }
    }

    // If the test body remained non-cooperatively pending after timeout, quarantine this WorkerSlot (`P1-13`)!
    if (!bodySettled) {
      slot.quarantined = true;
    }
  });

  if (
    primaryError instanceof TestSkippedSignal &&
    softErrors.length === 0 &&
    cleanupErrors.length === 0
  ) {
    testInfo.status = "skipped";
    return "skipped";
  }

  const finalError =
    (primaryError instanceof TestSkippedSignal ? undefined : primaryError) ??
    softErrors[0] ??
    cleanupErrors[0];

  if (!finalError) {
    testInfo.status = "passed";
    console.log(
      `  ✓ [${unit.projectName}] ${relative(cwd, t.file)} › ${t.titlePath.join(" › ")} (${Math.round(performance.now() - startedCase)}ms)`,
    );
    return "passed";
  }

  testInfo.status = deadlineCtrl.timedOut ? "timedOut" : "failed";
  const rawMsg = finalError instanceof Error ? finalError.message : String(finalError);
  const safeMsg = redactSensitiveNative(rawMsg);
  const waitedMs = Math.round(performance.now() - startedCase);

  if (isFinalAttempt) {
    console.error(
      `  ✗ [${unit.projectName}] ${relative(cwd, t.file)} › ${t.titlePath.join(" › ")} (${waitedMs}ms)\n    ${safeMsg}`,
    );

    if (capturedPageUrl === "about:blank" && holder.page) {
      capturedPageUrl = holder.page.url();
    }

    writeDiagnostic({
      schema_version: 1,
      run_id: runId,
      project_idx: unit.projectIdx,
      project_name: unit.projectName,
      shard: shardStr,
      test_uid: t.id,
      attempt,
      is_final_attempt: isFinalAttempt,
      status: "failed",
      truncated: false,
      location: relative(cwd, t.file),
      test_title: t.titlePath.join(" > "),
      waited_ms: waitedMs,
      failed_op: "test",
      error_code: rawMsg.includes("TargetCrashedError")
        ? "TARGET_CRASHED"
        : rawMsg.includes("StrictModeViolationError")
          ? "STRICT_MODE_VIOLATION"
          : deadlineCtrl.timedOut || rawMsg.includes("timed out") || rawMsg.includes("timeout")
            ? "TIMEOUT"
            : "ASSERTION_FAILED",
      page_url: capturedPageUrl,
      untrusted_evidence: {
        correlated_events: [
          {
            dt_ms: 0,
            kind: "failure_message",
            summary: safeMsg.slice(0, 240),
          },
        ],
        aria_snapshot: {
          state: capturedAriaState,
          scope: "main (depth<=3)",
          ...(capturedAriaReason ? { reason: capturedAriaReason } : {}),
          nodes: capturedAriaNodes,
        },
      },
    });
  }

  return "failed";
}
