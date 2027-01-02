import { AsyncLocalStorage } from "node:async_hooks";
import type { APIRequestContext } from "./network";
import type { Browser, BrowserContext, Page } from "./page";
import type { DeviceDescriptor, PlaywrightTestConfig, UseOptions } from "./types";

export function defineConfig(config: PlaywrightTestConfig): PlaywrightTestConfig {
  return config;
}

export const devices: Record<string, DeviceDescriptor> = {
  "Desktop Chromium": {
    viewport: { width: 1280, height: 720 },
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
    defaultBrowserType: "chromium",
  },
  "Desktop Chrome": {
    viewport: { width: 1280, height: 720 },
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
    defaultBrowserType: "chromium",
  },
  "Desktop Edge": {
    viewport: { width: 1280, height: 720 },
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36 Edg/136.0.0.0",
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
    defaultBrowserType: "chromium",
  },
  "Desktop Safari": {
    viewport: { width: 1280, height: 720 },
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Safari/605.1.15",
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
    defaultBrowserType: "webkit",
  },
  "Pixel 5": {
    viewport: { width: 393, height: 851 },
    userAgent:
      "Mozilla/5.0 (Linux; Android 11; Pixel 5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Mobile Safari/537.36",
    deviceScaleFactor: 2.75,
    isMobile: true,
    hasTouch: true,
    defaultBrowserType: "chromium",
  },
  "Pixel 7": {
    viewport: { width: 412, height: 915 },
    userAgent:
      "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Mobile Safari/537.36",
    deviceScaleFactor: 2.625,
    isMobile: true,
    hasTouch: true,
    defaultBrowserType: "chromium",
  },
  "iPhone 12": {
    viewport: { width: 390, height: 844 },
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    defaultBrowserType: "webkit",
  },
  "iPhone 13": {
    viewport: { width: 390, height: 844 },
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    defaultBrowserType: "webkit",
  },
  "iPhone 14": {
    viewport: { width: 390, height: 844 },
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    defaultBrowserType: "webkit",
  },
  "iPhone 15": {
    viewport: { width: 393, height: 852 },
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    defaultBrowserType: "webkit",
  },
  "iPad (gen 7)": {
    viewport: { width: 810, height: 1080 },
    userAgent:
      "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    defaultBrowserType: "webkit",
  },
};

export type HookFn = (
  fixtures: Record<string, any>,
  testInfo: TestInfo,
) => unknown | Promise<unknown>;
export type TestBodyFn = (
  fixtures: Record<string, any>,
  testInfo: TestInfo,
) => unknown | Promise<unknown>;

export type FixtureDefFn = (
  fixtures: Record<string, any>,
  use: (value: any) => Promise<void>,
  testInfo: TestInfo,
) => Promise<void>;

export interface RegisteredFixtureDef {
  defId: number;
  fn: FixtureDefFn;
  scope: "test" | "worker";
}

export type FixtureInputMap = Record<
  string,
  FixtureDefFn | [FixtureDefFn, { scope?: "test" | "worker" }]
>;

export type FixtureMap = Record<string, RegisteredFixtureDef>;

export interface TestAnnotation {
  type: string;
  description?: string;
}

export interface TestDetails {
  tag?: string | string[];
  lock?: string;
  annotation?: TestAnnotation | TestAnnotation[];
}

export interface TestAttachment {
  name: string;
  contentType: string;
  path?: string;
  body?: Buffer;
}

export interface TestInfo {
  title: string;
  titlePath: string[];
  file: string;
  retry: number;
  project: { name: string };
  timeout: number;
  annotations: TestAnnotation[];
  attachments: TestAttachment[];
  outputDir: string;
  status?: "passed" | "failed" | "skipped" | "timedOut";
  setTimeout: (ms: number) => void;
  attach: (
    name: string,
    options?: { body?: string | Buffer; contentType?: string; path?: string },
  ) => Promise<void>;
  outputPath: (...pathSegments: string[]) => string;
  snapshotPath: (...pathSegments: string[]) => string;
}

export class TestSkippedSignal extends Error {
  constructor(reason = "Test skipped") {
    super(reason);
    this.name = "TestSkippedSignal";
  }
}

