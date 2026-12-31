import { existsSync, mkdirSync, appendFileSync } from "node:fs";
import { cpus } from "node:os";
import { dirname, relative, resolve } from "node:path";
import { setDefaultExpectTimeout, withSoftErrorCollector } from "./expect";
import { encodeDiagnosticJsonlNative, NativeEngine, type PortClient } from "./ffi-client";
import { MICROKERNEL_SOURCE } from "./injected-microkernel";
import { APIRequestContext } from "./network";
import { BrowserContext, Page } from "./page";
import { Opcode } from "./protocol";
import {
  type CollectedTest,
  collectTestsFromFile,
  extractFixtureNames,
  type FixtureDefFn,
  setActiveRuntimeTestInfo,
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
  workers?: number | string;
  shard?: { index: number; total: number };
  grep?: RegExp;
  fileFilters?: string[];
  listOnly?: boolean;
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
  failureFramesPath: string | null;
}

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
 * Resolves simultaneous global × per-project `workers` hard caps (`docs/04` §1.1 & `docs/05` §1.1).
 * CLI `--workers` overrides ONLY global `testConfig.workers`; per-project `workers` always holds!
 */
export function resolveDualWorkerCaps(
  cliWorkers: number | string | undefined,
  configWorkers: number | string | undefined,
  projects: PlaywrightProjectConfig[],
  cpuCount = Math.max(1, cpus().length),
): { globalCap: number; projectCaps: Map<string, number> } {
  const defaultAuto = Math.min(8, Math.max(2, Math.floor(cpuCount * 0.5)));
  const globalCap =
    parseWorkerSetting(cliWorkers, cpuCount) ??
    parseWorkerSetting(configWorkers, cpuCount) ??
    defaultAuto;

  const projectCaps = new Map<string, number>();
  for (const proj of projects) {
    const pCap = parseWorkerSetting(proj.workers, cpuCount) ?? globalCap;
    projectCaps.set(proj.name, pCap);
  }
  return { globalCap, projectCaps };
}

