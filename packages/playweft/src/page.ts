import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { PlayweftWireError, type PortClient } from "./ffi-client";
import { matchesUrl, resolveWithBaseUrl } from "./glob";
import {
  type ActionOptions,
  ElementHandle,
  type FilterOptions,
  JSHandle,
  Locator,
  type LocatorOwner,
  type ResolvedElementFrames,
  type RoleOptions,
  type TextMatchOptions,
} from "./locator";
import {
  APIRequestContext,
  type CookiePartitionKey,
  cookieMatchesUrl,
  executeRouteChain,
  isPublicSuffix,
  parseSetCookieHeader,
  type RegisteredRoute,
  registrableSiteOrigin,
  Request,
  Response,
  Route,
  type RouteHandler,
} from "./network";
import { Opcode, WireStatus } from "./protocol";
import type {
  FilePayload,
  ScreenshotOptions,
  SetInputFilesInput,
  StorageStateCookie,
  StorageStateData,
  StorageStateOrigin,
  UrlMatcher,
  UseOptions,
  ViewportSize,
} from "./types";

let nextGlobalSubId = 1;
const MAX_CACHED_NETWORK_ENTRIES = 512;

/** @internal */
export function allocatePageSubId(): number {
  return nextGlobalSubId++;
}

function parseClockTimestamp(time?: number | string | Date): number {
  if (time === undefined) return Date.now();
  if (typeof time === "number") return time;
  if (time instanceof Date) return time.getTime();
  return new Date(time).getTime();
}

function parseClockTicks(ticks: number | string): number {
  if (typeof ticks === "number") return Math.max(0, ticks);
  const trimmed = ticks.trim();
  if (/^\d{1,2}:\d{2}(?::\d{2})?$/.test(trimmed)) {
    const parts = trimmed.split(":").map((p) => Number.parseInt(p, 10));
    if (parts.length === 2) {
      return (parts[0]! * 60 + parts[1]!) * 1000;
    }
    if (parts.length === 3) {
      return ((parts[0]! * 60 + parts[1]!) * 60 + parts[2]!) * 1000;
    }
  }
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
}

function buildFakeClockInitScript(
  initialWallMs: number | null,
  startPaused = false,
  initialFixedNow: number | null = null,
  syncedHostWallMs: number | null = null,
): string {
  const initArg = initialWallMs === null ? "null" : String(initialWallMs);
  const pausedArg = startPaused ? "true" : "false";
  const fixedArg = initialFixedNow === null ? "null" : String(initialFixedNow);
  const hostArg = syncedHostWallMs === null ? "null" : String(syncedHostWallMs);
  return `(() => {
    if (globalThis.__pwClock) return;
    const NativeDate = globalThis.Date;
    const nativePerfNow = globalThis.performance.now.bind(globalThis.performance);
    const nativeSetInterval = globalThis.setInterval.bind(globalThis);
    const nativeClearInterval = globalThis.clearInterval.bind(globalThis);
    const initWall = ${initArg};
    const syncedHost = ${hostArg};
    let paused = ${pausedArg};
    let baseWallMs = initWall === null
      ? NativeDate.now()
      : (!paused && syncedHost !== null ? initWall + Math.max(0, NativeDate.now() - syncedHost) : initWall);
    const perfOrigin = nativePerfNow();
    let virtualElapsedMs = 0;
    let fixedNow = ${fixedArg};
    let nextTimerId = 1;
    let resumeDriver = null;
    let stepping = false;
    const timers = new Map();

    const currentWallNow = () => (fixedNow !== null ? fixedNow : baseWallMs + virtualElapsedMs);
    const currentPerfNow = () => perfOrigin + virtualElapsedMs;

    function FakeDate(...args) {
      if (!(this instanceof FakeDate)) {
        return new NativeDate(currentWallNow()).toString();
      }
      if (args.length === 0) return new NativeDate(currentWallNow());
      return new NativeDate(...args);
    }
    FakeDate.prototype = NativeDate.prototype;
    Object.setPrototypeOf(FakeDate, NativeDate);
    FakeDate.now = () => currentWallNow();
    FakeDate.parse = NativeDate.parse;
    FakeDate.UTC = NativeDate.UTC;
    globalThis.Date = FakeDate;

    try {
      Object.defineProperty(globalThis.performance, "now", {
        configurable: true,
        writable: true,
        value: () => currentPerfNow(),
      });
    } catch {
      // ignore non-configurable performance.now
    }

    const scheduleTimer = (fn, delay, args, isInterval, isRaf) => {
      const id = nextTimerId++;
      const d = Math.max(0, Number(delay) || 0);
      const cb = typeof fn === "function" ? fn : () => (0, eval)(String(fn));
      timers.set(id, {
        id,
        fn: cb,
        args,
        fireAt: virtualElapsedMs + d,
        delay: d,
        isInterval,
        isRaf,
      });
      return id;
    };

    const cancelTimer = (id) => {
      timers.delete(Number(id));
    };

    globalThis.setTimeout = (fn, delay = 0, ...args) =>
      scheduleTimer(fn, delay, args, false, false);
    globalThis.clearTimeout = cancelTimer;
    globalThis.setInterval = (fn, delay = 0, ...args) =>
      scheduleTimer(fn, delay, args, true, false);
    globalThis.clearInterval = cancelTimer;
    globalThis.requestAnimationFrame = (fn) => scheduleTimer(fn, 16, [], false, true);
    globalThis.cancelAnimationFrame = cancelTimer;

    const invokeEntry = async (entry) => {
      try {
        if (entry.isRaf) {
          entry.fn(currentPerfNow());
        } else {
          entry.fn(...entry.args);
        }
      } catch (err) {
        if (typeof globalThis.reportError === "function") {
          globalThis.reportError(err);
        }
      }
      await Promise.resolve();
    };

    const pickEarliest = (target) => {
      let best = null;
      for (const entry of timers.values()) {
        if (entry.fireAt > target) continue;
        if (!best || entry.fireAt < best.fireAt || (entry.fireAt === best.fireAt && entry.id < best.id)) {
          best = entry;
        }
      }
      return best;
    };

    const stopResumeDriver = () => {
      if (resumeDriver !== null) {
        nativeClearInterval(resumeDriver);
        resumeDriver = null;
      }
    };

    const runForInternal = async (deltaMs) => {
      const target = virtualElapsedMs + Math.max(0, Number(deltaMs) || 0);
      let steps = 0;
      while (steps < 100000) {
        const entry = pickEarliest(target);
        if (!entry) break;
        steps += 1;
        virtualElapsedMs = Math.max(virtualElapsedMs, entry.fireAt);
        if (entry.isInterval) {
          entry.fireAt = virtualElapsedMs + Math.max(1, entry.delay);
        } else {
          timers.delete(entry.id);
        }
        await invokeEntry(entry);
      }
      virtualElapsedMs = Math.max(virtualElapsedMs, target);
      return currentWallNow();
    };

    const startResumeDriver = () => {
      if (resumeDriver !== null || paused) return;
      let lastTick = nativePerfNow();
      resumeDriver = nativeSetInterval(() => {
        if (paused || stepping) {
          lastTick = nativePerfNow();
          return;
        }
        const nowTick = nativePerfNow();
        const dt = Math.max(0, nowTick - lastTick);
        lastTick = nowTick;
        if (dt > 0) {
          stepping = true;
          void runForInternal(dt).finally(() => {
            stepping = false;
          });
        }
      }, 10);
    };

    // Jump semantics (matching Playwright/Sinon fastForward): advance virtual time directly
    // to target first, fire each already-due timer at most once observing target time, and
    // leave newly scheduled nested timers past target for subsequent clock advances.
    const fastForward = async (deltaMs) => {
      stopResumeDriver();
      stepping = true;
      try {
        const target = virtualElapsedMs + Math.max(0, Number(deltaMs) || 0);
        const dueBeforeJump = [];
        for (const entry of timers.values()) {
          if (entry.fireAt <= target) {
            dueBeforeJump.push(entry);
          }
        }
        dueBeforeJump.sort((a, b) => a.fireAt - b.fireAt || a.id - b.id);
        virtualElapsedMs = Math.max(virtualElapsedMs, target);
        for (const entry of dueBeforeJump) {
          if (!timers.has(entry.id)) continue;
          if (entry.isInterval) {
            const step = Math.max(1, entry.delay);
            const skips = Math.floor((target - entry.fireAt) / step) + 1;
            entry.fireAt = entry.fireAt + skips * step;
          } else {
            timers.delete(entry.id);
          }
          await invokeEntry(entry);
        }
      } finally {
        stepping = false;
        if (!paused) startResumeDriver();
      }
      return currentWallNow();
    };

    const runFor = async (deltaMs) => {
      stopResumeDriver();
      stepping = true;
      try {
        await runForInternal(deltaMs);
      } finally {
        stepping = false;
        if (!paused) startResumeDriver();
      }
      return currentWallNow();
    };

    if (!paused) {
      startResumeDriver();
    }

    const snapshot = () => ({
      wallMs: baseWallMs + virtualElapsedMs,
      paused,
      fixedNow,
    });

    globalThis.__pwClock = {
      fastForward: async (d) => {
        await fastForward(d);
        return snapshot();
      },
      runFor: async (d) => {
        await runFor(d);
        return snapshot();
      },
      async pauseAt(targetWallMs) {
        paused = true;
        stopResumeDriver();
        fixedNow = null;
        const delta = targetWallMs - currentWallNow();
        if (delta > 0) {
          await fastForward(delta);
        } else {
          baseWallMs = targetWallMs - virtualElapsedMs;
        }
        return snapshot();
      },
      resume() {
        paused = false;
        fixedNow = null;
        startResumeDriver();
        return snapshot();
      },
      setFixedTime(targetWallMs) {
        fixedNow = targetWallMs;
        return snapshot();
      },
      setSystemTime(targetWallMs) {
        fixedNow = null;
        baseWallMs = targetWallMs - virtualElapsedMs;
        return snapshot();
      },
      snapshot,
      now: currentWallNow,
    };
  })();`;
}

export class Clock {
  private readonly page: Page;
  private installed = false;
  private initScriptId: string | null = null;
  private syncedWallMs: number | null = null;
  private syncedPaused = false;
  private syncedFixedNow: number | null = null;

  constructor(page: Page) {
    this.page = page;
  }

  private async syncInitScript(): Promise<void> {
    if (!this.installed) return;
    const script = buildFakeClockInitScript(
      this.syncedWallMs,
      this.syncedPaused,
      this.syncedFixedNow,
      Date.now(),
    );
    if (this.initScriptId) {
      await this.page.port
        .requestJson({
          opcode: Opcode.OpCdpPassthrough,
          slotId: this.page.slotId,
          slotGen: this.page.slotGen,
          timeoutMs: this.page.defaultActionTimeoutMs,
          body: {
            method: "Page.removeScriptToEvaluateOnNewDocument",
            params: { identifier: this.initScriptId },
          },
        })
        .catch(() => {});
      this.initScriptId = null;
    }
    const { value } = await this.page.port.requestJson<{ identifier?: string }>({
      opcode: Opcode.OpCdpPassthrough,
      slotId: this.page.slotId,
      slotGen: this.page.slotGen,
      timeoutMs: this.page.defaultActionTimeoutMs,
      body: {
        method: "Page.addScriptToEvaluateOnNewDocument",
        params: { source: script },
      },
    });
    this.initScriptId = value.identifier ?? null;
  }

  private applySnapshot(snap: { wallMs: number; paused: boolean; fixedNow: number | null }): void {
    this.syncedWallMs = snap.wallMs;
    this.syncedPaused = snap.paused;
    this.syncedFixedNow = snap.fixedNow;
  }

  async install(options?: { time?: number | string | Date }): Promise<void> {
    const initialMs = options?.time !== undefined ? parseClockTimestamp(options.time) : Date.now();
    this.syncedWallMs = initialMs;
    this.syncedPaused = false;
    this.syncedFixedNow = null;
    this.installed = true;
    const script = buildFakeClockInitScript(initialMs, false, null, Date.now());
    await this.syncInitScript();
    const snap = await this.page.evaluate((src) => {
      if (!(globalThis as any).__pwClock) {
        (0, eval)(src);
      }
      return (globalThis as any).__pwClock.snapshot();
    }, script);
    this.applySnapshot(snap);
  }

  private async ensureInstalledOnCurrentDocument(): Promise<void> {
    const script = buildFakeClockInitScript(
      this.syncedWallMs,
      this.syncedPaused,
      this.syncedFixedNow,
      Date.now(),
    );
    if (!this.installed) {
      this.installed = true;
      await this.syncInitScript();
    }
    const snap = await this.page.evaluate((src) => {
      if (!(globalThis as any).__pwClock) {
        (0, eval)(src);
      }
      return (globalThis as any).__pwClock.snapshot();
    }, script);
    this.applySnapshot(snap);
  }

  async setFixedTime(time: number | string | Date): Promise<void> {
    const ms = parseClockTimestamp(time);
    this.syncedFixedNow = ms;
    await this.ensureInstalledOnCurrentDocument();
    const snap = await this.page.evaluate((targetMs) => {
      return (globalThis as any).__pwClock.setFixedTime(targetMs);
    }, ms);
    this.applySnapshot(snap);
    await this.syncInitScript();
  }

