import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { setDefaultExpectTimeout, withSoftErrorCollector } from "./expect";
import { type PortClient, redactSensitiveNative } from "./ffi-client";
import { APIRequestContext } from "./network";
import { resolveEffectiveTimezoneId } from "./daemon-client";
import { allocatePageSubId, Browser, BrowserContext, Page } from "./page";
import { Opcode } from "./protocol";
import {
  type CollectedTest,
  extractFixtureNames,
  type FixtureDefFn,
  getStepPathForError,
  runWithRuntimeTestInfo,
  type SuiteNode,
  type TestAttachment,
  type TestInfo,
  TestSkippedSignal,
} from "./test-api";
import type { UseOptions } from "./types";

export const TEARDOWN_TIMEOUT_MS = 5_000;

export interface WorkUnitMeta {
  projectIdx: number;
  projectName: string;
  projectUse: UseOptions;
  projectRetries: number;
  projectTimeout: number;
  serialGroup: boolean;
  lockKey?: string;
  lockKeys?: string[];
  quietPass?: boolean;
  outputDir?: string;
}

function sanitizeOutputSegment(raw: string): string {
  return (
    raw
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80) || "test"
  );
}

function buildTestInfoHelpers(
  baseOutputDir: string,
  file: string,
  attachments: TestAttachment[],
): Pick<TestInfo, "outputDir" | "attachments" | "attach" | "outputPath" | "snapshotPath"> {
  const ensureDir = () => {
    mkdirSync(baseOutputDir, { recursive: true });
    return baseOutputDir;
  };
  return {
    outputDir: baseOutputDir,
    attachments,
    outputPath(...pathSegments: string[]): string {
      const dir = ensureDir();
      return pathSegments.length > 0 ? join(dir, ...pathSegments) : dir;
    },
    snapshotPath(...pathSegments: string[]): string {
      const snapDir = `${file}-snapshots`;
      return pathSegments.length > 0 ? join(snapDir, ...pathSegments) : snapDir;
    },
    async attach(
      name: string,
      options: { body?: string | Buffer; contentType?: string; path?: string } = {},
    ): Promise<void> {
      const contentType =
        options.contentType ??
        (typeof options.body === "string" ? "text/plain" : "application/octet-stream");
      if (options.path) {
        attachments.push({ name, contentType, path: resolve(options.path) });
        return;
      }
      const buf =
        options.body === undefined
          ? Buffer.alloc(0)
          : typeof options.body === "string"
            ? Buffer.from(options.body, "utf8")
            : Buffer.from(options.body);
      const safeName = basename(sanitizeOutputSegment(name)) || "attachment";
      const target = join(ensureDir(), `${attachments.length + 1}-${safeName}`);
      writeFileSync(target, buf);
      attachments.push({ name, contentType, body: buf, path: target });
    },
  };
}

function evaluateStrictReadinessViolation(page: Page | null, useOpts: UseOptions): Error | null {
  if (!useOpts.strictReadiness || !page) return null;
  return page._getStrictReadinessViolation();
}

function synthesizeHeuristicHint(
  errorCode: string,
  causalEvents: ReadonlyArray<{ kind: string; status?: number; summary: string }>,
): string | undefined {
  // Strictly controlled vocabulary — never interpolate untrusted page text or URLs into top-level hints.
  const httpErr = [...causalEvents].reverse().find((e) => e.kind === "http_response");
  if (httpErr) {
    const code = typeof httpErr.status === "number" ? String(httpErr.status) : "error";
    return `Preceding HTTP ${code} response detected; inspect untrusted_evidence.correlated_events.`;
  }
  const pageErr = [...causalEvents].reverse().find((e) => e.kind === "pageerror");
  if (pageErr) {
    return "Uncaught pageerror detected before failure; inspect untrusted_evidence.correlated_events.";
  }
  const consoleErr = [...causalEvents].reverse().find((e) => e.kind === "console_error");
  if (consoleErr) {
    return "Preceding console.error detected before failure; inspect untrusted_evidence.correlated_events.";
  }
  if (errorCode === "STRICT_READINESS_VIOLATION") {
    return "Unexempted pageerror, console.error, or HTTP 5xx detected under strictReadiness; inspect untrusted_evidence.correlated_events.";
  }
  if (errorCode === "STRICT_MODE_VIOLATION") {
    return "Narrow the locator with an exact accessible name, role, or .filter()/.first() to match one element.";
  }
  if (errorCode === "TIMEOUT") {
    return "Target element or state did not settle in time; inspect untrusted_evidence.aria_snapshot and page_url.";
  }
  return undefined;
}