export function findConfigFile(cwd: string, explicit?: string): string | null {
  if (explicit) {
    const full = resolve(cwd, explicit);
    return existsSync(full) ? full : null;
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

export function discoverSpecFiles(
  testDir: string,
  fileFilters: string[] = [],
  shard?: { index: number; total: number },
): string[] {
  const glob = new Bun.Glob("**/*.{spec,test}.{ts,tsx,js,jsx,mjs}");
  let files: string[] = [];
  if (existsSync(testDir)) {
    for (const rel of glob.scanSync({ cwd: testDir })) {
      if (rel.includes("node_modules/")) continue;
      files.push(resolve(testDir, rel));
    }
  }
  files.sort();

  if (fileFilters.length > 0) {
    files = files.filter((f) =>
      fileFilters.some((flt) => f.includes(flt) || relative(process.cwd(), f).includes(flt)),
    );
  }

  if (shard) {
    // Deterministic file/chunk sharding (`1-indexed`: `1..total`)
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

  // If file or suite configures `mode: "parallel"` or `fullyParallel`, split non-serial tests into parallel units;
  // otherwise keep same-file tests ordered in one unit (`docs/04` §1.1)!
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

async function startManagedWebServers(
  configs: WebServerConfig[],
  configDir: string,
  defaultCwd: string,
): Promise<() => Promise<void>> {
  const disposers: Array<() => Promise<void>> = [];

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
        // Not running yet; spawn owned server
      }
    }

    const child = Bun.spawn(["sh", "-c", ws.command], {
      cwd: ws.cwd ? resolve(configDir, ws.cwd) : defaultCwd,
      env: { ...process.env, ...(ws.env ?? {}) },
      stdout: "inherit",
      stderr: "inherit",
    });

    disposers.push(async () => {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        await Promise.race([child.exited, Bun.sleep(1500)]);
        if (child.exitCode === null) {
          child.kill("SIGKILL");
          await child.exited;
        }
      }
    });

    if (probeUrl) {
      const deadline = Date.now() + (ws.timeout ?? 60_000);
      while (true) {
        if (child.exitCode !== null) {
          throw new Error(`webServer '${ws.command}' exited early with code ${child.exitCode}`);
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

  return async () => {
    for (const dispose of disposers.reverse()) {
      await dispose().catch(() => {});
    }
  };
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

  // Chrome-only runtime contract (`docs/01` §1.1 & `docs/04` §4):
  // execute Chromium projects and skip non-Chromium browser projects cleanly.
  const activeProjects = rawProjects.filter((p) => {
    const bt = p.use?.browserName ?? p.use?.defaultBrowserType ?? "chromium";
    return bt === "chromium";
  });

  const { globalCap, projectCaps } = resolveDualWorkerCaps(
    cli.workers,
    config.workers,
    activeProjects,
  );

  const allUnits: WorkUnit[] = [];
  const allListedTests: Array<{ project: string; file: string; titlePath: string[] }> = [];
  let sawOnly = false;

  for (let pIdx = 0; pIdx < activeProjects.length; pIdx++) {
    const proj = activeProjects[pIdx]!;
    const testDir = resolve(configDir, proj.testDir ?? config.testDir ?? ".");
    const files = discoverSpecFiles(testDir, cli.fileFilters, cli.shard);
    const mergedUse: UseOptions = { ...(config.use ?? {}), ...(proj.use ?? {}) };
    const retries =
      cli.retries ?? proj.retries ?? (config.retries === "smart" ? 2 : (config.retries ?? 0));
    const pTimeout = proj.timeout ?? defaultTimeout;

    for (const file of files) {
      const collected = await collectTestsFromFile(file);
      let tests = collected.tests;
      if (cli.grep) {
        tests = tests.filter((t) => cli.grep!.test(t.titlePath.join(" ")));
      }
      if (tests.some((t) => t.only)) {
        sawOnly = true;
      }
      for (const t of tests) {
        allListedTests.push({ project: proj.name, file, titlePath: t.titlePath });
      }
      allUnits.push(
        ...buildWorkUnitsForFile(
          pIdx,
          proj,
          mergedUse,
          retries,
          pTimeout,
          Boolean(config.fullyParallel),
          tests,
        ),
      );
    }
  }

  if (sawOnly) {
    if (config.forbidOnly || process.env.CI) {
      throw new Error("test.only is forbidden when forbidOnly or CI is enabled");
    }
    for (const u of allUnits) {
      u.tests = u.tests.filter((t) => t.only);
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
    };
  }

  const runId = `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  // Reclaim TypeScript spec transpilation ASTs before spawning browser & measuring steady-state RSS
  Bun.gc(true);
  const nonEmptyUnits = allUnits.filter((u) => u.tests.length > 0);
  if (nonEmptyUnits.length === 0) {
    return {
      runId,
      passed: 0,
      failed: 0,
      flaky: 0,
      skipped: 0,
      durationMs: performance.now() - startedAt,
      failureFramesPath: null,
    };
  }

  const wsList = config.webServer
    ? Array.isArray(config.webServer)
      ? config.webServer
      : [config.webServer]
    : [];
  const stopWebServers = await startManagedWebServers(wsList, configDir, cwd);

  const engine = new NativeEngine({
    renderer_limit: Math.min(6, Math.max(1, globalCap)),
    warm_target: 0,
    default_timeout_ms: defaultTimeout,
    microkernel_source: MICROKERNEL_SOURCE,
    lazy_browser: false,
  });

  let passed = 0;
  let failed = 0;
  let flaky = 0;
  let skipped = 0;
  const shardStr = cli.shard ? `${cli.shard.index}/${cli.shard.total}` : "1/1";
  let failureFramesPath: string | null = null;

  const writeDiagnosticFailure = (frame: Record<string, unknown>) => {
    if (!failureFramesPath) {
      const outDir = resolve(cwd, ".playweft", "runs", runId);
      mkdirSync(outDir, { recursive: true });
      failureFramesPath = resolve(outDir, "failures.jsonl");
    }
    const line = encodeDiagnosticJsonlNative(frame);
    appendFileSync(failureFramesPath, line, "utf8");
  };

  try {
    // Dual hard-cap work-stealing scheduler (`activeTotal < globalCap` AND `activeInProj < projCap`)
    const pendingUnits = [...nonEmptyUnits];
    let activeTotal = 0;
    const activeByProject = new Map<string, number>();
    const heldLocks = new Set<string>();
    const idlePorts: PortClient[] = [];

    const acquirePort = (): PortClient => idlePorts.pop() ?? engine.openPort();
    const releasePort = (p: PortClient) => {
      idlePorts.push(p);
    };

    await new Promise<void>((resolveAll, rejectAll) => {
      const pump = () => {
        if (pendingUnits.length === 0 && activeTotal === 0) {
          resolveAll();
          return;
        }

        let dispatched = true;
        while (dispatched && activeTotal < globalCap && pendingUnits.length > 0) {
          dispatched = false;
          for (let i = 0; i < pendingUnits.length; i++) {
            const cand = pendingUnits[i]!;
            const pActive = activeByProject.get(cand.projectName) ?? 0;
            const pCap = projectCaps.get(cand.projectName) ?? globalCap;
            if (pActive >= pCap) continue;
            if (cand.lockKey && heldLocks.has(cand.lockKey)) continue;

            pendingUnits.splice(i, 1);
            activeTotal += 1;
            activeByProject.set(cand.projectName, pActive + 1);
            if (cand.lockKey) heldLocks.add(cand.lockKey);
            dispatched = true;

            const port = acquirePort();
            void executeWorkUnit(
              cand,
              port,
              cwd,
              runId,
              shardStr,
              expectTimeout,
              Boolean(config.failOnFlakyTests),
              writeDiagnosticFailure,
            )
              .then((stats) => {
                passed += stats.passed;
                failed += stats.failed;
                flaky += stats.flaky;
                skipped += stats.skipped;
              })
              .catch(rejectAll)
              .finally(() => {
                releasePort(port);
                activeTotal -= 1;
                activeByProject.set(
                  cand.projectName,
                  Math.max(0, (activeByProject.get(cand.projectName) ?? 1) - 1),
                );
                if (cand.lockKey) heldLocks.delete(cand.lockKey);
                pump();
              });
            break;
          }
        }
      };

      pump();
    });

    for (const p of idlePorts) {
      p.close();
    }
  } finally {
    engine.shutdown();
    await stopWebServers();
  }

  const durationMs = performance.now() - startedAt;
  console.log(
    `\n  ${passed} passed` +
      (flaky > 0 ? `, ${flaky} flaky` : "") +
      (skipped > 0 ? `, ${skipped} skipped` : "") +
      (failed > 0 ? `, ${failed} failed` : "") +
      ` (${(durationMs / 1000).toFixed(2)}s)`,
  );

  return {
    runId,
    passed,
    failed,
    flaky,
    skipped,
    durationMs,
    failureFramesPath,
  };
}

async function executeWorkUnit(
  unit: WorkUnit,
  port: PortClient,
  cwd: string,
  runId: string,
  shardStr: string,
  expectTimeout: number,
  failOnFlaky: boolean,
  writeDiagnostic: (frame: Record<string, unknown>) => void,
): Promise<{ passed: number; failed: number; flaky: number; skipped: number }> {
  if (unit.serialGroup) {
    // Serial group retries atomically as a whole (`docs/04` §1.1)
    for (let attempt = 1; attempt <= unit.projectRetries + 1; attempt++) {
      const isFinalAttempt = attempt === unit.projectRetries + 1;
      let groupFailed = false;
      let attemptPassed = 0;
      let attemptSkipped = 0;
      const beforeAllDone = new Set<SuiteNode>();
      const afterAllPending: SuiteNode[] = [];

      for (const t of unit.tests) {
        if (groupFailed) {
          attemptSkipped += 1;
          continue;
        }
        const outcome = await executeSingleCase(
          t,
          unit,
          port,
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
      }

      await runSuiteAfterAllHooks(afterAllPending, unit.projectName, unit.projectTimeout);

      if (!groupFailed) {
        if (attempt > 1) {
          if (failOnFlaky) {
            return { passed: 0, failed: 1, flaky: 1, skipped: attemptSkipped };
          }
          return { passed: attemptPassed, failed: 0, flaky: 1, skipped: attemptSkipped };
        }
        return { passed: attemptPassed, failed: 0, flaky: 0, skipped: attemptSkipped };
      }

      if (isFinalAttempt) {
        return { passed: attemptPassed, failed: 1, flaky: 0, skipped: attemptSkipped };
      }
    }
  }

  let passed = 0;
  let failed = 0;
  let flaky = 0;
  let skipped = 0;
  const beforeAllDone = new Set<SuiteNode>();
  const afterAllPending: SuiteNode[] = [];

  for (const t of unit.tests) {
    if (t.skip) {
      skipped += 1;
      continue;
    }
    const maxRetries =
      [...t.suiteChain].reverse().find((s) => s.retries !== undefined)?.retries ??
      unit.projectRetries;

    for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
      const isFinal = attempt === maxRetries + 1;
      const outcome = await executeSingleCase(
        t,
        unit,
        port,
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
      if (outcome === "skipped") {
        skipped += 1;
        break;
      }
      if (outcome === "passed") {
        if (attempt > 1) {
          flaky += 1;
          if (failOnFlaky) {
            failed += 1;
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
      }
    }
  }

  await runSuiteAfterAllHooks(afterAllPending, unit.projectName, unit.projectTimeout);
  return { passed, failed, flaky, skipped };
}

async function runSuiteAfterAllHooks(
  suites: SuiteNode[],
  projectName: string,
  timeout: number,
): Promise<void> {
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
      await hook({}, dummyInfo);
    }
  }
}

async function executeSingleCase(
  t: CollectedTest,
  unit: WorkUnit,
  port: PortClient,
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

  const testInfo: TestInfo = {
    title: t.title,
    titlePath: t.titlePath,
    file: t.file,
    retry: attempt - 1,
    project: { name: unit.projectName },
    timeout: caseTimeout,
    setTimeout(ms: number) {
      testInfo.timeout = ms;
    },
  };

  const teardowns: Array<() => Promise<void>> = [];
  const resolvedFixtures: Record<string, any> = {};
  const holder: { page: Page | null; context: BrowserContext | null } = {
    page: null,
    context: null,
  };

  const allHookFns = [
    ...t.suiteChain.flatMap((s) => [
      ...s.beforeAll,
      ...s.beforeEach,
      ...s.afterEach,
      ...s.afterAll,
    ]),
    t.fn,
  ];
  const requestsExplicitContext = allHookFns.some((fn) =>
    extractFixtureNames(fn).includes("context"),
  );
  const canUseSharedPool =
    !requestsExplicitContext &&
    !mergedUse.httpCredentials &&
    !mergedUse.offline &&
    !mergedUse.hasTouch &&
    !mergedUse.isMobile &&
    !mergedUse.extraHTTPHeaders;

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
      timeoutMs: caseTimeout,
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
        shared_pool: canUseSharedPool,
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
      defaultTimeoutMs: caseTimeout,
      expectTimeoutMs: expectTimeout,
    });
    ctx._attachPrimaryPage(page);
    holder.context = ctx;
    holder.page = page;
    teardowns.push(async () => {
      await ctx.close();
    });
    return { context: ctx, page };
  };

  const resolveFixture = async (name: string, stack = new Set<string>()): Promise<any> => {
    if (name in resolvedFixtures) {
      return resolvedFixtures[name];
    }
    if (stack.has(name)) {
      throw new Error(`Circular fixture dependency involving '${name}'`);
    }
    stack.add(name);

    if (name in t.fixtures) {
      const rawDef = t.fixtures[name]!;
      const defFn: FixtureDefFn = Array.isArray(rawDef) ? rawDef[0] : rawDef;
      const deps = extractFixtureNames(defFn);
      const depBag: Record<string, any> = {};
      for (const d of deps) {
        depBag[d] = await resolveFixture(d, new Set(stack));
      }

      let providedVal: any;
      let resumeAfterTest!: () => void;
      let fixtureDone!: Promise<void>;
      await new Promise<void>((resolveSetup, rejectSetup) => {
        const useFn = (val: any) => {
          providedVal = val;
          resolveSetup();
          return new Promise<void>((r) => {
            resumeAfterTest = r;
          });
        };
        fixtureDone = Promise.resolve(defFn(depBag, useFn, testInfo)).catch(rejectSetup);
      });

      resolvedFixtures[name] = providedVal;
      teardowns.push(async () => {
        resumeAfterTest();
        await fixtureDone;
      });
      return providedVal;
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
      // Isolated per-test `{ request }` fixture (`docs/04` §3.1)!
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
  setActiveRuntimeTestInfo(testInfo);

  try {
    const runResult = await withSoftErrorCollector(async () => {
      for (const s of t.suiteChain) {
        if (!beforeAllDone.has(s)) {
          beforeAllDone.add(s);
          afterAllPending.push(s);
          for (const hook of s.beforeAll) {
            await prepareFixturesForFn(hook);
            await hook(resolvedFixtures, testInfo);
          }
        }
      }
      for (const s of t.suiteChain) {
        for (const hook of s.beforeEach) {
          await prepareFixturesForFn(hook);
          await hook(resolvedFixtures, testInfo);
        }
      }

      await prepareFixturesForFn(t.fn);
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.resolve(t.fn(resolvedFixtures, testInfo)),
          new Promise<never>((_, reject) => {
            timeoutHandle = setTimeout(
              () => reject(new Error(`Test timeout of ${testInfo.timeout}ms exceeded`)),
              testInfo.timeout,
            );
          }),
        ]);
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
      }

      for (const s of [...t.suiteChain].reverse()) {
        for (const hook of s.afterEach) {
          await prepareFixturesForFn(hook);
          await hook(resolvedFixtures, testInfo);
        }
      }
    });

    if (runResult.error instanceof TestSkippedSignal) {
      return "skipped";
    }
    const finalError = runResult.error ?? runResult.softErrors[0];
    if (finalError) {
      throw finalError;
    }

    console.log(
      `  ✓ [${unit.projectName}] ${relative(cwd, t.file)} › ${t.titlePath.join(" › ")} (${Math.round(performance.now() - startedCase)}ms)`,
    );
    return "passed";
  } catch (err) {
    if (err instanceof TestSkippedSignal) {
      return "skipped";
    }
    const msg = err instanceof Error ? err.message : String(err);
    const waitedMs = Math.round(performance.now() - startedCase);

    if (isFinalAttempt) {
      console.error(
        `  ✗ [${unit.projectName}] ${relative(cwd, t.file)} › ${t.titlePath.join(" › ")} (${waitedMs}ms)\n    ${msg}`,
      );

      let ariaNodes: string[] = [];
      let ariaState: "captured" | "unavailable" = "unavailable";
      let ariaReason: "ax_timeout" | "page_closed" | undefined = "page_closed";

      const failedPage = holder.page;
      if (failedPage && !failedPage.isClosed()) {
        try {
          const { value: snapRes } = await port.requestJson<{ result?: { value?: string[] } }>({
            opcode: Opcode.OpLocatorQuery,
            slotId: failedPage.slotId,
            slotGen: failedPage.slotGen,
            timeoutMs: 50,
            body: {
              expression: "__pw.captureAriaNodes(null, 3)",
              isolated: true,
              returnByValue: true,
            },
          });
          ariaNodes = snapRes.result?.value ?? [];
          ariaState = "captured";
          ariaReason = undefined;
        } catch {
          ariaState = "unavailable";
          ariaReason = "ax_timeout";
        }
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
        error_code: msg.includes("StrictModeViolationError")
          ? "STRICT_MODE_VIOLATION"
          : msg.includes("timed out") || msg.includes("timeout")
            ? "TIMEOUT"
            : "ASSERTION_FAILED",
        page_url: failedPage?.url() ?? "about:blank",
        untrusted_evidence: {
          correlated_events: [
            {
              dt_ms: 0,
              kind: "failure_message",
              summary: msg.slice(0, 240),
            },
          ],
          aria_snapshot: {
            state: ariaState,
            scope: "main (depth<=3)",
            ...(ariaReason ? { reason: ariaReason } : {}),
            nodes: ariaNodes,
          },
        },
      });
    }
    return "failed";
  } finally {
    setActiveRuntimeTestInfo(null);
    for (const td of teardowns.reverse()) {
      await td().catch(() => {});
    }
  }
}