  async setSystemTime(time: number | string | Date): Promise<void> {
    const ms = parseClockTimestamp(time);
    await this.ensureInstalledOnCurrentDocument();
    const snap = await this.page.evaluate((targetMs) => {
      return (globalThis as any).__pwClock.setSystemTime(targetMs);
    }, ms);
    this.applySnapshot(snap);
    await this.syncInitScript();
  }

  async fastForward(ticks: number | string): Promise<void> {
    const delta = parseClockTicks(ticks);
    await this.ensureInstalledOnCurrentDocument();
    const snap = await this.page.evaluate(async (d) => {
      return await (globalThis as any).__pwClock.fastForward(d);
    }, delta);
    this.applySnapshot(snap);
    await this.syncInitScript();
  }

  async runFor(ticks: number | string): Promise<void> {
    const delta = parseClockTicks(ticks);
    await this.ensureInstalledOnCurrentDocument();
    const snap = await this.page.evaluate(async (d) => {
      return await (globalThis as any).__pwClock.runFor(d);
    }, delta);
    this.applySnapshot(snap);
    await this.syncInitScript();
  }

  async pauseAt(time: number | string | Date): Promise<void> {
    const ms = parseClockTimestamp(time);
    await this.ensureInstalledOnCurrentDocument();
    const snap = await this.page.evaluate(async (targetMs) => {
      return await (globalThis as any).__pwClock.pauseAt(targetMs);
    }, ms);
    this.applySnapshot(snap);
    await this.syncInitScript();
  }

  async resume(): Promise<void> {
    await this.ensureInstalledOnCurrentDocument();
    const snap = await this.page.evaluate(() => {
      return (globalThis as any).__pwClock.resume();
    });
    this.applySnapshot(snap);
    await this.syncInitScript();
  }
}

export class Keyboard {
  private readonly page: Page;
  constructor(page: Page) {
    this.page = page;
  }

  async press(key: string): Promise<void> {
    await this.page.port.requestJson({
      opcode: Opcode.OpInputRaw,
      subcode: 1,
      slotId: this.page.slotId,
      slotGen: this.page.slotGen,
      timeoutMs: this.page.defaultActionTimeoutMs,
      body: { key },
    });
  }

  async type(text: string): Promise<void> {
    await this.page.port.requestJson({
      opcode: Opcode.OpInputRaw,
      subcode: 2,
      slotId: this.page.slotId,
      slotGen: this.page.slotGen,
      timeoutMs: this.page.defaultActionTimeoutMs,
      body: { text },
    });
  }
}

export class Mouse {
  private readonly page: Page;
  constructor(page: Page) {
    this.page = page;
  }

  async move(x: number, y: number): Promise<void> {
    await this.page.port.requestJson({
      opcode: Opcode.OpInputRaw,
      subcode: 3,
      slotId: this.page.slotId,
      slotGen: this.page.slotGen,
      timeoutMs: this.page.defaultActionTimeoutMs,
      body: { x, y },
    });
  }

  async click(
    x: number,
    y: number,
    options: { button?: "left" | "right" | "middle" } = {},
  ): Promise<void> {
    await this.page.port.requestJson({
      opcode: Opcode.OpInputRaw,
      subcode: 4,
      slotId: this.page.slotId,
      slotGen: this.page.slotGen,
      timeoutMs: this.page.defaultActionTimeoutMs,
      body: { x, y, button: options.button ?? "left" },
    });
  }
}

interface CdpFrameTreeNode {
  frame?: { id?: string; parentId?: string; url?: string };
  childFrames?: CdpFrameTreeNode[];
}

function routeMatchersEqual(a: UrlMatcher, b: UrlMatcher): boolean {
  if (a === b) return true;
  if (a instanceof RegExp && b instanceof RegExp) {
    return a.source === b.source && a.flags === b.flags;
  }
  return false;
}

export class Frame implements LocatorOwner {
  readonly pageObj: Page;
  readonly frameId: string | null;
  private parentFrameObj: Frame | null = null;
  private childFramesList: Frame[] = [];
  private childFrameUrl = "about:blank";

  constructor(page: Page, frameId: string | null) {
    this.pageObj = page;
    this.frameId = frameId;
  }

  /** @internal */
  _setHierarchy(parent: Frame | null, children: Frame[], url?: string): void {
    this.parentFrameObj = parent;
    this.childFramesList = children;
    if (typeof url === "string") {
      this.childFrameUrl = url;
    }
  }

  parentFrame(): Frame | null {
    return this.parentFrameObj;
  }

  childFrames(): Frame[] {
    return [...this.childFramesList];
  }

  get port(): PortClient {
    return this.pageObj.port;
  }
  get slotId(): number {
    return this.pageObj.slotId;
  }
  get slotGen(): number {
    return this.pageObj.slotGen;
  }
  get defaultActionTimeoutMs(): number {
    return this.pageObj.defaultActionTimeoutMs;
  }
  get defaultExpectTimeoutMs(): number {
    return this.pageObj.defaultExpectTimeoutMs;
  }

  page(): Page {
    return this.pageObj;
  }

  hasConsoleOrErrorListeners(): boolean {
    return this.pageObj.hasConsoleOrErrorListeners();
  }

  resolveElementFrames(objectId: string): Promise<ResolvedElementFrames<Frame>> {
    return this.pageObj.resolveElementFrames(objectId);
  }

  url(): string {
    if (!this.frameId) {
      return this.pageObj.url();
    }
    return this.childFrameUrl;
  }

  async title(): Promise<string> {
    return this.evaluate(() => document.title);
  }

  async content(): Promise<string> {
    return this.evaluate(() => document.documentElement.outerHTML);
  }

  async evaluate<R, Arg = undefined>(
    pageFunction: ((arg: Arg) => R | Promise<R>) | string,
    arg?: Arg,
  ): Promise<R> {
    const trackMainUrl = !this.frameId && typeof pageFunction === "function";
    const callExpr =
      typeof pageFunction === "string"
        ? pageFunction
        : `(${pageFunction.toString()})(${arg === undefined ? "undefined" : JSON.stringify(arg)})`;
    const expr = trackMainUrl
      ? `Promise.resolve(${callExpr}).then((__v) => ({ __pwEvalEnvelope: true, __v, __u: typeof location === "object" && location && typeof location.href === "string" ? location.href : "" }))`
      : callExpr;
    const { value } = await this.port.requestJson<{ result?: { value?: any } }>({
      opcode: Opcode.OpEval,
      subcode: 1,
      slotId: this.slotId,
      slotGen: this.slotGen,
      timeoutMs: this.defaultActionTimeoutMs,
      body: {
        expression: expr,
        ...(this.frameId ? { frameId: this.frameId } : {}),
      },
    });
    this.port.drainOnce();
    const raw = value.result?.value;
    if (trackMainUrl && raw && typeof raw === "object" && raw.__pwEvalEnvelope === true) {
      if (typeof raw.__u === "string" && raw.__u.length > 0) {
        this.pageObj._syncMainFrameUrlFromEval(raw.__u);
      }
      return raw.__v as R;
    }
    return raw as R;
  }

  async evaluateHandle<T = any, Arg = undefined>(
    pageFunction: ((arg: Arg) => T | Promise<T>) | string,
    arg?: Arg,
  ): Promise<JSHandle<T>> {
    const expr =
      typeof pageFunction === "string"
        ? pageFunction
        : `(${pageFunction.toString()})(${arg === undefined ? "undefined" : JSON.stringify(arg)})`;
    const { value } = await this.port.requestJson<{
      result?: { objectId?: string; subtype?: string };
    }>({
      opcode: Opcode.OpEval,
      subcode: 3,
      slotId: this.slotId,
      slotGen: this.slotGen,
      timeoutMs: this.defaultActionTimeoutMs,
      body: {
        expression: expr,
        ...(this.frameId ? { frameId: this.frameId } : {}),
      },
    });
    const objId = value.result?.objectId ?? "";
    if (value.result?.subtype === "node") {
      return new ElementHandle(this, objId) as unknown as JSHandle<T>;
    }
    return new JSHandle<T>(this, objId);
  }

  locator(selector: string, options?: FilterOptions): Locator {
    if (this.frameId) {
      throw new Error(
        "UnsupportedApiError: child-frame Locator queries require frame.evaluate() or main-frame locators",
      );
    }
    return this.pageObj.locator(selector, options);
  }

  getByRole(role: string, options: RoleOptions = {}): Locator {
    if (this.frameId) {
      throw new Error("UnsupportedApiError: child-frame getByRole requires main-frame locators");
    }
    return this.pageObj.getByRole(role, options);
  }

  getByText(text: string | RegExp, options: TextMatchOptions = {}): Locator {
    if (this.frameId) {
      throw new Error("UnsupportedApiError: child-frame getByText requires main-frame locators");
    }
    return this.pageObj.getByText(text, options);
  }

  getByLabel(text: string | RegExp, options: TextMatchOptions = {}): Locator {
    if (this.frameId) {
      throw new Error("UnsupportedApiError: child-frame getByLabel requires main-frame locators");
    }
    return this.pageObj.getByLabel(text, options);
  }

  getByPlaceholder(text: string | RegExp, options: TextMatchOptions = {}): Locator {
    if (this.frameId) {
      throw new Error(
        "UnsupportedApiError: child-frame getByPlaceholder requires main-frame locators",
      );
    }
    return this.pageObj.getByPlaceholder(text, options);
  }

  getByTestId(testId: string | RegExp): Locator {
    if (this.frameId) {
      throw new Error("UnsupportedApiError: child-frame getByTestId requires main-frame locators");
    }
    return this.pageObj.getByTestId(testId);
  }

  getByAltText(text: string | RegExp, options: TextMatchOptions = {}): Locator {
    if (this.frameId) {
      throw new Error("UnsupportedApiError: child-frame getByAltText requires main-frame locators");
    }
    return this.pageObj.getByAltText(text, options);
  }

  getByTitle(text: string | RegExp, options: TextMatchOptions = {}): Locator {
    if (this.frameId) {
      throw new Error("UnsupportedApiError: child-frame getByTitle requires main-frame locators");
    }
    return this.pageObj.getByTitle(text, options);
  }
}

type EventHandler = (...args: any[]) => void;

interface ActiveWaiter {
  reject: (err: Error) => void;
}

export class Dialog {
  private readonly ownerPage: Page;
  private readonly dialogType: string;
  private readonly dialogMessage: string;
  private readonly dialogDefaultValue: string;
  private handled = false;

  constructor(page: Page, type: string, message: string, defaultValue: string) {
    this.ownerPage = page;
    this.dialogType = type;
    this.dialogMessage = message;
    this.dialogDefaultValue = defaultValue;
  }

  type(): string {
    return this.dialogType;
  }

  message(): string {
    return this.dialogMessage;
  }

  defaultValue(): string {
    return this.dialogDefaultValue;
  }

  page(): Page {
    return this.ownerPage;
  }

  async accept(promptText?: string): Promise<void> {
    if (this.handled) return;
    this.handled = true;
    await this.ownerPage.port.requestJson({
      opcode: Opcode.OpCdpPassthrough,
      slotId: this.ownerPage.slotId,
      slotGen: this.ownerPage.slotGen,
      timeoutMs: this.ownerPage.defaultActionTimeoutMs,
      body: {
        method: "Page.handleJavaScriptDialog",
        params: {
          accept: true,
          ...(promptText !== undefined ? { promptText } : {}),
        },
      },
    });
  }

  async dismiss(): Promise<void> {
    if (this.handled) return;
    this.handled = true;
    await this.ownerPage.port.requestJson({
      opcode: Opcode.OpCdpPassthrough,
      slotId: this.ownerPage.slotId,
      slotGen: this.ownerPage.slotGen,
      timeoutMs: this.ownerPage.defaultActionTimeoutMs,
      body: {
        method: "Page.handleJavaScriptDialog",
        params: { accept: false },
      },
    });
  }
}

export class FileChooser {
  private readonly ownerPage: Page;
  private readonly multiple: boolean;
  private readonly backendNodeId: number | null;

  constructor(page: Page, multiple: boolean, backendNodeId: number | null) {
    this.ownerPage = page;
    this.multiple = multiple;
    this.backendNodeId = backendNodeId;
  }

  page(): Page {
    return this.ownerPage;
  }

  isMultiple(): boolean {
    return this.multiple;
  }

  async setFiles(files: SetInputFilesInput): Promise<void> {
    if (this.backendNodeId === null) {
      throw new Error("FileChooser.setFiles failed: missing backendNodeId from browser");
    }
    const resolvedPaths = this.ownerPage._materializeInputFiles(files);
    await this.ownerPage.port.requestJson({
      opcode: Opcode.OpCdpPassthrough,
      slotId: this.ownerPage.slotId,
      slotGen: this.ownerPage.slotGen,
      timeoutMs: this.ownerPage.defaultActionTimeoutMs,
      body: {
        method: "DOM.setFileInputFiles",
        params: {
          backendNodeId: this.backendNodeId,
          files: resolvedPaths,
        },
      },
    });
    this.ownerPage.port.drainOnce();
  }
}