export interface CollectedTest {
  id: string;
  title: string;
  titlePath: string[];
  file: string;
  fn: TestBodyFn;
  skip: boolean;
  only: boolean;
  fixme: boolean;
  lock?: string;
  annotations?: TestAnnotation[];
  suiteChain: SuiteNode[];
  fixtures: FixtureMap;
  fixtureRegistryId: number;
}

export interface SuiteNode {
  suiteId: number;
  title: string;
  mode: "default" | "parallel" | "serial";
  retries?: number;
  timeout?: number;
  lock?: string;
  useOverrides: UseOptions[];
  beforeAll: HookFn[];
  afterAll: HookFn[];
  beforeEach: HookFn[];
  afterEach: HookFn[];
  children: Array<SuiteNode | CollectedTest>;
}

interface CollectorState {
  file: string;
  root: SuiteNode;
  stack: SuiteNode[];
  tests: CollectedTest[];
  seq: number;
  suiteSeq: number;
}

const GLOBAL_STATE_KEY = Symbol.for("playweft.runtime_state");
const runtimeInfoStorage = new AsyncLocalStorage<{
  info: TestInfo;
  active: boolean;
  lastPrimitiveError: { value: unknown; path: string } | null;
}>();
const stepPathStorage = new AsyncLocalStorage<readonly string[]>();
const errorStepPathMap = new WeakMap<object, string>();

interface GlobalPlayweftState {
  collector: CollectorState | null;
}

function globalState(): GlobalPlayweftState {
  const g = globalThis as Record<symbol, GlobalPlayweftState | undefined>;
  if (!g[GLOBAL_STATE_KEY]) {
    g[GLOBAL_STATE_KEY] = { collector: null };
  }
  return g[GLOBAL_STATE_KEY]!;
}

function getActiveRuntimeTestInfo(): TestInfo | null {
  const slot = runtimeInfoStorage.getStore();
  return slot && slot.active ? slot.info : null;
}

export function getStepPathForError(err: unknown): string | null {
  if (err && (typeof err === "object" || typeof err === "function")) {
    return errorStepPathMap.get(err) ?? null;
  }
  const slot = runtimeInfoStorage.getStore();
  if (slot?.lastPrimitiveError && Object.is(slot.lastPrimitiveError.value, err)) {
    return slot.lastPrimitiveError.path;
  }
  return null;
}

export async function runWithRuntimeTestInfo<T>(info: TestInfo, fn: () => Promise<T>): Promise<T> {
  const slot = {
    info,
    active: true,
    lastPrimitiveError: null as { value: unknown; path: string } | null,
  };
  try {
    return await runtimeInfoStorage.run(slot, () => stepPathStorage.run([], fn));
  } finally {
    slot.active = false;
  }
}

function createEmptySuite(title: string, suiteId: number): SuiteNode {
  return {
    suiteId,
    title,
    mode: "default",
    useOverrides: [],
    beforeAll: [],
    afterAll: [],
    beforeEach: [],
    afterEach: [],
    children: [],
  };
}

const importedSpecFilesInIsolate = new Set<string>();
let specReimportSeq = 0;

export async function collectTestsFromFile(filePath: string): Promise<{
  root: SuiteNode;
  tests: CollectedTest[];
}> {
  const root = createEmptySuite("", 0);
  const state: CollectorState = {
    file: filePath,
    root,
    stack: [root],
    tests: [],
    seq: 1,
    suiteSeq: 1,
  };
  const gs = globalState();
  const prev = gs.collector;
  gs.collector = state;
  try {
    let specifier: string;
    if (importedSpecFilesInIsolate.has(filePath)) {
      specifier = `${filePath}?pw_reimport=${++specReimportSeq}`;
    } else {
      importedSpecFilesInIsolate.add(filePath);
      specifier = filePath;
    }
    await import(specifier);
  } finally {
    gs.collector = prev;
  }
  return { root: state.root, tests: state.tests };
}

/**
 * Extracts destructured fixture names from a Playwright test or hook signature:
 * e.g. `async ({ page, request: req = def }) => ...` -> `["page", "request"]`.
 */