export interface WorkerFixtureEntry {
  value: any;
  teardown: () => Promise<void>;
}

export interface WorkerSlot {
  port: PortClient;
  projectIdx: number | null;
  workerFixtures: Map<string, WorkerFixtureEntry>;
  quarantined: boolean;
}

export function withBoundedTeardown<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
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

export async function runSuiteAfterAllHooks(
  suites: SuiteNode[],
  projectName: string,
  timeout: number,
  onCheckpoint?: (remainingSuiteIds: number[], indeterminateHook: string | null) => void,
): Promise<unknown | null> {
  let firstErr: unknown | null = null;
  const dummyInfo: TestInfo = {
    title: "afterAll",
    titlePath: ["afterAll"],
    file: "",
    retry: 0,
    project: { name: projectName },
    timeout,
    annotations: [],
    ...buildTestInfoHelpers(resolve(process.cwd(), "test-results"), "", []),
    setTimeout(ms: number) {
      dummyInfo.timeout = ms;
    },
  };
  const orderedSuites = [...suites].reverse().filter((s) => s.afterAll.length > 0);
  const remainingSuiteIds = orderedSuites.map((s) => s.suiteId);
  for (const s of orderedSuites) {
    // Remove `s.suiteId` from unstarted `remainingSuiteIds` BEFORE invoking its hooks (`P1-09`)
    // so coordinator interruption recovery never replays an already-started suite's `afterAll`!
    const sIdx = remainingSuiteIds.indexOf(s.suiteId);
    if (sIdx !== -1) {
      remainingSuiteIds.splice(sIdx, 1);
    }
    for (let j = 0; j < s.afterAll.length; j++) {
      const hook = s.afterAll[j]!;
      const hookId = `afterAll:${s.suiteId}:${j}`;
      onCheckpoint?.([...remainingSuiteIds], hookId);
      let settled = false;
      const hookPromise = Promise.resolve().then(() => hook({}, dummyInfo));
      void hookPromise.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      try {
        await withBoundedTeardown(hookPromise, TEARDOWN_TIMEOUT_MS, "afterAll hook");
      } catch (err) {
        if (firstErr === null) firstErr = err;
        if (!settled) {
          onCheckpoint?.([...remainingSuiteIds], hookId);
          return firstErr;
        }
      }
      onCheckpoint?.([...remainingSuiteIds], null);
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

export interface LifecycleCheckpoint {
  pendingAfterAllSuiteIds: number[];
  pendingAfterEachKeys: string[];
  indeterminateHook: string | null;
}

export async function executeSingleCaseInLane(
  t: CollectedTest,
  unit: WorkUnitMeta,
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
  onDeadlineChange?: (nextTimeoutMs: number) => void,
  onNeedsExternalAfterEach?: () => void,
  onLifecycleUpdate?: (update: LifecycleCheckpoint) => void,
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
  const caseOutputDir = resolve(
    unit.outputDir ?? resolve(cwd, "test-results"),
    `${sanitizeOutputSegment(unit.projectName)}-${sanitizeOutputSegment(t.titlePath.join("-"))}-retry${attempt - 1}`,
  );
  const attachments: TestAttachment[] = [];
  const testInfo: TestInfo = {
    title: t.title,
    titlePath: t.titlePath,
    file: t.file,
    retry: attempt - 1,
    project: { name: unit.projectName },
    timeout: caseTimeout,
    annotations: [...(t.annotations ?? [])],
    ...buildTestInfoHelpers(caseOutputDir, t.file, attachments),
    setTimeout(ms: number) {
      testInfo.timeout = ms;
      deadlineCtrl.reschedule(ms);
      onDeadlineChange?.(ms);
    },
  };

  const teardowns: Array<() => Promise<void>> = [];
  const resolvedFixtures: Record<string, any> = {};
  const holder: { page: Page | null; context: BrowserContext | null } = {
    page: null,
    context: null,
  };

  const leaseIsolatedContext = async (
    overrides: UseOptions = {},
    trackInAttemptTeardown = true,
  ): Promise<{ context: BrowserContext; page: Page }> => {
    const effectiveUse: UseOptions = { ...mergedUse, ...overrides };
    const effectiveTimezoneId = effectiveUse.timezoneId ?? resolveEffectiveTimezoneId();
    const preSubId = allocatePageSubId();
    const earlyEvents: Array<{ seq: number; rawEv: unknown }> = [];
    port.registerSubscription(preSubId, (seq, rawEv) => {
      earlyEvents.push({ seq, rawEv });
    });
    let lease: {
      slotId: number;
      slotGen: number;
      pageId: number;
      browserContextId: string;
      eventSeq: number;
      subscribed?: boolean;
    };
    try {
      ({ value: lease } = await port.requestJson<typeof lease>({
        opcode: Opcode.OpCtxLease,
        timeoutMs: testInfo.timeout,
        body: {
          auto_subscribe_sub_id: preSubId,
          viewport_width:
            effectiveUse.viewport === null ? 1280 : (effectiveUse.viewport?.width ?? 1280),
          viewport_height:
            effectiveUse.viewport === null ? 720 : (effectiveUse.viewport?.height ?? 720),
          device_scale_factor: effectiveUse.deviceScaleFactor ?? 1,
          is_mobile: Boolean(effectiveUse.isMobile),
          has_touch: Boolean(effectiveUse.hasTouch),
          user_agent: effectiveUse.userAgent ?? null,
          timezone_id: effectiveTimezoneId,
          color_scheme: effectiveUse.colorScheme ?? null,
          offline: Boolean(effectiveUse.offline),
          extra_http_headers: effectiveUse.extraHTTPHeaders ?? null,
          http_credentials: effectiveUse.httpCredentials
            ? [effectiveUse.httpCredentials.username, effectiveUse.httpCredentials.password]
            : null,
        },
      }));
    } catch (err) {
      port.unregisterSubscription(preSubId);
      throw err;
    }
    if (!lease.subscribed) {
      port.unregisterSubscription(preSubId);
    }

    const ctx = new BrowserContext(
      port,
      lease.browserContextId,
      lease.slotId,
      lease.slotGen,
      effectiveUse,
    );
    const page = new Page({
      port,
      context: ctx,
      slotId: lease.slotId,
      slotGen: lease.slotGen,
      initialEventSeq: lease.eventSeq,
      useOptions: effectiveUse,
      defaultTimeoutMs: testInfo.timeout,
      expectTimeoutMs: expectTimeout,
      ...(lease.subscribed ? { preSubscribedSubId: preSubId, earlyEvents } : {}),
    });
    ctx._attachPrimaryPage(page);
    if (effectiveUse.storageState) {
      await ctx._applyStorageState(effectiveUse.storageState);
    }
    if (effectiveUse.acceptDownloads) {
      await page._ensureDownloadsEnabled();
    }

    if (trackInAttemptTeardown) {
      deadlineCtrl.onAbort(() => {
        void ctx.close().catch(() => {});
      });
    }
    return { context: ctx, page };
  };

  // Every test attempt leases an exclusive isolated `BrowserContext` (`P0-01`).
  const ensureContextAndPage = async (
    claimPage: boolean,
  ): Promise<{ context: BrowserContext; page: Page }> => {
    if (holder.context && holder.page) {
      if (claimPage) holder.context._markPrimaryPageClaimed();
      return { context: holder.context, page: holder.page };
    }
    const { context: ctx, page } = await leaseIsolatedContext({}, true);
    if (!claimPage) {
      ctx._markPrimaryPageUnclaimed();
    }
    holder.context = ctx;
    holder.page = page;

    teardowns.push(async () => {
      const routeErr = await page._drainActiveRoutes(2_000);
      page.port.drainOnce();
      // Final strictReadiness check AFTER custom fixture teardowns and BEFORE closing the page!
      if (!primaryError && softErrors.length === 0 && mergedUse.strictReadiness) {
        const tdReadinessErr = evaluateStrictReadinessViolation(page, mergedUse);
        if (tdReadinessErr) {
          primaryError = tdReadinessErr;
          if (isFinalAttempt) {
            failedAtMs = performance.now();
            capturedCausalEvents = [...page._getCausalEvents()];
            await snapshotAriaBeforeClose(tdReadinessErr.message);
          }
        }
      }
      await ctx.close();
      if (routeErr) {
        if (routeErr.message.includes("RouteDrainTimeoutError")) {
          slot.quarantined = true;
        }
        throw routeErr;
      }
    });
    return { context: ctx, page };
  };

  const getFixtureScope = (name: string): "test" | "worker" | null => {
    if (name in t.fixtures) {
      return t.fixtures[name]!.scope;
    }
    if (name === "browser") {
      return "worker";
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
      // Key worker fixtures by `(fixtureRegistryId, defId)` so overridden dependencies of inherited
      // worker fixtures never reuse a stale cached instance (`R3-P2-02`)!
      const workerFixtureKey = `${t.fixtureRegistryId}:${defId}`;
      if (scope === "worker" && slot.workerFixtures.has(workerFixtureKey)) {
        const val = slot.workerFixtures.get(workerFixtureKey)!.value;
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
        slot.workerFixtures.set(workerFixtureKey, created);
      } else {
        teardowns.push(created.teardown);
      }
      return created.value;
    }

    if (name === "browser") {
      if (requiringScope === "worker") {
        const workerBrowserKey = "__builtin__:browser";
        const existing = slot.workerFixtures.get(workerBrowserKey);
        if (existing) {
          resolvedFixtures.browser = existing.value;
          return existing.value;
        }
        const workerBrowser = new Browser((opts) => leaseIsolatedContext(opts, false));
        slot.workerFixtures.set(workerBrowserKey, {
          value: workerBrowser,
          teardown: async () => {
            await workerBrowser.close();
          },
        });
        resolvedFixtures.browser = workerBrowser;
        return workerBrowser;
      }
      const testBrowser = new Browser((opts) => leaseIsolatedContext(opts, true));
      resolvedFixtures.browser = testBrowser;
      teardowns.push(async () => {
        await testBrowser.close();
      });
      return testBrowser;
    }

    if (requiringScope === "worker") {
      throw new Error(
        `Worker-scoped fixture cannot depend on test-scoped builtin fixture '${name}'`,
      );
    }

    if (name === "page") {
      const { page } = await ensureContextAndPage(true);
      resolvedFixtures.page = page;
      return page;
    }
    if (name === "context") {
      const { context } = await ensureContextAndPage(false);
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
      deadlineCtrl.onAbort(() => {
        void reqCtx.dispose().catch(() => {});
      });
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
  setDefaultExpectTimeout(expectTimeout);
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
  let capturedCausalEvents: Array<{
    atMs: number;
    kind: "http_response" | "http_failed" | "console_error" | "pageerror";
    summary: string;
    status?: number;
    url?: string;
    message?: string;
  }> = [];
  let failedAtMs = 0;
  let capturedFailedStep: string | null = null;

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

  const computePendingAfterAllSuiteIds = (): number[] => {
    const out: number[] = [];
    for (const s of afterAllPending) {
      if (s.afterAll.length > 0 && !out.includes(s.suiteId)) {
        out.push(s.suiteId);
      }
    }
    return out;
  };
  const computeAfterEachHookKeys = (): string[] => {
    const keys: string[] = [];
    for (const s of [...t.suiteChain].reverse()) {
      for (let j = 0; j < s.afterEach.length; j++) {
        keys.push(`${s.suiteId}:${j}`);
      }
    }
    return keys;
  };
  let remainingAfterEachKeys: string[] = [];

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
                // Mark `beforeAllDone` ONLY AFTER all `s.beforeAll` hooks succeed (`R2-P1-07`)
                // and emit an immediate suite-scope lifecycle checkpoint (`R6-P1-02` & `R6-P1-03`)!
                beforeAllDone.add(s);
                afterAllPending.push(s);
                newlyEnteredBeforeAll.pop();
                onLifecycleUpdate?.({
                  pendingAfterAllSuiteIds: computePendingAfterAllSuiteIds(),
                  pendingAfterEachKeys: [],
                  indeterminateHook: null,
                });
              } catch (baErr) {
                beforeAllFailed = true;
                throw baErr;
              }
            }
          }
          enteredTestLifecycle = true;
          remainingAfterEachKeys = computeAfterEachHookKeys();
          onLifecycleUpdate?.({
            pendingAfterAllSuiteIds: computePendingAfterAllSuiteIds(),
            pendingAfterEachKeys: [...remainingAfterEachKeys],
            indeterminateHook: null,
          });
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
    }, expectTimeout);

    primaryError = collected.error;
    softErrors = collected.softErrors;
    capturedFailedStep = getStepPathForError(
      (primaryError instanceof TestSkippedSignal ? undefined : primaryError) ?? softErrors[0],
    );

    if (!primaryError && softErrors.length === 0 && mergedUse.strictReadiness && holder.page) {
      holder.page.port.drainOnce();
      const readinessErr = evaluateStrictReadinessViolation(holder.page, mergedUse);
      if (readinessErr) {
        primaryError = readinessErr;
      }
    }

    if (beforeAllFailed) {
      // Invalidate worker slot fixture graph and unwind partial suite setup so retries start clean (`R2-P1-07`)!
      slot.quarantined = true;
      if (newlyEnteredBeforeAll.length > 0) {
        await runSuiteAfterAllHooks(newlyEnteredBeforeAll, unit.projectName, unit.projectTimeout);
        // Remove locally unwound suites from `afterAllPending` so replacement lanes never duplicate them (`R5-P1-02`)!
        for (const unwound of newlyEnteredBeforeAll) {
          const idx = afterAllPending.indexOf(unwound);
          if (idx !== -1) afterAllPending.splice(idx, 1);
        }
      }
      onLifecycleUpdate?.({
        pendingAfterAllSuiteIds: computePendingAfterAllSuiteIds(),
        pendingAfterEachKeys: [],
        indeterminateHook: null,
      });
    }

    const preTeardownErr =
      (primaryError instanceof TestSkippedSignal ? undefined : primaryError) ?? softErrors[0];
    if (preTeardownErr && isFinalAttempt) {
      failedAtMs = performance.now();
      if (holder.page) {
        holder.page.port.drainOnce();
        capturedCausalEvents = [...holder.page._getCausalEvents()];
      }
      const m = preTeardownErr instanceof Error ? preTeardownErr.message : String(preTeardownErr);
      await snapshotAriaBeforeClose(m);
    }

    // Non-cooperative timeout (`R4-P1-06`): the abandoned test body is still alive inside this
    // Worker isolate, so do NOT run `afterEach` or fixture teardowns inside the poisoned isolate
    // (where the abandoned body could wake up and interfere with slow cleanup). Quarantine now so
    // the coordinator terminates this Worker immediately and runs `afterEach` on a clean isolate!
    if (deadlineCtrl.timedOut && !bodySettled) {
      slot.quarantined = true;
      if (enteredTestLifecycle && remainingAfterEachKeys.length > 0) {
        onNeedsExternalAfterEach?.();
      }
    } else {
      // Cooperative completion or failure: run `afterEach` & fixture teardowns with bounded deadlines (`P1-12`)
      // and emit per-hook checkpoints (`R6-P1-03` & `R7-P1-03`). Only mark a hook completed after its actual
      // promise settles; on teardown timeout, preserve `indeterminateHook`, stop running further cleanup in
      // this poisoned isolate, and hand genuinely unstarted hooks to the clean replacement lane!
      let afterEachPoisoned = false;
      if (enteredTestLifecycle) {
        outerAfterEach: for (const s of [...t.suiteChain].reverse()) {
          for (let j = 0; j < s.afterEach.length; j++) {
            const hook = s.afterEach[j]!;
            const hookKey = `${s.suiteId}:${j}`;
            onLifecycleUpdate?.({
              pendingAfterAllSuiteIds: computePendingAfterAllSuiteIds(),
              pendingAfterEachKeys: [...remainingAfterEachKeys],
              indeterminateHook: hookKey,
            });
            let hookSettled = false;
            const hookPromise = (async () => {
              await prepareFixturesForFn(hook);
              await hook(resolvedFixtures, testInfo);
            })();
            void hookPromise.then(
              () => {
                hookSettled = true;
              },
              () => {
                hookSettled = true;
              },
            );
            try {
              await withBoundedTeardown(hookPromise, TEARDOWN_TIMEOUT_MS, "afterEach hook");
            } catch (aeErr) {
              cleanupErrors.push(aeErr);
              if (!hookSettled) {
                slot.quarantined = true;
                afterEachPoisoned = true;
                remainingAfterEachKeys = remainingAfterEachKeys.filter((k) => k !== hookKey);
                onLifecycleUpdate?.({
                  pendingAfterAllSuiteIds: computePendingAfterAllSuiteIds(),
                  pendingAfterEachKeys: [...remainingAfterEachKeys],
                  indeterminateHook: hookKey,
                });
                if (remainingAfterEachKeys.length > 0) {
                  onNeedsExternalAfterEach?.();
                }
                break outerAfterEach;
              }
            }
            remainingAfterEachKeys = remainingAfterEachKeys.filter((k) => k !== hookKey);
            onLifecycleUpdate?.({
              pendingAfterAllSuiteIds: computePendingAfterAllSuiteIds(),
              pendingAfterEachKeys: [...remainingAfterEachKeys],
              indeterminateHook: null,
            });
          }
        }
      }

      if (!afterEachPoisoned) {
        // Re-evaluate strictReadiness AFTER afterEach hooks complete and BEFORE fixture teardowns close the page.
        if (!primaryError && softErrors.length === 0 && mergedUse.strictReadiness && holder.page) {
          holder.page.port.drainOnce();
          const postAfterEachReadinessErr = evaluateStrictReadinessViolation(
            holder.page,
            mergedUse,
          );
          if (postAfterEachReadinessErr) {
            primaryError = postAfterEachReadinessErr;
            if (isFinalAttempt) {
              failedAtMs = performance.now();
              capturedCausalEvents = [...holder.page._getCausalEvents()];
              await snapshotAriaBeforeClose(postAfterEachReadinessErr.message);
            }
          }
        }
        for (const td of [...teardowns].reverse()) {
          // Publish indeterminate fixture-teardown checkpoint BEFORE invoking `td()` (`R9-P1-01`)
          // so even a coordinator watchdog kill during teardown preserves the obligation!
          onLifecycleUpdate?.({
            pendingAfterAllSuiteIds: computePendingAfterAllSuiteIds(),
            pendingAfterEachKeys: [...remainingAfterEachKeys],
            indeterminateHook: "fixture:teardown",
          });
          let tdSettled = false;
          const tdPromise = Promise.resolve().then(() => td());
          void tdPromise.then(
            () => {
              tdSettled = true;
            },
            () => {
              tdSettled = true;
            },
          );
          try {
            await withBoundedTeardown(tdPromise, TEARDOWN_TIMEOUT_MS, "Fixture teardown");
          } catch (tdErr) {
            cleanupErrors.push(tdErr);
            if (!tdSettled) {
              slot.quarantined = true;
              break;
            }
          }
          onLifecycleUpdate?.({
            pendingAfterAllSuiteIds: computePendingAfterAllSuiteIds(),
            pendingAfterEachKeys: [...remainingAfterEachKeys],
            indeterminateHook: null,
          });
        }
      }

      if (!bodySettled) {
        slot.quarantined = true;
      }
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

  const nonSkipPrimary = primaryError instanceof TestSkippedSignal ? undefined : primaryError;
  const finalError = nonSkipPrimary ?? softErrors[0] ?? cleanupErrors[0];
  const isCleanupOnlyFailure =
    nonSkipPrimary === undefined && softErrors.length === 0 && cleanupErrors.length > 0;

  if (!finalError) {
    testInfo.status = "passed";
    if (!unit.quietPass) {
      console.log(
        `  ✓ [${unit.projectName}] ${relative(cwd, t.file)} › ${t.titlePath.join(" › ")} (${Math.round(performance.now() - startedCase)}ms)`,
      );
    }
    return "passed";
  }

  testInfo.status = deadlineCtrl.timedOut ? "timedOut" : "failed";
  const rawMsg = finalError instanceof Error ? finalError.message : String(finalError);
  const safeMsg = redactSensitiveNative(rawMsg);
  const waitedMs = Math.round(performance.now() - startedCase);

  if (isFinalAttempt) {
    if (!unit.quietPass) {
      console.error(
        `  ✗ [${unit.projectName}] ${relative(cwd, t.file)} › ${t.titlePath.join(" › ")} (${waitedMs}ms)\n    ${safeMsg}`,
      );
    }

    if (capturedPageUrl === "about:blank" && holder.page) {
      capturedPageUrl = holder.page.url();
    }

    const errorCode = isCleanupOnlyFailure
      ? "CLEANUP_INFRASTRUCTURE_ERROR"
      : rawMsg.includes("TargetCrashedError")
        ? "TARGET_CRASHED"
        : rawMsg.includes("StrictReadinessError")
          ? "STRICT_READINESS_VIOLATION"
          : rawMsg.includes("StrictModeViolationError")
            ? "STRICT_MODE_VIOLATION"
            : deadlineCtrl.timedOut || rawMsg.includes("timed out") || rawMsg.includes("timeout")
              ? "TIMEOUT"
              : "ASSERTION_FAILED";

    const refNow = failedAtMs > 0 ? failedAtMs : performance.now();
    const correlatedEvents: Array<{ dt_ms: number; kind: string; summary: string }> =
      capturedCausalEvents.slice(-5).map((ev) => ({
        dt_ms: Math.min(0, Math.round(ev.atMs - refNow)),
        kind: ev.kind,
        summary: redactSensitiveNative(ev.summary).slice(0, 140),
      }));
    correlatedEvents.push({
      dt_ms: 0,
      kind: "failure_message",
      summary: safeMsg.slice(0, 240),
    });

    const hint = synthesizeHeuristicHint(errorCode, capturedCausalEvents);
    const failedStepLabel = capturedFailedStep as string | null;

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
      failed_op: isCleanupOnlyFailure
        ? "cleanup"
        : failedStepLabel
          ? `test.step: ${failedStepLabel.slice(0, 120)}`
          : "test",
      error_code: errorCode,
      page_url: capturedPageUrl,
      untrusted_evidence: {
        correlated_events: correlatedEvents,
        aria_snapshot: {
          state: capturedAriaState,
          scope: "main (depth<=3)",
          ...(capturedAriaReason ? { reason: capturedAriaReason } : {}),
          nodes: capturedAriaNodes,
        },
      },
      ...(hint ? { heuristic_hint: redactSensitiveNative(hint) } : {}),
    });
  }

  return "failed";
}