export class Download {
  private readonly ownerPage: Page;
  private readonly guid: string;
  private readonly downloadUrl: string;
  private readonly filename: string;
  private readonly filePath: string;
  private readonly donePromise: Promise<string | null>;
  private resolveDone!: (failureReason: string | null) => void;
  private settled = false;

  constructor(
    page: Page,
    guid: string,
    url: string,
    suggestedFilename: string,
    downloadDir: string,
  ) {
    this.ownerPage = page;
    this.guid = guid;
    this.downloadUrl = url;
    this.filename = suggestedFilename;
    this.filePath = join(downloadDir, guid);
    this.donePromise = new Promise<string | null>((res) => {
      this.resolveDone = (reason) => {
        if (this.settled) return;
        this.settled = true;
        res(reason);
      };
    });
  }

  /** @internal */
  _onProgress(state: string): void {
    if (state === "completed") {
      this.resolveDone(null);
    } else if (state === "canceled") {
      this.resolveDone("canceled");
    }
  }

  /** @internal */
  _onAbort(reason: string): void {
    this.resolveDone(reason);
  }

  page(): Page {
    return this.ownerPage;
  }

  url(): string {
    return this.downloadUrl;
  }

  suggestedFilename(): string {
    return this.filename;
  }

  async failure(): Promise<string | null> {
    return await this.donePromise;
  }

  async path(): Promise<string | null> {
    const err = await this.donePromise;
    if (err) return null;
    return this.filePath;
  }

  async saveAs(destPath: string): Promise<void> {
    const src = await this.path();
    if (!src) {
      throw new Error("Download.saveAs failed: download did not complete");
    }
    const absDest = resolve(destPath);
    mkdirSync(dirname(absDest), { recursive: true });
    copyFileSync(src, absDest);
  }

  async delete(): Promise<void> {
    await this.donePromise;
    if (existsSync(this.filePath)) {
      rmSync(this.filePath, { force: true });
    }
  }

  async cancel(): Promise<void> {
    if (this.settled) return;
    await this.ownerPage.port.requestJson({
      opcode: Opcode.OpCdpPassthrough,
      slotId: this.ownerPage.slotId,
      slotGen: this.ownerPage.slotGen,
      timeoutMs: this.ownerPage.defaultActionTimeoutMs,
      body: {
        method: "Browser.cancelDownload",
        root: true,
        params: {
          guid: this.guid,
          browserContextId: this.ownerPage.context().browserContextId,
        },
      },
    });
    this.resolveDone("canceled");
  }
}

export class CDPSession {
  private readonly ownerPage: Page;
  private readonly listeners = new Map<string, Set<(params: any) => void>>();
  private detached = false;

  constructor(page: Page) {
    this.ownerPage = page;
  }

  /** @internal */
  _dispatchEvent(method: string, params: any): void {
    if (this.detached) return;
    const set = this.listeners.get(method);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(params);
      } catch {
        // user CDP listener errors do not break event dispatch
      }
    }
  }

  async send<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (this.detached) {
      throw new Error("TargetClosedError: CDP session has been detached");
    }
    const { value } = await this.ownerPage.port.requestJson<T>({
      opcode: Opcode.OpCdpPassthrough,
      slotId: this.ownerPage.slotId,
      slotGen: this.ownerPage.slotGen,
      timeoutMs: this.ownerPage.defaultActionTimeoutMs,
      body: { method, params },
    });
    this.ownerPage.port.drainOnce();
    return value;
  }

  on(event: string, listener: (params: any) => void): this {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return this;
  }

  once(event: string, listener: (params: any) => void): this {
    const wrapped = (params: any) => {
      this.off(event, wrapped);
      listener(params);
    };
    return this.on(event, wrapped);
  }

  off(event: string, listener: (params: any) => void): this {
    this.listeners.get(event)?.delete(listener);
    return this;
  }

  async detach(): Promise<void> {
    if (this.detached) return;
    this.detached = true;
    this.listeners.clear();
    await this.ownerPage._detachCdpSession(this);
  }
}

export class Browser {
  private readonly leaseFactory: (
    overrides?: UseOptions,
  ) => Promise<{ context: BrowserContext; page: Page }>;
  private readonly trackedContexts = new Set<BrowserContext>();
  private connected = true;

  constructor(
    leaseFactory: (overrides?: UseOptions) => Promise<{ context: BrowserContext; page: Page }>,
  ) {
    this.leaseFactory = leaseFactory;
  }

  async newContext(options: UseOptions = {}): Promise<BrowserContext> {
    if (!this.connected) {
      throw new Error("TargetClosedError: Browser has been closed");
    }
    const { context } = await this.leaseFactory(options);
    context._markPrimaryPageUnclaimed();
    this.trackedContexts.add(context);
    context._onClose(() => {
      this.trackedContexts.delete(context);
    });
    return context;
  }

  async newPage(options: UseOptions = {}): Promise<Page> {
    const ctx = await this.newContext(options);
    return await ctx.newPage();
  }

  contexts(): BrowserContext[] {
    return [...this.trackedContexts];
  }

  isConnected(): boolean {
    return this.connected;
  }

  version(): string {
    return "chromium-headless-shell";
  }

  async close(): Promise<void> {
    for (const ctx of [...this.trackedContexts]) {
      await ctx.close().catch(() => {});
    }
    this.trackedContexts.clear();
  }
}

export class BrowserContext {
  readonly port: PortClient;
  readonly browserContextId: string;
  readonly useOptions: UseOptions;
  readonly request: APIRequestContext;
  private readonly pagesList: Page[] = [];
  private readonly contextRoutes: RegisteredRoute[] = [];
  private readonly closeCallbacks: Array<() => void> = [];
  private readonly ctxListeners = new Map<string, Set<EventHandler>>();
  private readonly ctxWaiters = new Set<ActiveWaiter>();
  private unclaimedPrimaryPage = false;
  private closed = false;
  private leaseReleasePromise: Promise<void> | null = null;

  constructor(
    port: PortClient,
    browserContextId: string,
    slotId: number,
    slotGen: number,
    useOptions: UseOptions,
  ) {
    this.port = port;
    this.browserContextId = browserContextId;
    this.useOptions = useOptions;
    this.request = new APIRequestContext({
      baseURL: useOptions.baseURL,
      extraHTTPHeaders: useOptions.extraHTTPHeaders,
      cookieBridge: {
        readCookies: async (url) => {
          const { value } = await this.port.requestJson<{
            cookies?: Array<{
              name: string;
              value: string;
              domain?: string;
              path?: string;
              secure?: boolean;
              expires?: number;
              session?: boolean;
              partitionKey?: string | { topLevelSite?: string; hasCrossSiteAncestor?: boolean };
              partitionKeyOpaque?: boolean;
            }>;
          }>({
            opcode: Opcode.OpCtxCookies,
            subcode: 1,
            slotId,
            slotGen,
          });
          const nowMs = Date.now();
          const reqTopSite = registrableSiteOrigin(url);
          const matched = (value.cookies ?? []).filter((c) => {
            if (c.partitionKeyOpaque) {
              return false;
            }
            let partitionKey: CookiePartitionKey | undefined;
            if (typeof c.partitionKey === "string" && c.partitionKey.length > 0) {
              try {
                partitionKey = {
                  topLevelSite: registrableSiteOrigin(new URL(c.partitionKey)),
                  hasCrossSiteAncestor: false,
                };
              } catch {
                return false;
              }
            } else if (c.partitionKey && typeof c.partitionKey === "object") {
              if (c.partitionKey.hasCrossSiteAncestor) {
                return false;
              }
              const rawSite = c.partitionKey.topLevelSite ?? "";
              if (!rawSite) return false;
              try {
                partitionKey = {
                  topLevelSite: registrableSiteOrigin(new URL(rawSite)),
                  hasCrossSiteAncestor: Boolean(c.partitionKey.hasCrossSiteAncestor),
                };
              } catch {
                return false;
              }
            }
            const rawDomain = c.domain ?? "";
            const hostOnly = !rawDomain.startsWith(".");
            const domain = rawDomain.replace(/^\.+/, "").toLowerCase();
            if (!hostOnly && isPublicSuffix(domain)) {
              return false;
            }
            const expiresAtMs =
              c.session || c.expires === undefined || c.expires <= 0 ? null : c.expires * 1000;
            return cookieMatchesUrl(
              {
                domain,
                hostOnly,
                path: c.path ?? "/",
                secure: Boolean(c.secure),
                partitionKey,
                expiresAtMs,
              },
              url,
              nowMs,
              reqTopSite,
              false,
            );
          });
          matched.sort((a, b) => (b.path?.length ?? 1) - (a.path?.length ?? 1));
          return matched.map((c) => `${c.name}=${c.value}`).join("; ");
        },
        writeSetCookies: async (url, setCookies) => {
          const nowMs = Date.now();
          const cdpCookies: Array<Record<string, unknown>> = [];
          for (const raw of setCookies) {
            const parsed = parseSetCookieHeader(raw, url, nowMs);
            if (!parsed) continue;
            const { cookie, deleteExisting } = parsed;
            const entry: Record<string, unknown> = {
              name: cookie.name,
              value: deleteExisting ? "" : cookie.value,
              url: url.toString(),
              path: cookie.path,
              secure: cookie.secure,
              httpOnly: cookie.httpOnly,
            };
            if (!cookie.hostOnly) {
              entry.domain = `.${cookie.domain}`;
            }
            if (cookie.sameSite) {
              entry.sameSite = cookie.sameSite;
            }
            if (cookie.partitionKey) {
              entry.partitionKey = {
                topLevelSite: cookie.partitionKey.topLevelSite,
                hasCrossSiteAncestor: cookie.partitionKey.hasCrossSiteAncestor,
              };
            }
            if (deleteExisting) {
              entry.expires = 1;
            } else if (cookie.expiresAtMs !== null) {
              entry.expires = Math.floor(cookie.expiresAtMs / 1000);
            }
            cdpCookies.push(entry);
          }
          if (cdpCookies.length > 0) {
            await this.port.requestJson({
              opcode: Opcode.OpCtxCookies,
              subcode: 2,
              slotId,
              slotGen,
              body: { cookies: cdpCookies },
            });
          }
        },
      },
    });
  }

  /** @internal */
  _attachPrimaryPage(page: Page): void {
    this.pagesList.push(page);
  }

  /** @internal */
  _attachSecondaryPage(page: Page): void {
    if (!this.pagesList.includes(page)) {
      this.pagesList.push(page);
    }
  }

  /** @internal */
  _detachSecondaryPage(page: Page): void {
    const idx = this.pagesList.indexOf(page);
    if (idx > 0) {
      this.pagesList.splice(idx, 1);
    }
  }