export function extractFixtureNames(fn: (...args: any[]) => unknown): string[] {
  const src = fn
    .toString()
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "")
    .trim();
  const parenStart = src.indexOf("(");
  if (parenStart === -1) return [];

  let depth = 0;
  let parenEnd = -1;
  for (let i = parenStart; i < src.length; i++) {
    if (src[i] === "(") depth += 1;
    else if (src[i] === ")") {
      depth -= 1;
      if (depth === 0) {
        parenEnd = i;
        break;
      }
    }
  }
  if (parenEnd === -1) return [];
  const params = src.slice(parenStart + 1, parenEnd).trim();
  if (!params.startsWith("{")) return [];

  let braceDepth = 0;
  let firstObjEnd = -1;
  for (let i = 0; i < params.length; i++) {
    const c = params[i];
    if (c === "{") braceDepth += 1;
    else if (c === "}") {
      braceDepth -= 1;
      if (braceDepth === 0) {
        firstObjEnd = i;
        break;
      }
    }
  }
  if (firstObjEnd === -1) return [];
  const inner = params.slice(1, firstObjEnd).trim();
  if (!inner) return [];

  // Split top-level comma-separated properties
  const entries: string[] = [];
  let start = 0;
  let nested = 0;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c === "{" || c === "[" || c === "(") nested += 1;
    else if (c === "}" || c === "]" || c === ")") nested -= 1;
    else if (c === "," && nested === 0) {
      entries.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  entries.push(inner.slice(start));

  const names: string[] = [];
  for (const raw of entries) {
    const cleaned = raw.trim();
    if (!cleaned || cleaned.startsWith("...")) continue;
    const keyPart = cleaned.split(":")[0]?.split("=")[0]?.trim() ?? "";
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(keyPart)) {
      names.push(keyPart);
    }
  }
  return names;
}

let nextFixtureRegistryId = 1;
let nextFixtureDefId = 1;

function normalizeFixtures(inherited: FixtureMap, custom: FixtureInputMap): FixtureMap {
  const out: FixtureMap = { ...inherited };
  for (const [k, raw] of Object.entries(custom)) {
    const fn = Array.isArray(raw) ? raw[0] : raw;
    const scope = Array.isArray(raw) ? (raw[1]?.scope ?? "test") : "test";
    out[k] = {
      defId: nextFixtureDefId++,
      fn,
      scope,
    };
  }
  return out;
}