/**
 * Runs a test's `afterEach` hooks inside a clean replacement Worker isolate after a
 * non-cooperatively timed-out Worker has been hard-terminated (`R4-P1-06` & `R5-P1-02`).
 * Resolves reconstructible fixtures (`request`) and explicitly classifies non-reconstructible
 * poisoned fixtures (`page`, `context`, custom) as infrastructure errors rather than passing `{}`.
 */
export async function runCaseAfterEachOnCleanLane(
  t: CollectedTest,
  unit: WorkUnitMeta,
  attempt: number,
  expectTimeout: number,
  onlyHookKeys?: string[],
): Promise<{ error: unknown | null; quarantined: boolean; remainingHookKeys: string[] }> {
  setDefaultExpectTimeout(expectTimeout);
  let firstErr: unknown | null = null;
  let quarantined = false;
  let mergedUse: UseOptions = { ...unit.projectUse };
  for (const s of t.suiteChain) {
    for (const u of s.useOverrides) {
      mergedUse = { ...mergedUse, ...u };
    }
  }
  const allowedKeys = onlyHookKeys ? new Set(onlyHookKeys) : null;
  const remaining: string[] = [];
  for (const s of [...t.suiteChain].reverse()) {
    for (let j = 0; j < s.afterEach.length; j++) {
      const k = `${s.suiteId}:${j}`;
      if (!allowedKeys || allowedKeys.has(k)) {
        remaining.push(k);
      }
    }
  }
  const cleanOutDir = resolve(
    unit.outputDir ?? resolve(process.cwd(), "test-results"),
    `${sanitizeOutputSegment(unit.projectName)}-${sanitizeOutputSegment(t.titlePath.join("-"))}-clean`,
  );
  const testInfo: TestInfo = {
    title: t.title,
    titlePath: t.titlePath,
    file: t.file,
    retry: attempt - 1,
    project: { name: unit.projectName },
    timeout: unit.projectTimeout,
    annotations: [...(t.annotations ?? [])],
    ...buildTestInfoHelpers(cleanOutDir, t.file, []),
    status: "timedOut",
    setTimeout(ms: number) {
      testInfo.timeout = ms;
    },
  };
  let apiReq: APIRequestContext | null = null;
  try {
    outerClean: for (const s of [...t.suiteChain].reverse()) {
      for (let j = 0; j < s.afterEach.length; j++) {
        const hookKey = `${s.suiteId}:${j}`;
        if (allowedKeys && !allowedKeys.has(hookKey)) {
          continue;
        }
        const hook = s.afterEach[j]!;
        let hookSettled = false;
        try {
          const needed = extractFixtureNames(hook);
          const bag: Record<string, any> = {};
          for (const dep of needed) {
            if (dep === "request") {
              if (!apiReq) {
                apiReq = new APIRequestContext({
                  baseURL: mergedUse.baseURL,
                  extraHTTPHeaders: mergedUse.extraHTTPHeaders,
                });
              }
              bag.request = apiReq;
            } else {
              throw new Error(
                `Clean-lane afterEach cannot reconstruct poisoned fixture '${dep}' after hard Worker termination`,
              );
            }
          }
          const hookPromise = Promise.resolve().then(() => hook(bag, testInfo));
          void hookPromise.then(
            () => {
              hookSettled = true;
            },
            () => {
              hookSettled = true;
            },
          );
          await withBoundedTeardown(hookPromise, TEARDOWN_TIMEOUT_MS, "afterEach hook");
        } catch (err) {
          if (firstErr === null) firstErr = err;
          if (!hookSettled && err instanceof Error && err.message.includes("timed out after")) {
            // Quarantine replacement Worker on emergency hook timeout and preserve unstarted hooks (`R8-P1-02`).
            quarantined = true;
            const idx = remaining.indexOf(hookKey);
            if (idx !== -1) remaining.splice(idx, 1);
            break outerClean;
          }
        }
        const idx = remaining.indexOf(hookKey);
        if (idx !== -1) remaining.splice(idx, 1);
      }
    }
  } finally {
    if (apiReq) {
      await apiReq.dispose().catch(() => {});
    }
  }
  return { error: firstErr, quarantined, remainingHookKeys: remaining };
}