  /** @internal */
  _emitPage(page: Page): void {
    const set = this.ctxListeners.get("page");
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(page);
      } catch {
        // user context event errors do not disrupt dispatch
      }
    }
  }

  on(event: "page", listener: (page: Page) => void): this;
  on(event: string, listener: EventHandler): this;
  on(event: string, listener: EventHandler): this {
    let set = this.ctxListeners.get(event);
    if (!set) {
      set = new Set();
      this.ctxListeners.set(event, set);
    }
    set.add(listener);
    if (!this.closed && this.pagesList[0]) {
      void this.pagesList[0]._startEventSubscription().catch(() => {});
    }
    return this;
  }

  off(event: "page", listener: (page: Page) => void): this;
  off(event: string, listener: EventHandler): this;
  off(event: string, listener: EventHandler): this {
    this.ctxListeners.get(event)?.delete(listener);
    return this;
  }

  once(event: "page", listener: (page: Page) => void): this;
  once(event: string, listener: EventHandler): this;
  once(event: string, listener: EventHandler): this {
    const wrapper: EventHandler = (...args) => {
      this.off(event, wrapper);
      listener(...args);
    };
    return this.on(event, wrapper);
  }

  waitForEvent(
    event: "page",
    optionsOrPredicate?:
      | ((page: Page) => boolean | Promise<boolean>)
      | { predicate?: (page: Page) => boolean | Promise<boolean>; timeout?: number },
  ): Promise<Page>;
  waitForEvent<T = any>(
    event: string,
    optionsOrPredicate?:
      | ((item: T) => boolean | Promise<boolean>)
      | { predicate?: (item: T) => boolean | Promise<boolean>; timeout?: number },
  ): Promise<T>;
  waitForEvent<T = any>(
    event: string,
    optionsOrPredicate?:
      | ((item: T) => boolean | Promise<boolean>)
      | { predicate?: (item: T) => boolean | Promise<boolean>; timeout?: number },
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(
        new Error("TargetClosedError: Target page, context or browser has been closed"),
      );
    }
    const pred =
      typeof optionsOrPredicate === "function" ? optionsOrPredicate : optionsOrPredicate?.predicate;
    const timeoutMs =
      typeof optionsOrPredicate === "object" && optionsOrPredicate?.timeout !== undefined
        ? optionsOrPredicate.timeout
        : (this.pagesList[0]?.defaultActionTimeoutMs ?? 30_000);

    return new Promise<T>((resolveWait, rejectWait) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (err: Error | null, value?: T) => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        this.ctxWaiters.delete(waiter);
        this.off(event, onItem);
        if (err) rejectWait(err);
        else resolveWait(value as T);
      };
      const waiter: ActiveWaiter = { reject: (err) => finish(err) };
      this.ctxWaiters.add(waiter);
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          finish(new Error(`context.waitForEvent('${event}') timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      const onItem = async (item: T) => {
        if (settled) return;
        try {
          if (!pred || Boolean(await pred(item))) {
            finish(null, item);
          }
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      };
      this.on(event, onItem);
      if (this.pagesList[0]) {
        this.pagesList[0]._startEventSubscription().catch((err) => {
          finish(err instanceof Error ? err : new Error(String(err)));
        });
      }
    });
  }

  /** @internal */
  _markPrimaryPageUnclaimed(): void {
    this.unclaimedPrimaryPage = true;
  }

  /** @internal */
  _markPrimaryPageClaimed(): void {
    this.unclaimedPrimaryPage = false;
  }

  /** @internal */
  _onClose(cb: () => void): void {
    this.closeCallbacks.push(cb);
  }

  /** @internal */
  _contextRoutes(): RegisteredRoute[] {
    return this.contextRoutes;
  }

  pages(): Page[] {
    return [...this.pagesList];
  }

  async newPage(): Promise<Page> {
    if (this.closed) {
      throw new Error("TargetClosedError: BrowserContext has been closed");
    }
    if (this.unclaimedPrimaryPage && this.pagesList.length > 0) {
      this.unclaimedPrimaryPage = false;
      return this.pagesList[0]!;
    }
    const primary = this.pagesList[0];
    if (!primary) {
      throw new Error("BrowserContext has no active primary page slot");
    }
    const preSubId = allocatePageSubId();
    const earlyEvents: Array<{ seq: number; rawEv: unknown }> = [];
    this.port.registerSubscription(preSubId, (seq, rawEv) => {
      earlyEvents.push({ seq, rawEv });
    });
    let lease: {
      slotId: number;
      slotGen: number;
      pageId: number;
      eventSeq: number;
      url?: string;
      subscribed?: boolean;
    };
    try {
      ({ value: lease } = await this.port.requestJson<typeof lease>({
        opcode: Opcode.OpCtxLease,
        subcode: 2,
        slotId: primary.slotId,
        slotGen: primary.slotGen,
        timeoutMs: primary.defaultActionTimeoutMs,
        body: { auto_subscribe_sub_id: preSubId },
      }));
    } catch (err) {
      this.port.unregisterSubscription(preSubId);
      throw err;
    }
    if (!lease.subscribed) {
      this.port.unregisterSubscription(preSubId);
    }
    const page = new Page({
      port: this.port,
      context: this,
      slotId: lease.slotId,
      slotGen: lease.slotGen,
      initialEventSeq: lease.eventSeq,
      initialUrl: lease.url,
      useOptions: this.useOptions,
      defaultTimeoutMs: primary.defaultActionTimeoutMs,
      expectTimeoutMs: primary.defaultExpectTimeoutMs,
      ...(lease.subscribed ? { preSubscribedSubId: preSubId, earlyEvents } : {}),
    });
    this._attachSecondaryPage(page);
    this._emitPage(page);
    return page;
  }

  async route(
    matcher: UrlMatcher,
    handler: RouteHandler,
    options: { times?: number } = {},
  ): Promise<void> {
    this.contextRoutes.push({
      matcher,
      handler,
      remainingTimes: options.times ?? null,
    });
    for (const p of this.pagesList) {
      await p._syncRouteEnablement();
    }
  }

  async unroute(matcher: UrlMatcher, handler?: RouteHandler): Promise<void> {
    for (let i = this.contextRoutes.length - 1; i >= 0; i--) {
      const r = this.contextRoutes[i]!;
      if (routeMatchersEqual(r.matcher, matcher) && (!handler || r.handler === handler)) {
        this.contextRoutes.splice(i, 1);
      }
    }
    for (const p of this.pagesList) {
      await p._syncRouteEnablement();
    }
  }

  async cookies(urls?: string | string[]): Promise<
    Array<{
      name: string;
      value: string;
      domain: string;
      path: string;
      expires: number;
      httpOnly: boolean;
      secure: boolean;
      sameSite: "Strict" | "Lax" | "None";
    }>
  > {
    const primary = this.pagesList[0];
    if (!primary) return [];
    const { value } = await this.port.requestJson<{
      cookies?: Array<{
        name: string;
        value: string;
        domain?: string;
        path?: string;
        expires?: number;
        session?: boolean;
        httpOnly?: boolean;
        secure?: boolean;
        sameSite?: string;
      }>;
    }>({
      opcode: Opcode.OpCtxCookies,
      subcode: 1,
      slotId: primary.slotId,
      slotGen: primary.slotGen,
    });
    const normalized = (value.cookies ?? []).map((c) => {
      const sameSite: "Strict" | "Lax" | "None" =
        c.sameSite === "Strict" || c.sameSite === "None" || c.sameSite === "Lax"
          ? c.sameSite
          : "Lax";
      const expires =
        c.session || c.expires === undefined || c.expires <= 0 ? -1 : Number(c.expires);
      return {
        name: c.name,
        value: c.value,
        domain: c.domain ?? "",
        path: c.path ?? "/",
        expires,
        httpOnly: Boolean(c.httpOnly),
        secure: Boolean(c.secure),
        sameSite,
      };
    });
    if (urls === undefined) {
      return normalized;
    }
    const urlList = (Array.isArray(urls) ? urls : [urls]).map((u) => new URL(u));
    if (urlList.length === 0) {
      return [];
    }
    const nowMs = Date.now();
    return normalized.filter((c) => {
      const hostOnly = !c.domain.startsWith(".");
      const cleanDomain = c.domain.replace(/^\.+/, "").toLowerCase();
      const expiresAtMs = c.expires <= 0 ? null : c.expires * 1000;
      return urlList.some((targetUrl) =>
        cookieMatchesUrl(
          {
            domain: cleanDomain,
            hostOnly,
            path: c.path,
            secure: c.secure,
            expiresAtMs,
          },
          targetUrl,
          nowMs,
          registrableSiteOrigin(targetUrl),
          false,
        ),
      );
    });
  }

  async addCookies(cookies: Array<Record<string, unknown>>): Promise<void> {
    const primary = this.pagesList[0];
    if (!primary) return;
    await this.port.requestJson({
      opcode: Opcode.OpCtxCookies,
      subcode: 2,
      slotId: primary.slotId,
      slotGen: primary.slotGen,
      body: { cookies },
    });
  }

  async clearCookies(): Promise<void> {
    const primary = this.pagesList[0];
    if (!primary) return;
    await this.port.requestJson({
      opcode: Opcode.OpCtxCookies,
      subcode: 3,
      slotId: primary.slotId,
      slotGen: primary.slotGen,
    });
  }

  async setOffline(offline: boolean): Promise<void> {
    for (const p of this.pagesList) {
      await this.port.requestJson({
        opcode: Opcode.OpCtxOffline,
        slotId: p.slotId,
        slotGen: p.slotGen,
        body: { offline },
      });
    }
  }

  async addInitScript(
    script: string | ((...args: any[]) => unknown),
    arg?: unknown,
  ): Promise<void> {
    const source =
      typeof script === "string"
        ? script
        : `(${script.toString()})(${arg === undefined ? "" : JSON.stringify(arg)})`;
    for (const p of this.pagesList) {
      await p.addInitScript(source);
    }
  }

  async grantPermissions(permissions: string[], options: { origin?: string } = {}): Promise<void> {
    const primary = this.pagesList[0];
    if (!primary) return;
    await this.port.requestJson({
      opcode: Opcode.OpCtxPermissions,
      subcode: 1,
      slotId: primary.slotId,
      slotGen: primary.slotGen,
      body: {
        permissions,
        ...(options.origin ? { origin: options.origin } : {}),
      },
    });
  }

  async clearPermissions(): Promise<void> {
    const primary = this.pagesList[0];
    if (!primary) return;
    await this.port.requestJson({
      opcode: Opcode.OpCtxPermissions,
      subcode: 2,
      slotId: primary.slotId,
      slotGen: primary.slotGen,
    });
  }

  async newCDPSession(page: Page | Frame): Promise<CDPSession> {
    const targetPage = page instanceof Page ? page : page.page();
    return await targetPage._createCdpSession();
  }

  async storageState(options: { path?: string } = {}): Promise<StorageStateData> {
    const rawCookies = await this.cookies();
    const cookies: StorageStateCookie[] = rawCookies.map((c: any) => ({
      name: String(c.name ?? ""),
      value: String(c.value ?? ""),
      domain: String(c.domain ?? ""),
      path: String(c.path ?? "/"),
      expires: typeof c.expires === "number" ? c.expires : -1,
      httpOnly: Boolean(c.httpOnly),
      secure: Boolean(c.secure),
      ...(c.sameSite === "Strict" || c.sameSite === "Lax" || c.sameSite === "None"
        ? { sameSite: c.sameSite }
        : {}),
    }));
    const originsMap = new Map<string, Array<{ name: string; value: string }>>();
    for (const p of this.pagesList) {
      const url = p.url();
      if (!url || url === "about:blank" || url.startsWith("data:")) continue;
      try {
        const snap = await p.evaluate(() => {
          const origin = window.location.origin;
          if (!origin || origin === "null") return null;
          const items: Array<{ name: string; value: string }> = [];
          for (let i = 0; i < window.localStorage.length; i++) {
            const k = window.localStorage.key(i);
            if (k !== null) {
              items.push({ name: k, value: window.localStorage.getItem(k) ?? "" });
            }
          }
          return { origin, localStorage: items };
        });
        if (snap && snap.origin && snap.localStorage.length > 0) {
          originsMap.set(snap.origin, snap.localStorage);
        }
      } catch {
        // ignore pages whose execution context is unavailable
      }
    }
    const origins: StorageStateOrigin[] = [...originsMap.entries()].map(
      ([origin, localStorage]) => ({ origin, localStorage }),
    );
    const state: StorageStateData = { cookies, origins };
    if (options.path) {
      const absPath = resolve(options.path);
      mkdirSync(dirname(absPath), { recursive: true });
      writeFileSync(absPath, JSON.stringify(state, null, 2), "utf8");
    }
    return state;
  }

  /** @internal */
  async _applyStorageState(stateOrPath: string | StorageStateData): Promise<void> {
    const state: StorageStateData =
      typeof stateOrPath === "string"
        ? (JSON.parse(readFileSync(resolve(stateOrPath), "utf8")) as StorageStateData)
        : stateOrPath;
    if (Array.isArray(state.cookies) && state.cookies.length > 0) {
      await this.addCookies(state.cookies as unknown as Array<Record<string, unknown>>);
    }
    if (Array.isArray(state.origins) && state.origins.length > 0) {
      const originPayload = state.origins.filter(
        (o) => o && typeof o.origin === "string" && Array.isArray(o.localStorage),
      );
      if (originPayload.length > 0) {
        const script = `((origins) => {
          try {
            const key = "__pw_ss_hydrated__";
            if (window.sessionStorage.getItem(key)) return;
            const cur = window.location.origin;
            for (const entry of origins) {
              if (entry.origin === cur) {
                for (const item of entry.localStorage) {
                  window.localStorage.setItem(item.name, item.value);
                }
                window.sessionStorage.setItem(key, "1");
                break;
              }
            }
          } catch {}
        })(${JSON.stringify(originPayload)});`;
        await this.addInitScript(script);
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const closeErr = new Error(
      "TargetClosedError: Target page, context or browser has been closed",
    );
    for (const w of [...this.ctxWaiters]) {
      w.reject(closeErr);
    }
    this.ctxWaiters.clear();
    for (const cb of this.closeCallbacks.splice(0)) {
      cb();
    }
    await this.request.dispose().catch(() => {});
    // Close secondary pages first so the primary slot releases the BrowserContext last.
    const secondary = this.pagesList.slice(1);
    for (const p of secondary) {
      await p.close().catch(() => {});
    }
    const primary = this.pagesList[0];
    if (primary) {
      await primary.close();
    }
  }
}

export class Page implements LocatorOwner {
  readonly port: PortClient;
  readonly slotId: number;
  readonly slotGen: number;
  readonly defaultActionTimeoutMs: number;
  readonly defaultExpectTimeoutMs: number;
  readonly defaultNavigationTimeoutMs: number;
  readonly clock: Clock;
  readonly keyboard: Keyboard;
  readonly mouse: Mouse;
  readonly request: APIRequestContext;

  private readonly ctx: BrowserContext;
  private readonly openerPage: Page | null;
  private readonly baseURL?: string;
  private readonly mainFrameObj: Frame;
  private readonly childFramesById = new Map<string, Frame>();
  private viewport: ViewportSize | null;
  private currentUrlValue = "about:blank";
  private lastDrainedSeq = 0;
  private subId = 0;
  private subscriptionPromise: Promise<void> | null = null;
  private closed = false;
  private leaseReleasePromise: Promise<void> | null = null;

  // Bounded identity-preserving Request/Response cache (`P2-04`)
  private readonly requestsByNetId = new Map<string, Request>();
  private readonly responsesByNetId = new Map<string, Response>();
  private readonly completedNetIds: string[] = [];
  private readonly listeners = new Map<string, Set<EventHandler>>();
  private readonly activeWaiters = new Set<ActiveWaiter>();
  private readonly pageRoutes: RegisteredRoute[] = [];
  private readonly activeRouteTasks = new Set<Promise<void>>();
  private readonly urlWaiters = new Set<() => void>();
  private readonly cdpSessions = new Set<CDPSession>();
  private readonly downloadsByGuid = new Map<string, Download>();
  private downloadDir: string | null = null;
  private downloadsEnablePromise: Promise<void> | null = null;
  private fileChooserEnablePromise: Promise<void> | null = null;
  private tempFilesDir: string | null = null;
  private subscriptionReady = false;
  private drainingRoutes = false;
  private readonly unhandledRouteErrors: Error[] = [];
  private routeEnabledOnBackend = false;
  private readonly consoleBuffer: Array<{ type: () => string; text: () => string }> = [];
  private readonly pageErrorsBuffer: Error[] = [];
  private readonly causalEvents: Array<{
    atMs: number;
    kind: "http_response" | "http_failed" | "console_error" | "pageerror";
    summary: string;
    status?: number;
    url?: string;
    message?: string;
  }> = [];
  private readonly readinessUseOptions: UseOptions;
  // O(1) non-evicting strictReadiness violation latch: evaluates every arriving event exactly once
  // with stateless RegExp matching so unlimited exempted events can never evict a real violation.
  private firstStrictReadinessViolation: Error | null = null;

  private static testRegExpStateless(re: RegExp, text: string): boolean {
    re.lastIndex = 0;
    return re.test(text);
  }

  private static matchesAllowText(
    text: string,
    allowList: Array<string | RegExp> | undefined,
  ): boolean {
    if (!allowList || allowList.length === 0) return false;
    return allowList.some((rule) =>
      typeof rule === "string" ? text.includes(rule) : Page.testRegExpStateless(rule, text),
    );
  }

  private static matchesAllowHttp(
    status: number | undefined,
    url: string,
    summary: string,
    allowList: Array<number | string | RegExp> | undefined,
  ): boolean {
    if (!allowList || allowList.length === 0) return false;
    return allowList.some((rule) => {
      if (typeof rule === "number") return status === rule;
      if (typeof rule === "string") return url.includes(rule) || summary.includes(rule);
      return Page.testRegExpStateless(rule, url) || Page.testRegExpStateless(rule, summary);
    });
  }

  private pushCausalEvent(entry: {
    kind: "http_response" | "http_failed" | "console_error" | "pageerror";
    summary: string;
    status?: number;
    url?: string;
    message?: string;
  }): void {
    const timed = { atMs: performance.now(), ...entry };
    this.causalEvents.push(timed);
    if (this.causalEvents.length > 16) {
      this.causalEvents.shift();
    }
    if (this.readinessUseOptions.strictReadiness && this.firstStrictReadinessViolation === null) {
      if (entry.kind === "pageerror") {
        if (
          !Page.matchesAllowText(
            entry.message ?? entry.summary,
            this.readinessUseOptions.allowConsoleErrors,
          )
        ) {
          this.firstStrictReadinessViolation = new Error(
            `StrictReadinessError: Uncaught pageerror during test: ${entry.summary}`,
          );
        }
      } else if (entry.kind === "console_error") {
        if (
          !Page.matchesAllowText(
            entry.message ?? entry.summary,
            this.readinessUseOptions.allowConsoleErrors,
          )
        ) {
          this.firstStrictReadinessViolation = new Error(
            `StrictReadinessError: Unexempted console.error during test: ${entry.summary}`,
          );
        }
      } else if (entry.kind === "http_response" && (entry.status ?? 0) >= 500) {
        if (
          !Page.matchesAllowHttp(
            entry.status,
            entry.url ?? "",
            entry.summary,
            this.readinessUseOptions.allowHttpErrors,
          )
        ) {
          this.firstStrictReadinessViolation = new Error(
            `StrictReadinessError: Unexempted HTTP ${entry.status} response: ${entry.summary}`,
          );
        }
      }
    }
  }

  /** @internal */
  _getCausalEvents(): ReadonlyArray<{
    atMs: number;
    kind: "http_response" | "http_failed" | "console_error" | "pageerror";
    summary: string;
    status?: number;
    url?: string;
    message?: string;
  }> {
    return this.causalEvents;
  }

  /** @internal */
  _getStrictReadinessViolation(): Error | null {
    return this.firstStrictReadinessViolation;
  }

  constructor(init: {
    port: PortClient;
    context: BrowserContext;
    slotId: number;
    slotGen: number;
    initialEventSeq: number;
    initialUrl?: string;
    opener?: Page | null;
    useOptions: UseOptions;
    defaultTimeoutMs: number;
    expectTimeoutMs: number;
    preSubscribedSubId?: number;
    earlyEvents?: Array<{ seq: number; rawEv: unknown }>;
  }) {
    this.port = init.port;
    this.ctx = init.context;
    this.openerPage = init.opener ?? null;
    this.slotId = init.slotId;
    this.slotGen = init.slotGen;
    this.lastDrainedSeq = init.initialEventSeq;
    if (init.initialUrl) {
      this.currentUrlValue = init.initialUrl;
    }
    this.baseURL = init.useOptions.baseURL;
    this.readinessUseOptions = init.useOptions;
    this.mainFrameObj = new Frame(this, null);
    this.viewport =
      init.useOptions.viewport === undefined
        ? { width: 1280, height: 720 }
        : init.useOptions.viewport;
    this.defaultActionTimeoutMs = init.useOptions.actionTimeout ?? init.defaultTimeoutMs;
    this.defaultNavigationTimeoutMs = init.useOptions.navigationTimeout ?? init.defaultTimeoutMs;
    this.defaultExpectTimeoutMs = init.expectTimeoutMs;
    this.clock = new Clock(this);
    this.keyboard = new Keyboard(this);
    this.mouse = new Mouse(this);
    this.request = init.context.request;
    if (init.preSubscribedSubId && init.preSubscribedSubId > 0) {
      const subId = init.preSubscribedSubId;
      this.subId = subId;
      this.subscriptionReady = true;
      this.subscriptionPromise = Promise.resolve();
      this.port.registerSubscription(subId, (seq, rawEv) => {
        if (seq > this.lastDrainedSeq) {
          this.lastDrainedSeq = seq;
        }
        this.handleBackendEvent(rawEv as { seq: number; kind: string; data: Record<string, any> });
      });
      if (init.earlyEvents && init.earlyEvents.length > 0) {
        for (const item of init.earlyEvents) {
          if (item.seq > this.lastDrainedSeq) {
            this.lastDrainedSeq = item.seq;
          }
          this.handleBackendEvent(
            item.rawEv as { seq: number; kind: string; data: Record<string, any> },
          );
        }
      }
    }
  }

  mainFrame(): Frame {
    return this.mainFrameObj;
  }

  opener(): Page | null {
    return this.openerPage && !this.openerPage.isClosed() ? this.openerPage : null;
  }

  async frames(): Promise<Frame[]> {
    const { ordered } = await this._syncFrameTree();
    return ordered;
  }

  /** @internal */
  private async _syncFrameTree(): Promise<{ mainFrameId: string | null; ordered: Frame[] }> {
    const { value: tree } = await this.port.requestJson<{
      frameTree?: CdpFrameTreeNode;
    }>({
      opcode: Opcode.OpCdpPassthrough,
      slotId: this.slotId,
      slotGen: this.slotGen,
      timeoutMs: this.defaultActionTimeoutMs,
      body: {
        method: "Page.getFrameTree",
        params: {},
      },
    });
    const root = tree.frameTree;
    const mainFid = root?.frame?.id ?? null;
    const ordered: Frame[] = [this.mainFrameObj];
    const seenIds = new Set<string>();

    const walkChildren = (parentFrame: Frame, nodes: CdpFrameTreeNode[] | undefined): Frame[] => {
      const direct: Frame[] = [];
      for (const node of nodes ?? []) {
        const fid = node.frame?.id;
        if (!fid) continue;
        seenIds.add(fid);
        let frameObj = this.childFramesById.get(fid);
        if (!frameObj) {
          frameObj = new Frame(this, fid);
          this.childFramesById.set(fid, frameObj);
        }
        ordered.push(frameObj);
        const kids = walkChildren(frameObj, node.childFrames);
        frameObj._setHierarchy(parentFrame, kids, node.frame?.url);
        direct.push(frameObj);
      }
      return direct;
    };

    const rootKids = walkChildren(this.mainFrameObj, root?.childFrames);
    this.mainFrameObj._setHierarchy(null, rootKids);
    for (const staleId of [...this.childFramesById.keys()]) {
      if (!seenIds.has(staleId)) {
        this.childFramesById.delete(staleId);
      }
    }
    return { mainFrameId: mainFid, ordered };
  }

  /** @internal */
  _takeUnhandledRouteError(): Error | undefined {
    const first = this.unhandledRouteErrors[0];
    this.unhandledRouteErrors.length = 0;
    return first;
  }

  /** @internal */
  async _drainActiveRoutes(timeoutMs = 2_000): Promise<Error | undefined> {
    // Close route handler admission immediately and drain until empty under a single absolute deadline (`R4-P2-02`).
    this.drainingRoutes = true;
    const deadlineAt = performance.now() + Math.max(10, timeoutMs);
    while (this.activeRouteTasks.size > 0) {
      const remaining = deadlineAt - performance.now();
      if (remaining <= 0) {
        return (
          this._takeUnhandledRouteError() ??
          new Error(
            `RouteDrainTimeoutError: ${this.activeRouteTasks.size} route handler(s) did not settle within ${timeoutMs}ms`,
          )
        );
      }
      let timer: ReturnType<typeof setTimeout> | null = null;
      const settled = await Promise.race([
        Promise.allSettled([...this.activeRouteTasks]).then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), Math.max(1, Math.ceil(remaining)));
        }),
      ]).finally(() => {
        if (timer !== null) clearTimeout(timer);
      });
      if (!settled && this.activeRouteTasks.size > 0) {
        return (
          this._takeUnhandledRouteError() ??
          new Error(
            `RouteDrainTimeoutError: ${this.activeRouteTasks.size} route handler(s) did not settle within ${timeoutMs}ms`,
          )
        );
      }
    }
    return this._takeUnhandledRouteError();
  }

  private notifyUrlWaiters(): void {
    for (const fn of [...this.urlWaiters]) {
      this.urlWaiters.delete(fn);
      fn();
    }
  }

  /** @internal */
  _isEventSubscribed(): boolean {
    return this.subscriptionReady && !this.closed;
  }

  /** @internal */
  _waitForUrlChange(maxWaitMs: number): Promise<void> {
    if (this.closed || maxWaitMs <= 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const wake = () => {
        this.urlWaiters.delete(wake);
        if (timer !== null) clearTimeout(timer);
        resolve();
      };
      this.urlWaiters.add(wake);
      timer = setTimeout(wake, Math.min(Math.max(1, Math.ceil(maxWaitMs)), 40));
    });
  }

  private rejectAllWaiters(err: Error): void {
    this.notifyUrlWaiters();
    for (const w of [...this.activeWaiters]) {
      this.activeWaiters.delete(w);
      w.reject(err);
    }
  }

  private recordCompletedNetId(netId: string): void {
    if (!netId) return;
    this.completedNetIds.push(netId);
    while (this.completedNetIds.length > MAX_CACHED_NETWORK_ENTRIES) {
      const evicted = this.completedNetIds.shift();
      if (evicted) {
        this.requestsByNetId.delete(evicted);
        this.responsesByNetId.delete(evicted);
      }
    }
  }

  /** @internal */
  _startEventSubscription(): Promise<void> {
    if (this.closed) {
      return Promise.reject(new Error("TargetClosedError: Page is closed"));
    }
    if (this.subscriptionPromise) {
      return this.subscriptionPromise;
    }
    const subId = nextGlobalSubId++;
    this.subId = subId;
    this.port.registerSubscription(subId, (seq, rawEv) => {
      if (seq > this.lastDrainedSeq) {
        this.lastDrainedSeq = seq;
      }
      this.handleBackendEvent(rawEv as { seq: number; kind: string; data: Record<string, any> });
    });

    const p = this.port
      .requestJson({
        opcode: Opcode.OpSubscribe,
        slotId: this.slotId,
        slotGen: this.slotGen,
        body: { subId, sinceSeq: this.lastDrainedSeq },
      })
      .then(() => {
        this.subscriptionReady = true;
        this.port.drainOnce();
      })
      .catch((err) => {
        this.port.unregisterSubscription(subId);
        if (this.subscriptionPromise === p) {
          this.subscriptionPromise = null;
        }
        const wrapped = err instanceof Error ? err : new Error(String(err));
        this.rejectAllWaiters(wrapped);
        throw wrapped;
      });
    this.subscriptionPromise = p;
    return p;
  }

  private handleBackendEvent(ev: { seq: number; kind: string; data: Record<string, any> }): void {
    if (!ev || typeof ev !== "object") return;
    if (ev.seq > this.lastDrainedSeq) {
      this.lastDrainedSeq = ev.seq;
    }
    const d = ev.data ?? {};
    switch (ev.kind) {
      case "event_overrun": {
        const err = new Error(
          `EventRingOverrunError: page event ring dropped sequence ${d.droppedFromSeq}..${d.droppedToSeq}`,
        );
        this.unhandledRouteErrors.push(err);
        this.rejectAllWaiters(err);
        break;
      }
      case "framenavigated": {
        if (d.isMainFrame && typeof d.url === "string") {
          this.currentUrlValue = d.url;
          this.notifyUrlWaiters();
        }
        this.emit("framenavigated", d);
        break;
      }
      case "request": {
        const reqUrl = String(d.url ?? "");
        if (reqUrl.startsWith("data:")) {
          break;
        }
        const netId = String(d.networkId ?? "");
        const prevNetId = typeof d.redirectedFrom === "string" ? d.redirectedFrom : "";
        const prevReq = prevNetId ? (this.requestsByNetId.get(prevNetId) ?? null) : null;
        let req = netId ? this.requestsByNetId.get(netId) : undefined;
        if (!req) {
          req = new Request({
            networkId: netId,
            url: reqUrl,
            method: String(d.method ?? "GET"),
            headers: d.headers ?? {},
            postData: d.postData ?? null,
            resourceType: d.resourceType ?? "other",
            isNavigationRequest:
              typeof d.isNavigationRequest === "boolean"
                ? d.isNavigationRequest
                : String(d.resourceType ?? "").toLowerCase() === "document",
            frame: this.mainFrameObj,
            redirectedFrom: prevReq,
          });
          if (netId) {
            this.requestsByNetId.set(netId, req);
          }
        } else if (prevReq && !req.redirectedFrom()) {
          req._linkRedirectFrom(prevReq);
        }
        this.emit("request", req);
        break;
      }
      case "response": {
        const respUrl = String(d.url ?? "");
        if (respUrl.startsWith("data:")) {
          break;
        }
        const netId = d.networkId ? String(d.networkId) : "";
        let req = netId ? this.requestsByNetId.get(netId) : undefined;
        if (!req) {
          req = new Request({
            networkId: netId,
            url: respUrl,
            method: "GET",
            frame: this.mainFrameObj,
          });
          if (netId) {
            this.requestsByNetId.set(netId, req);
          }
        }
        const resp = new Response({
          networkId: netId || null,
          url: String(d.url ?? req.url()),
          status: Number(d.status ?? 200),
          headers: d.headers ?? {},
          request: req,
          bodyFetcher: netId ? () => this.fetchNetworkBody(netId) : undefined,
        });
        if (resp.status() >= 400) {
          let shortUrl = resp.url();
          try {
            const parsed = new URL(shortUrl);
            shortUrl = `${parsed.pathname}${parsed.search}`;
          } catch {
            // keep raw URL
          }
          this.pushCausalEvent({
            kind: "http_response",
            status: resp.status(),
            url: resp.url(),
            summary: `${resp.status()} ${req.method()} ${shortUrl}`.slice(0, 180),
          });
        }
        if (netId) {
          this.responsesByNetId.set(netId, resp);
        }
        this.emit("response", resp);
        break;
      }
      case "requestfinished": {
        const netId = String(d.networkId ?? "");
        const req = this.requestsByNetId.get(netId);
        if (req) {
          this.emit("requestfinished", req);
        }
        this.recordCompletedNetId(netId);
        break;
      }
      case "requestfailed": {
        const netId = String(d.networkId ?? "");
        let req = this.requestsByNetId.get(netId);
        if (!req) {
          req = new Request({ networkId: netId, url: "", method: "GET" });
        }
        const errText = String(d.errorText ?? "net::ERR_FAILED");
        req._setFailure(errText);
        if (errText !== "net::ERR_ABORTED") {
          this.pushCausalEvent({
            kind: "http_failed",
            url: req.url(),
            message: errText,
            summary: `${errText} ${req.method()} ${req.url()}`.slice(0, 180),
          });
        }
        this.emit("requestfailed", req);
        this.recordCompletedNetId(netId);
        break;
      }
      case "route_paused": {
        const netId = d.networkId ? String(d.networkId) : "";
        const prevNetId = typeof d.redirectedFrom === "string" ? d.redirectedFrom : "";
        const prevReq = prevNetId ? (this.requestsByNetId.get(prevNetId) ?? null) : null;
        let req = netId ? this.requestsByNetId.get(netId) : undefined;
        if (!req) {
          req = new Request({
            networkId: netId,
            url: String(d.url ?? ""),
            method: String(d.method ?? "GET"),
            headers: d.headers ?? {},
            postData: d.postData ?? null,
            resourceType: d.resourceType ?? "other",
            isNavigationRequest:
              typeof d.isNavigationRequest === "boolean"
                ? d.isNavigationRequest
                : String(d.resourceType ?? "").toLowerCase() === "document",
            frame: this.mainFrameObj,
            redirectedFrom: prevReq,
          });
          if (netId) {
            this.requestsByNetId.set(netId, req);
          }
        }
        const route = new Route(this.port, this.slotId, this.slotGen, Number(d.pauseId), req);
        if (this.drainingRoutes || this.closed) {
          // Closing gate (`R4-P2-02`): never admit new user handlers during route drain; abort cleanly.
          const settleTask = route
            .abort("aborted")
            .catch(() => {})
            .finally(() => {
              this.activeRouteTasks.delete(settleTask);
            });
          this.activeRouteTasks.add(settleTask);
          break;
        }
        const combined = [...this.ctx._contextRoutes(), ...this.pageRoutes];
        const task = executeRouteChain(combined, route, this.baseURL, (err) => {
          if (!this.closed) {
            this.unhandledRouteErrors.push(err);
          }
        }).finally(() => {
          this.activeRouteTasks.delete(task);
        });
        this.activeRouteTasks.add(task);
        break;
      }
      case "pageerror": {
        const err = new Error(String(d.message ?? "Page error"));
        this.pageErrorsBuffer.push(err);
        this.pushCausalEvent({
          kind: "pageerror",
          message: err.message,
          summary: err.message.slice(0, 180),
        });
        this.emit("pageerror", err);
        break;
      }
      case "console": {
        const msgType = String(d.type ?? "log");
        const msgText = String(d.text ?? "");
        const msg = {
          type: () => msgType,
          text: () => msgText,
        };
        this.consoleBuffer.push(msg);
        if (msgType === "error") {
          this.pushCausalEvent({
            kind: "console_error",
            message: msgText,
            summary: msgText.slice(0, 180),
          });
        }
        this.emit("console", msg);
        break;
      }
      case "dialog": {
        const dialog = new Dialog(
          this,
          String(d.type ?? "alert"),
          String(d.message ?? ""),
          String(d.defaultPrompt ?? ""),
        );
        const dialogListeners = this.listeners.get("dialog");
        if (!dialogListeners || dialogListeners.size === 0) {
          void dialog.dismiss().catch(() => {});
        } else {
          this.emit("dialog", dialog);
        }
        break;
      }
      case "filechooser": {
        const chooser = new FileChooser(
          this,
          String(d.mode ?? "selectSingle") === "selectMultiple",
          typeof d.backendNodeId === "number" ? d.backendNodeId : null,
        );
        this.emit("filechooser", chooser);
        break;
      }
      case "download_begin": {
        const guid = String(d.guid ?? "");
        if (guid && this.downloadDir) {
          const dl = new Download(
            this,
            guid,
            String(d.url ?? ""),
            String(d.suggestedFilename ?? ""),
            this.downloadDir,
          );
          this.downloadsByGuid.set(guid, dl);
          this.emit("download", dl);
        }
        break;
      }
      case "download_progress": {
        const guid = String(d.guid ?? "");
        const state = String(d.state ?? "inProgress");
        const dl = this.downloadsByGuid.get(guid);
        if (dl) {
          dl._onProgress(state);
          if (state === "completed" || state === "canceled") {
            this.downloadsByGuid.delete(guid);
          }
        }
        break;
      }
      case "cdp_event": {
        const method = String(d.method ?? "");
        if (method) {
          for (const sess of [...this.cdpSessions]) {
            sess._dispatchEvent(method, d.params ?? {});
          }
        }
        break;
      }
      case "popup": {
        const popupPageId = Number(d.pageId ?? 0);
        if (popupPageId > 0 && !this.closed) {
          const initUrl = typeof d.url === "string" ? d.url : "about:blank";
          void this._attachPopupPage(popupPageId, initUrl).catch(() => {});
        }
        break;
      }
      case "close":
      case "crash": {
        this.closed = true;
        if (this.subId) {
          this.port.unregisterSubscription(this.subId);
        }
        for (const dl of this.downloadsByGuid.values()) {
          dl._onAbort("page closed");
        }
        this.downloadsByGuid.clear();
        const termErr =
          ev.kind === "crash"
            ? new Error("TargetCrashedError: Page crashed")
            : new Error("TargetClosedError: Target page, context or browser has been closed");
        this.emit(ev.kind, ev.kind === "crash" ? termErr : undefined);
        this.rejectAllWaiters(termErr);
        break;
      }
    }
  }

  private async fetchNetworkBody(networkId: string): Promise<Uint8Array> {
    try {
      const { data } = await this.port.requestRaw({
        opcode: Opcode.OpWaitLoad,
        subcode: 2,
        slotId: this.slotId,
        slotGen: this.slotGen,
        timeoutMs: this.defaultActionTimeoutMs,
        payload: Buffer.from(JSON.stringify({ networkId }), "utf8"),
      });
      this.port.drainOnce();
      return data;
    } catch (err) {
      this.port.drainOnce();
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("net::ERR_ABORTED")) {
        this.requestsByNetId.get(networkId)?._setFailure("net::ERR_ABORTED");
      }
      throw err;
    }
  }

  private emit(event: string, ...args: any[]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(...args);
      } catch {
        // user listener exceptions do not crash event stream
      }
    }
  }

  context(): BrowserContext {
    return this.ctx;
  }

  url(): string {
    return this.currentUrlValue;
  }

  /** @internal */
  _syncMainFrameUrlFromEval(nextUrl: string): void {
    if (nextUrl && nextUrl !== this.currentUrlValue) {
      this.currentUrlValue = nextUrl;
      this.notifyUrlWaiters();
    }
  }

  viewportSize(): ViewportSize | null {
    return this.viewport ? { ...this.viewport } : null;
  }

  isClosed(): boolean {
    return this.closed;
  }

  hasConsoleOrErrorListeners(): boolean {
    return (
      (this.listeners.get("console")?.size ?? 0) > 0 ||
      (this.listeners.get("pageerror")?.size ?? 0) > 0
    );
  }

  async consoleMessages(): Promise<Array<{ type: () => string; text: () => string }>> {
    if (!this.closed) {
      await this.port
        .requestJson({
          opcode: Opcode.OpEval,
          subcode: 2,
          slotId: this.slotId,
          slotGen: this.slotGen,
          timeoutMs: 250,
          body: { expression: "true" },
        })
        .catch(() => {});
      this.port.drainOnce();
    }
    return [...this.consoleBuffer];
  }

  async pageErrors(): Promise<Error[]> {
    if (!this.closed) {
      await this.port
        .requestJson({
          opcode: Opcode.OpEval,
          subcode: 2,
          slotId: this.slotId,
          slotGen: this.slotGen,
          timeoutMs: 250,
          body: { expression: "true" },
        })
        .catch(() => {});
      this.port.drainOnce();
    }
    return [...this.pageErrorsBuffer];
  }

  on(
    event: "request" | "requestfinished" | "requestfailed",
    listener: (request: Request) => void,
  ): this;
  on(event: "response", listener: (response: Response) => void): this;
  on(event: "pageerror", listener: (error: Error) => void): this;
  on(event: "dialog", listener: (dialog: Dialog) => void): this;
  on(event: "download", listener: (download: Download) => void): this;
  on(event: "filechooser", listener: (chooser: FileChooser) => void): this;
  on(event: "popup", listener: (popup: Page) => void): this;
  on(
    event: "console",
    listener: (message: { type: () => string; text: () => string }) => void,
  ): this;
  on(event: string, listener: EventHandler): this;
  on(event: string, listener: EventHandler): this {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    if (!this.closed) {
      void this._startEventSubscription().catch(() => {});
      if (event === "download") {
        void this._ensureDownloadsEnabled().catch(() => {});
      } else if (event === "filechooser") {
        void this._ensureFileChooserEnabled().catch(() => {});
      }
    }
    return this;
  }

  /** @internal */
  async _attachPopupPage(popupPageId: number, initialUrl: string): Promise<Page | null> {
    if (this.closed) return null;
    const preSubId = allocatePageSubId();
    const earlyEvents: Array<{ seq: number; rawEv: unknown }> = [];
    this.port.registerSubscription(preSubId, (seq, rawEv) => {
      earlyEvents.push({ seq, rawEv });
    });
    let lease: {
      slotId: number;
      slotGen: number;
      pageId: number;
      eventSeq: number;
      url?: string;
      subscribed?: boolean;
    };
    try {
      ({ value: lease } = await this.port.requestJson<typeof lease>({
        opcode: Opcode.OpCtxLease,
        subcode: 1,
        slotId: this.slotId,
        slotGen: this.slotGen,
        timeoutMs: this.defaultActionTimeoutMs,
        body: { page_id: popupPageId, auto_subscribe_sub_id: preSubId },
      }));
    } catch {
      this.port.unregisterSubscription(preSubId);
      return null;
    }
    if (!lease.subscribed) {
      this.port.unregisterSubscription(preSubId);
    }
    const popupPage = new Page({
      port: this.port,
      context: this.ctx,
      slotId: lease.slotId,
      slotGen: lease.slotGen,
      initialEventSeq: lease.eventSeq,
      initialUrl: lease.url && lease.url !== "about:blank" ? lease.url : initialUrl,
      opener: this,
      useOptions: this.readinessUseOptions,
      defaultTimeoutMs: this.defaultActionTimeoutMs,
      expectTimeoutMs: this.defaultExpectTimeoutMs,
      ...(lease.subscribed ? { preSubscribedSubId: preSubId, earlyEvents } : {}),
    });
    this.ctx._attachSecondaryPage(popupPage);
    this.emit("popup", popupPage);
    this.ctx._emitPage(popupPage);
    return popupPage;
  }

  /** @internal */
  async _createCdpSession(): Promise<CDPSession> {
    await this._startEventSubscription();
    const first = this.cdpSessions.size === 0;
    const sess = new CDPSession(this);
    this.cdpSessions.add(sess);
    if (first) {
      await this.port.requestJson({
        opcode: Opcode.OpCdpPassthrough,
        subcode: 1,
        slotId: this.slotId,
        slotGen: this.slotGen,
        timeoutMs: this.defaultActionTimeoutMs,
        body: { enabled: true },
      });
    }
    return sess;
  }

  /** @internal */
  async _detachCdpSession(sess: CDPSession): Promise<void> {
    this.cdpSessions.delete(sess);
    if (this.cdpSessions.size === 0 && !this.closed) {
      await this.port
        .requestJson({
          opcode: Opcode.OpCdpPassthrough,
          subcode: 1,
          slotId: this.slotId,
          slotGen: this.slotGen,
          timeoutMs: 2_000,
          body: { enabled: false },
        })
        .catch(() => {});
    }
  }

  /** @internal */
  _ensureDownloadsEnabled(): Promise<void> {
    if (this.downloadsEnablePromise) {
      return this.downloadsEnablePromise;
    }
    if (!this.downloadDir) {
      this.downloadDir = mkdtempSync(join(tmpdir(), "playweft-dl-"));
    }
    const dir = this.downloadDir;
    this.downloadsEnablePromise = this.port
      .requestJson({
        opcode: Opcode.OpCdpPassthrough,
        slotId: this.slotId,
        slotGen: this.slotGen,
        timeoutMs: this.defaultActionTimeoutMs,
        body: {
          method: "Browser.setDownloadBehavior",
          root: true,
          params: {
            behavior: "allowAndName",
            browserContextId: this.ctx.browserContextId,
            downloadPath: dir,
            eventsEnabled: true,
          },
        },
      })
      .then(() => undefined);
    return this.downloadsEnablePromise;
  }

  /** @internal */
  _ensureFileChooserEnabled(): Promise<void> {
    if (this.fileChooserEnablePromise) {
      return this.fileChooserEnablePromise;
    }
    this.fileChooserEnablePromise = this.port
      .requestJson({
        opcode: Opcode.OpCdpPassthrough,
        slotId: this.slotId,
        slotGen: this.slotGen,
        timeoutMs: this.defaultActionTimeoutMs,
        body: {
          method: "Page.setInterceptFileChooserDialog",
          params: { enabled: true },
        },
      })
      .then(() => undefined);
    return this.fileChooserEnablePromise;
  }

  /** @internal */
  _materializeInputFiles(files: SetInputFilesInput): string[] {
    const items = Array.isArray(files) ? files : [files];
    const out: string[] = [];
    for (const item of items) {
      if (typeof item === "string") {
        out.push(resolve(item));
      } else if (item && typeof item === "object" && "buffer" in item) {
        const payload = item as FilePayload;
        if (!this.tempFilesDir) {
          this.tempFilesDir = mkdtempSync(join(tmpdir(), "playweft-files-"));
        }
        const safeName = basename(payload.name || "upload.bin") || "upload.bin";
        const filePath = join(this.tempFilesDir, safeName);
        writeFileSync(filePath, payload.buffer);
        out.push(filePath);
      }
    }
    return out;
  }

  off(
    event: "request" | "requestfinished" | "requestfailed",
    listener: (request: Request) => void,
  ): this;
  off(event: "response", listener: (response: Response) => void): this;
  off(event: "pageerror", listener: (error: Error) => void): this;
  off(
    event: "console",
    listener: (message: { type: () => string; text: () => string }) => void,
  ): this;
  off(event: string, listener: EventHandler): this;
  off(event: string, listener: EventHandler): this {
    this.listeners.get(event)?.delete(listener);
    return this;
  }

  once(event: string, listener: EventHandler): this {
    const wrapper: EventHandler = (...args) => {
      this.off(event, wrapper);
      listener(...args);
    };
    return this.on(event, wrapper);
  }

  private materializeNavigationResponse(value: {
    url?: string;
    hasResponse?: boolean;
    status?: number;
    headers?: Record<string, string>;
    networkId?: string | null;
  }): Response | null {
    if (value.url) {
      this.currentUrlValue = value.url;
    }
    if (value.hasResponse === false) {
      return null;
    }
    const netId = value.networkId ?? null;
    if (netId && this.responsesByNetId.has(netId)) {
      return this.responsesByNetId.get(netId)!;
    }
    if (!netId && value.status === undefined) {
      return null;
    }
    const req =
      (netId ? this.requestsByNetId.get(netId) : undefined) ??
      new Request({
        networkId: netId ?? "",
        url: this.currentUrlValue,
        method: "GET",
        resourceType: "document",
      });
    return new Response({
      networkId: netId,
      url: this.currentUrlValue,
      status: value.status ?? 200,
      headers: value.headers ?? {},
      request: req,
      bodyFetcher: netId ? () => this.fetchNetworkBody(netId) : undefined,
    });
  }

  async goto(
    urlOrPath: string,
    options: {
      waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit";
      timeout?: number;
    } = {},
  ): Promise<Response | null> {
    const targetUrl = resolveWithBaseUrl(urlOrPath, this.baseURL);
    if (this.subscriptionReady && !this.closed) {
      const { value } = await this.port.requestJson<{
        url?: string;
        hasResponse?: boolean;
        status?: number;
        headers?: Record<string, string>;
        networkId?: string | null;
      }>({
        opcode: Opcode.OpNav,
        subcode: 1,
        slotId: this.slotId,
        slotGen: this.slotGen,
        timeoutMs: options.timeout ?? this.defaultNavigationTimeoutMs,
        body: {
          url: targetUrl,
          waitUntil: options.waitUntil ?? "load",
        },
      });
      this.port.drainOnce();
      return this.materializeNavigationResponse(value);
    }
    const subPromise = this._startEventSubscription();
    const navPromise = this.port.requestJson<{
      url?: string;
      hasResponse?: boolean;
      status?: number;
      headers?: Record<string, string>;
      networkId?: string | null;
    }>({
      opcode: Opcode.OpNav,
      subcode: 1,
      slotId: this.slotId,
      slotGen: this.slotGen,
      timeoutMs: options.timeout ?? this.defaultNavigationTimeoutMs,
      body: {
        url: targetUrl,
        waitUntil: options.waitUntil ?? "load",
      },
    });
    const [, { value }] = await Promise.all([subPromise, navPromise]);
    this.port.drainOnce();
    return this.materializeNavigationResponse(value);
  }

  async reload(
    options: {
      waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit";
      timeout?: number;
    } = {},
  ): Promise<Response | null> {
    await this._startEventSubscription();
    const { value } = await this.port.requestJson<{
      url?: string;
      hasResponse?: boolean;
      status?: number;
      headers?: Record<string, string>;
      networkId?: string | null;
    }>({
      opcode: Opcode.OpNav,
      subcode: 2,
      slotId: this.slotId,
      slotGen: this.slotGen,
      timeoutMs: options.timeout ?? this.defaultNavigationTimeoutMs,
      body: {
        waitUntil: options.waitUntil ?? "load",
      },
    });
    this.port.drainOnce();
    return this.materializeNavigationResponse(value);
  }

  async goBack(options: { timeout?: number } = {}): Promise<Response | null> {
    await this._startEventSubscription();
    const { value } = await this.port.requestJson<{
      url?: string;
      hasResponse?: boolean;
      status?: number;
      headers?: Record<string, string>;
      networkId?: string | null;
    } | null>({
      opcode: Opcode.OpNav,
      subcode: 3,
      slotId: this.slotId,
      slotGen: this.slotGen,
      timeoutMs: options.timeout ?? this.defaultNavigationTimeoutMs,
    });
    this.port.drainOnce();
    if (!value || typeof value !== "object") {
      return null;
    }
    if (value.url) {
      this.currentUrlValue = value.url;
      this.notifyUrlWaiters();
    }
    return this.materializeNavigationResponse(value);
  }

  async goForward(options: { timeout?: number } = {}): Promise<Response | null> {
    await this._startEventSubscription();
    const { value } = await this.port.requestJson<{
      url?: string;
      hasResponse?: boolean;
      status?: number;
      headers?: Record<string, string>;
      networkId?: string | null;
    } | null>({
      opcode: Opcode.OpNav,
      subcode: 4,
      slotId: this.slotId,
      slotGen: this.slotGen,
      timeoutMs: options.timeout ?? this.defaultNavigationTimeoutMs,
    });
    this.port.drainOnce();
    if (!value || typeof value !== "object") {
      return null;
    }
    if (value.url) {
      this.currentUrlValue = value.url;
      this.notifyUrlWaiters();
    }
    return this.materializeNavigationResponse(value);
  }

  async setContent(html: string, options: { timeout?: number } = {}): Promise<void> {
    await this.port.requestJson({
      opcode: Opcode.OpNav,
      subcode: 5,
      slotId: this.slotId,
      slotGen: this.slotGen,
      timeoutMs: options.timeout ?? this.defaultNavigationTimeoutMs,
      body: { html },
    });
  }

  async title(): Promise<string> {
    return this.evaluate(() => document.title);
  }

  async content(): Promise<string> {
    return this.evaluate(() => document.documentElement.outerHTML);
  }

  async setViewportSize(size: ViewportSize): Promise<void> {
    this.viewport = { ...size };
    await this.port.requestJson({
      opcode: Opcode.OpEmulate,
      subcode: 1,
      slotId: this.slotId,
      slotGen: this.slotGen,
      body: { width: size.width, height: size.height },
    });
  }

  async emulateMedia(
    options: { colorScheme?: "light" | "dark" | "no-preference" | null } = {},
  ): Promise<void> {
    await this.port.requestJson({
      opcode: Opcode.OpEmulate,
      subcode: 2,
      slotId: this.slotId,
      slotGen: this.slotGen,
      body: { colorScheme: options.colorScheme ?? "" },
    });
  }

  async setExtraHTTPHeaders(headers: Record<string, string>): Promise<void> {
    await this.port.requestJson({
      opcode: Opcode.OpEmulate,
      subcode: 3,
      slotId: this.slotId,
      slotGen: this.slotGen,
      body: { headers },
    });
  }

  async addInitScript(
    script: string | ((...args: any[]) => unknown),
    arg?: unknown,
  ): Promise<void> {
    const source =
      typeof script === "string"
        ? script
        : `(${script.toString()})(${arg === undefined ? "" : JSON.stringify(arg)})`;
    await this.port.requestJson({
      opcode: Opcode.OpCtxInitScript,
      slotId: this.slotId,
      slotGen: this.slotGen,
      body: { source },
    });
  }

  async evaluate<R, Arg = undefined>(
    pageFunction: ((arg: Arg) => R | Promise<R>) | string,
    arg?: Arg,
  ): Promise<R> {
    return this.mainFrameObj.evaluate(pageFunction, arg);
  }

  async evaluateHandle<T = any, Arg = undefined>(
    pageFunction: ((arg: Arg) => T | Promise<T>) | string,
    arg?: Arg,
  ): Promise<JSHandle<T>> {
    return this.mainFrameObj.evaluateHandle(pageFunction, arg);
  }

  async resolveElementFrames(objectId: string): Promise<ResolvedElementFrames<Frame>> {
    const [{ value: desc }, { mainFrameId }] = await Promise.all([
      this.port.requestJson<{
        ownerFrameId?: string | null;
        contentFrameId?: string | null;
      }>({
        opcode: Opcode.OpEval,
        subcode: 5,
        slotId: this.slotId,
        slotGen: this.slotGen,
        timeoutMs: this.defaultActionTimeoutMs,
        body: { objectId },
      }),
      this._syncFrameTree(),
    ]);

    const ownerFid =
      desc.ownerFrameId && desc.ownerFrameId !== mainFrameId ? desc.ownerFrameId : null;
    let ownerFrame: Frame = this.mainFrameObj;
    if (ownerFid) {
      let cached = this.childFramesById.get(ownerFid);
      if (!cached) {
        cached = new Frame(this, ownerFid);
        this.childFramesById.set(ownerFid, cached);
      }
      ownerFrame = cached;
    }

    const childFid = desc.contentFrameId ?? null;
    let contentFrame: Frame | null = null;
    if (childFid) {
      let cached = this.childFramesById.get(childFid);
      if (!cached) {
        cached = new Frame(this, childFid);
        this.childFramesById.set(childFid, cached);
      }
      contentFrame = cached;
    }
    return {
      ownerFrame,
      contentFrame,
    };
  }

  /** @internal */
  async _syncRouteEnablement(): Promise<void> {
    const shouldEnable = this.pageRoutes.length > 0 || this.ctx._contextRoutes().length > 0;
    if (shouldEnable === this.routeEnabledOnBackend) {
      return;
    }
    await this._startEventSubscription();
    await this.port.requestJson({
      opcode: shouldEnable ? Opcode.OpRouteRegister : Opcode.OpRouteUnregister,
      slotId: this.slotId,
      slotGen: this.slotGen,
    });
    // Commit JS route state ONLY AFTER backend CDP registration succeeds (`R3-P1-09`)!
    this.routeEnabledOnBackend = shouldEnable;
  }

  async route(
    matcher: UrlMatcher,
    handler: RouteHandler,
    options: { times?: number } = {},
  ): Promise<void> {
    this.pageRoutes.push({
      matcher,
      handler,
      remainingTimes: options.times ?? null,
    });
    await this._syncRouteEnablement();
  }

  async unroute(matcher: UrlMatcher, handler?: RouteHandler): Promise<void> {
    for (let i = this.pageRoutes.length - 1; i >= 0; i--) {
      const r = this.pageRoutes[i]!;
      if (routeMatchersEqual(r.matcher, matcher) && (!handler || r.handler === handler)) {
        this.pageRoutes.splice(i, 1);
      }
    }
    await this._syncRouteEnablement();
  }

  async unrouteAll(
    options: { behavior?: "wait" | "default" | "ignoreErrors" } = {},
  ): Promise<void> {
    this.pageRoutes.length = 0;
    if (options.behavior === "wait" && this.activeRouteTasks.size > 0) {
      await Promise.allSettled([...this.activeRouteTasks]);
    }
    await this._syncRouteEnablement();
  }

  waitForRequest(
    urlOrPredicate: string | RegExp | ((request: Request) => boolean | Promise<boolean>),
    options: { timeout?: number } = {},
  ): Promise<Request> {
    this.port.drainOnce();
    const timeoutMs = options.timeout ?? this.defaultActionTimeoutMs;
    return this.waitForEventInternal<Request>("request", urlOrPredicate, timeoutMs);
  }

  waitForResponse(
    urlOrPredicate: string | RegExp | ((response: Response) => boolean | Promise<boolean>),
    options: { timeout?: number } = {},
  ): Promise<Response> {
    this.port.drainOnce();
    const timeoutMs = options.timeout ?? this.defaultActionTimeoutMs;
    return this.waitForEventInternal<Response>("response", urlOrPredicate, timeoutMs);
  }

  waitForEvent(
    event: "dialog",
    optionsOrPredicate?:
      | ((item: Dialog) => boolean | Promise<boolean>)
      | { predicate?: (item: Dialog) => boolean | Promise<boolean>; timeout?: number },
  ): Promise<Dialog>;
  waitForEvent(
    event: "download",
    optionsOrPredicate?:
      | ((item: Download) => boolean | Promise<boolean>)
      | { predicate?: (item: Download) => boolean | Promise<boolean>; timeout?: number },
  ): Promise<Download>;
  waitForEvent(
    event: "filechooser",
    optionsOrPredicate?:
      | ((item: FileChooser) => boolean | Promise<boolean>)
      | { predicate?: (item: FileChooser) => boolean | Promise<boolean>; timeout?: number },
  ): Promise<FileChooser>;
  waitForEvent(
    event: "popup",
    optionsOrPredicate?:
      | ((item: Page) => boolean | Promise<boolean>)
      | { predicate?: (item: Page) => boolean | Promise<boolean>; timeout?: number },
  ): Promise<Page>;
  waitForEvent(
    event: "request" | "requestfinished" | "requestfailed",
    optionsOrPredicate?:
      | ((item: Request) => boolean | Promise<boolean>)
      | { predicate?: (item: Request) => boolean | Promise<boolean>; timeout?: number },
  ): Promise<Request>;
  waitForEvent(
    event: "response",
    optionsOrPredicate?:
      | ((item: Response) => boolean | Promise<boolean>)
      | { predicate?: (item: Response) => boolean | Promise<boolean>; timeout?: number },
  ): Promise<Response>;
  waitForEvent<T = any>(
    event: string,
    optionsOrPredicate?:
      | ((item: T) => boolean | Promise<boolean>)
      | { predicate?: (item: T) => boolean | Promise<boolean>; timeout?: number },
  ): Promise<T>;
  waitForEvent<T = any>(
    event: string,
    optionsOrPredicate?:
      | ((item: T) => boolean | Promise<boolean>)
      | { predicate?: (item: T) => boolean | Promise<boolean>; timeout?: number },
  ): Promise<T> {
    this.port.drainOnce();
    const pred =
      typeof optionsOrPredicate === "function" ? optionsOrPredicate : optionsOrPredicate?.predicate;
    const timeoutMs =
      typeof optionsOrPredicate === "object" && optionsOrPredicate?.timeout !== undefined
        ? optionsOrPredicate.timeout
        : this.defaultActionTimeoutMs;
    return this.waitForEventInternal<T>(event, pred, timeoutMs);
  }

  private waitForEventInternal<T>(
    event: string,
    matcher?: string | RegExp | ((item: T) => boolean | Promise<boolean>),
    timeoutMs = 30_000,
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(
        new Error("TargetClosedError: Target page, context or browser has been closed"),
      );
    }

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const finish = (err: Error | null, value?: T) => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        this.activeWaiters.delete(waiterEntry);
        this.off(event, onItem);
        if (err) {
          reject(err);
        } else {
          resolve(value as T);
        }
      };

      const waiterEntry: ActiveWaiter = {
        reject: (err) => finish(err),
      };
      this.activeWaiters.add(waiterEntry);

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          finish(new Error(`page.waitForEvent('${event}') timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }

      const onItem = async (item: T) => {
        if (settled) return;
        try {
          let ok = true;
          if (typeof matcher === "string" || matcher instanceof RegExp) {
            const urlObj = item as { url?: () => string } | null | undefined;
            const u = typeof urlObj?.url === "function" ? urlObj.url() : "";
            ok = matchesUrl(u, matcher, this.baseURL);
          } else if (typeof matcher === "function") {
            ok = Boolean(await matcher(item));
          }
          if (ok) {
            finish(null, item);
          }
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      };

      // Attach listener synchronously BEFORE awaiting subscription replay (`P2-05`)!
      let set = this.listeners.get(event);
      if (!set) {
        set = new Set();
        this.listeners.set(event, set);
      }
      set.add(onItem);

      const setupTasks: Array<Promise<unknown>> = [this._startEventSubscription()];
      if (event === "download") {
        setupTasks.push(this._ensureDownloadsEnabled());
      } else if (event === "filechooser") {
        setupTasks.push(this._ensureFileChooserEnabled());
      }
      Promise.all(setupTasks).catch((err) => {
        finish(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  async waitForLoadState(
    state: "load" | "domcontentloaded" | "networkidle" = "load",
    options: { timeout?: number } = {},
  ): Promise<void> {
    await this.port.requestJson({
      opcode: Opcode.OpWaitLoad,
      slotId: this.slotId,
      slotGen: this.slotGen,
      timeoutMs: options.timeout ?? this.defaultNavigationTimeoutMs,
      body: { state },
    });
  }

  async waitForURL(url: UrlMatcher, options: { timeout?: number } = {}): Promise<void> {
    await this._startEventSubscription();
    const timeoutMs = options.timeout ?? this.defaultNavigationTimeoutMs;
    const deadline = timeoutMs > 0 ? performance.now() + timeoutMs : null;
    while (true) {
      if (this.closed) {
        throw new Error("TargetClosedError: Page closed while waiting for URL");
      }
      this.port.drainOnce();
      if (matchesUrl(this.currentUrlValue, url, this.baseURL)) {
        return;
      }
      const rem = deadline !== null ? deadline - performance.now() : 40;
      if (deadline !== null && rem <= 0) {
        throw new Error(`page.waitForURL timed out: current URL is '${this.currentUrlValue}'`);
      }
      await this._waitForUrlChange(rem);
    }
  }

  async waitForFunction<R, Arg = undefined>(
    pageFunction: ((arg: Arg) => R) | string,
    arg?: Arg,
    options: { timeout?: number } = {},
  ): Promise<void> {
    const timeoutMs = options.timeout ?? this.defaultActionTimeoutMs;
    const deadline = timeoutMs > 0 ? performance.now() + timeoutMs : null;
    let pollStep = 0;
    while (true) {
      if (this.closed) {
        throw new Error("TargetClosedError: Page closed while waiting for function");
      }
      this.port.drainOnce();
      const val = await this.evaluate(pageFunction as any, arg);
      if (val) return;
      if (deadline !== null && performance.now() >= deadline) {
        throw new Error("page.waitForFunction timed out");
      }
      const delayMs = pollStep === 0 ? 2 : pollStep === 1 ? 5 : pollStep === 2 ? 10 : 20;
      pollStep += 1;
      const waitMs =
        deadline !== null ? Math.max(1, Math.min(delayMs, deadline - performance.now())) : delayMs;
      await Bun.sleep(waitMs);
    }
  }

  async waitForTimeout(timeout: number): Promise<void> {
    await Bun.sleep(Math.max(0, timeout));
  }

  async screenshot(options: ScreenshotOptions = {}): Promise<Buffer> {
    const body: Record<string, unknown> = {};
    if (options.type) body.type = options.type;
    if (options.quality !== undefined) body.quality = options.quality;
    if (options.fullPage) body.fullPage = true;
    if (options.clip) body.clip = options.clip;
    if (options.omitBackground) body.omitBackground = true;
    const { value } = await this.port.requestJson<{ data?: string }>({
      opcode: Opcode.OpScreenshot,
      slotId: this.slotId,
      slotGen: this.slotGen,
      timeoutMs: options.timeout ?? this.defaultActionTimeoutMs,
      body,
    });
    const buf = Buffer.from(value.data ?? "", "base64");
    if (options.path) {
      const absPath = resolve(options.path);
      mkdirSync(dirname(absPath), { recursive: true });
      writeFileSync(absPath, buf);
    }
    return buf;
  }

  async setInputFiles(
    selector: string,
    files: SetInputFilesInput,
    options: ActionOptions = {},
  ): Promise<void> {
    await this.locator(selector).setInputFiles(files, options);
  }

  locator(selector: string, options?: FilterOptions): Locator {
    return new Locator(this, []).locator(selector, options);
  }

  getByRole(role: string, options: RoleOptions = {}): Locator {
    return new Locator(this, []).getByRole(role, options);
  }

  getByText(text: string | RegExp, options: TextMatchOptions = {}): Locator {
    return new Locator(this, []).getByText(text, options);
  }

  getByLabel(text: string | RegExp, options: TextMatchOptions = {}): Locator {
    return new Locator(this, []).getByLabel(text, options);
  }

  getByPlaceholder(text: string | RegExp, options: TextMatchOptions = {}): Locator {
    return new Locator(this, []).getByPlaceholder(text, options);
  }

  getByTestId(testId: string | RegExp): Locator {
    return new Locator(this, []).getByTestId(testId);
  }

  getByAltText(text: string | RegExp, options: TextMatchOptions = {}): Locator {
    return new Locator(this, []).getByAltText(text, options);
  }

  getByTitle(text: string | RegExp, options: TextMatchOptions = {}): Locator {
    return new Locator(this, []).getByTitle(text, options);
  }

  async close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.ctx._detachSecondaryPage(this);
      this.rejectAllWaiters(
        new Error("TargetClosedError: Target page, context or browser has been closed"),
      );
      if (this.subId) {
        this.port.unregisterSubscription(this.subId);
      }
    }
    // Always release the native lease idempotently (`R3-P1-02`), propagating unexpected operational
    // failures while tolerating already-closed browser/port teardown (`P1-01`).
    if (!this.leaseReleasePromise) {
      this.leaseReleasePromise = this.port
        .requestJson({
          opcode: Opcode.OpCtxRelease,
          slotId: this.slotId,
          slotGen: this.slotGen,
        })
        .then(() => undefined)
        .catch((err) => {
          if (err instanceof PlayweftWireError && err.status === WireStatus.TargetClosed) {
            return undefined;
          }
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes("PlayweftPortClosedError") || msg.includes("TargetClosed")) {
            return undefined;
          }
          throw err;
        });
    }
    await this.leaseReleasePromise;
    if (this.tempFilesDir) {
      rmSync(this.tempFilesDir, { recursive: true, force: true });
      this.tempFilesDir = null;
    }
    if (this.downloadDir) {
      rmSync(this.downloadDir, { recursive: true, force: true });
      this.downloadDir = null;
    }
  }
}