function makeTestObject(inheritedFixtures: FixtureMap, registryId = nextFixtureRegistryId++): any {
  const registerCase = (
    title: string,
    detailsOrFn: TestDetails | TestBodyFn,
    maybeFn?: TestBodyFn,
    flags: { skip?: boolean; only?: boolean; fixme?: boolean } = {},
  ) => {
    const col = globalState().collector;
    if (!col) {
      throw new Error(`test('${title}') called outside spec collection phase`);
    }
    const fn = typeof detailsOrFn === "function" ? detailsOrFn : maybeFn!;
    const details = typeof detailsOrFn === "object" && detailsOrFn !== null ? detailsOrFn : null;
    const lock = details?.lock;
    const rawAnn = details?.annotation;
    const annotations = rawAnn ? (Array.isArray(rawAnn) ? [...rawAnn] : [rawAnn]) : [];
    const currentSuite = col.stack[col.stack.length - 1]!;
    const suiteTitles = col.stack
      .slice(1)
      .map((s) => s.title)
      .filter(Boolean);
    const titlePath = [...suiteTitles, title];
    const id = `t_${col.seq++}_${hashHex(col.file + "::" + titlePath.join(" > "))}`;

    const entry: CollectedTest = {
      id,
      title,
      titlePath,
      file: col.file,
      fn,
      skip: Boolean(flags.skip),
      only: Boolean(flags.only),
      fixme: Boolean(flags.fixme),
      lock,
      annotations,
      suiteChain: [...col.stack],
      fixtures: inheritedFixtures,
      fixtureRegistryId: registryId,
    };
    currentSuite.children.push(entry);
    col.tests.push(entry);
  };

  const testFn: any = (
    title: string,
    detailsOrFn: TestDetails | TestBodyFn,
    maybeFn?: TestBodyFn,
  ) => registerCase(title, detailsOrFn, maybeFn);

  const describeFn: any = (title: string, callback: () => void) => {
    const col = globalState().collector;
    if (!col) {
      throw new Error(`test.describe('${title}') called outside spec collection phase`);
    }
    const parent = col.stack[col.stack.length - 1]!;
    const node = createEmptySuite(title, col.suiteSeq++);
    node.mode = parent.mode;
    parent.children.push(node);
    col.stack.push(node);
    try {
      callback();
    } finally {
      col.stack.pop();
    }
  };

  describeFn.configure = (opts: {
    mode?: "default" | "parallel" | "serial";
    retries?: number;
    timeout?: number;
    lock?: string;
  }) => {
    const col = globalState().collector;
    if (!col) return;
    const cur = col.stack[col.stack.length - 1]!;
    if (opts.mode) cur.mode = opts.mode;
    if (opts.retries !== undefined) cur.retries = opts.retries;
    if (opts.timeout !== undefined) cur.timeout = opts.timeout;
    if (opts.lock !== undefined) cur.lock = opts.lock;
  };

  describeFn.serial = (title: string, callback: () => void) => {
    describeFn(title, () => {
      describeFn.configure({ mode: "serial" });
      callback();
    });
  };

  describeFn.parallel = (title: string, callback: () => void) => {
    describeFn(title, () => {
      describeFn.configure({ mode: "parallel" });
      callback();
    });
  };

  testFn.describe = describeFn;

  testFn.beforeEach = (fn: HookFn) => {
    const col = globalState().collector;
    if (!col) return;
    col.stack[col.stack.length - 1]!.beforeEach.push(fn);
  };

  testFn.afterEach = (fn: HookFn) => {
    const col = globalState().collector;
    if (!col) return;
    col.stack[col.stack.length - 1]!.afterEach.push(fn);
  };

  testFn.beforeAll = (fn: HookFn) => {
    const col = globalState().collector;
    if (!col) return;
    col.stack[col.stack.length - 1]!.beforeAll.push(fn);
  };

  testFn.afterAll = (fn: HookFn) => {
    const col = globalState().collector;
    if (!col) return;
    col.stack[col.stack.length - 1]!.afterAll.push(fn);
  };

  testFn.use = (options: UseOptions) => {
    const col = globalState().collector;
    if (!col) return;
    col.stack[col.stack.length - 1]!.useOverrides.push(options);
  };

  testFn.skip = (
    titleOrCond?: string | boolean,
    fnOrReason?: TestBodyFn | string,
    maybeFn?: TestBodyFn,
  ) => {
    if (
      typeof titleOrCond === "string" &&
      (typeof fnOrReason === "function" || typeof maybeFn === "function")
    ) {
      registerCase(titleOrCond, fnOrReason as any, maybeFn, { skip: true });
      return;
    }
    if (titleOrCond === undefined || titleOrCond === true) {
      throw new TestSkippedSignal(typeof fnOrReason === "string" ? fnOrReason : "Skipped");
    }
  };

  testFn.only = (
    title: string,
    detailsOrFn: { tag?: string | string[]; lock?: string } | TestBodyFn,
    maybeFn?: TestBodyFn,
  ) => registerCase(title, detailsOrFn, maybeFn, { only: true });

  testFn.fixme = (
    titleOrCond?: string | boolean,
    fnOrReason?: TestBodyFn | string,
    maybeFn?: TestBodyFn,
  ) => {
    if (
      typeof titleOrCond === "string" &&
      (typeof fnOrReason === "function" || typeof maybeFn === "function")
    ) {
      registerCase(titleOrCond, fnOrReason as any, maybeFn, { skip: true, fixme: true });
      return;
    }
    if (titleOrCond === undefined || titleOrCond === true) {
      throw new TestSkippedSignal(typeof fnOrReason === "string" ? fnOrReason : "Fixme");
    }
  };

  testFn.slow = () => {
    const info = getActiveRuntimeTestInfo();
    if (info) {
      info.setTimeout(info.timeout * 3);
    }
  };

  testFn.setTimeout = (timeoutMs: number) => {
    const active = getActiveRuntimeTestInfo();
    const gs = globalState();
    if (active) {
      active.setTimeout(timeoutMs);
    } else if (gs.collector) {
      gs.collector.stack[gs.collector.stack.length - 1]!.timeout = timeoutMs;
    }
  };

  testFn.info = (): TestInfo => {
    const info = getActiveRuntimeTestInfo();
    if (!info) {
      throw new Error("test.info() can only be called during test execution");
    }
    return info;
  };

  testFn.step = async <T>(title: string, body: () => T | Promise<T>): Promise<T> => {
    const slot = runtimeInfoStorage.getStore();
    if (!slot || !slot.active) {
      return await body();
    }
    const parentPath = stepPathStorage.getStore() ?? [];
    const nextPath = [...parentPath, title];
    return await stepPathStorage.run(nextPath, async () => {
      try {
        return await body();
      } catch (err) {
        const joined = nextPath.join(" > ");
        if (err && (typeof err === "object" || typeof err === "function")) {
          if (!errorStepPathMap.has(err)) {
            errorStepPathMap.set(err, joined);
          }
        } else {
          slot.lastPrimitiveError = { value: err, path: joined };
        }
        throw err;
      }
    });
  };

  testFn.extend = (customFixtures: FixtureInputMap) => {
    return makeTestObject(normalizeFixtures(inheritedFixtures, customFixtures));
  };

  return testFn;
}

function hashHex(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

export interface BuiltinTestFixtures {
  browser: Browser;
  page: Page;
  context: BrowserContext;
  request: APIRequestContext;
}

export interface PlayweftTestType<Fixtures extends Record<string, any> = BuiltinTestFixtures> {
  (
    title: string,
    body: (fixtures: Fixtures, testInfo: TestInfo) => unknown | Promise<unknown>,
  ): void;
  (
    title: string,
    details: TestDetails,
    body: (fixtures: Fixtures, testInfo: TestInfo) => unknown | Promise<unknown>,
  ): void;
  describe: {
    (title: string, callback: () => void): void;
    configure: (opts: {
      mode?: "default" | "parallel" | "serial";
      retries?: number;
      timeout?: number;
      lock?: string;
    }) => void;
    serial: (title: string, callback: () => void) => void;
    parallel: (title: string, callback: () => void) => void;
  };
  beforeEach: (fn: (fixtures: Fixtures, testInfo: TestInfo) => unknown | Promise<unknown>) => void;
  afterEach: (fn: (fixtures: Fixtures, testInfo: TestInfo) => unknown | Promise<unknown>) => void;
  beforeAll: (fn: (fixtures: Fixtures, testInfo: TestInfo) => unknown | Promise<unknown>) => void;
  afterAll: (fn: (fixtures: Fixtures, testInfo: TestInfo) => unknown | Promise<unknown>) => void;
  use: (options: UseOptions) => void;
  skip: {
    (
      title: string,
      body: (fixtures: Fixtures, testInfo: TestInfo) => unknown | Promise<unknown>,
    ): void;
    (condition?: boolean, description?: string): void;
  };
  only: (
    title: string,
    body: (fixtures: Fixtures, testInfo: TestInfo) => unknown | Promise<unknown>,
  ) => void;
  fixme: {
    (
      title: string,
      body: (fixtures: Fixtures, testInfo: TestInfo) => unknown | Promise<unknown>,
    ): void;
    (condition?: boolean, description?: string): void;
  };
  slow: () => void;
  setTimeout: (timeoutMs: number) => void;
  info: () => TestInfo;
  step: <T>(title: string, body: () => T | Promise<T>) => Promise<T>;
  extend: <
    Extra extends Record<string, any>,
    WorkerExtra extends Record<string, any> = Record<string, never>,
  >(customFixtures: {
    [K in keyof (Extra & WorkerExtra)]:
      | ((
          fixtures: Fixtures & Extra & WorkerExtra,
          use: (value: (Extra & WorkerExtra)[K]) => Promise<void>,
          testInfo: TestInfo,
        ) => Promise<void>)
      | [
          (
            fixtures: Fixtures & Extra & WorkerExtra,
            use: (value: (Extra & WorkerExtra)[K]) => Promise<void>,
            testInfo: TestInfo,
          ) => Promise<void>,
          { scope?: "test" | "worker" },
        ];
  }) => PlayweftTestType<Fixtures & Extra & WorkerExtra>;
}

export const test: PlayweftTestType<BuiltinTestFixtures> = makeTestObject({});
