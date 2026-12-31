import { resolveWithBaseUrl } from "./glob.ts";
import { Locator } from "./locator.ts";
import { APIResponse, Response } from "./network.ts";
import { Page } from "./page.ts";
import { Opcode } from "./protocol.ts";

export class ExpectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExpectError";
  }
}

let currentSoftErrors: Error[] | null = null;
let globalDefaultExpectTimeoutMs = 5_000;

export function setDefaultExpectTimeout(ms: number): void {
  globalDefaultExpectTimeoutMs = ms;
}

export function withSoftErrorCollector<T>(
  fn: () => Promise<T>,
): Promise<{ result?: T; error?: unknown; softErrors: Error[] }> {
  const prev = currentSoftErrors;
  const bucket: Error[] = [];
  currentSoftErrors = bucket;
  return fn()
    .then((result) => {
      currentSoftErrors = prev;
      return { result, softErrors: bucket };
    })
    .catch((error) => {
      currentSoftErrors = prev;
      return { error, softErrors: bucket };
    });
}

function safeInspect(val: unknown): string {
  try {
    return Bun.inspect(val, { depth: 3 });
  } catch {
    return String(val);
  }
}

function deepEqual(
  a: unknown,
  b: unknown,
  seen: WeakMap<object, WeakSet<object>> = new WeakMap(),
): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  const seenForA = seen.get(a);
  if (seenForA?.has(b)) return true;
  if (seenForA) {
    seenForA.add(b);
  } else {
    const set = new WeakSet<object>();
    set.add(b);
    seen.set(a, set);
  }
  if (a instanceof Date && b instanceof Date) {
    return a.getTime() === b.getTime();
  }
  if (a instanceof RegExp && b instanceof RegExp) {
    return a.source === b.source && a.flags === b.flags;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i], seen)) return false;
    }
    return true;
  }
  const keysA = Object.keys(a as Record<string, unknown>);
  const keysB = Object.keys(b as Record<string, unknown>);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], seen)) {
      return false;
    }
  }
  return true;
}

function serializeExpected(val: string | RegExp): string | { source: string; flags: string } {
  if (val instanceof RegExp) {
    return { source: val.source, flags: val.flags };
  }
  return String(val);
}

interface MatcherContext {
  isNot: boolean;
  isSoft: boolean;
  customMessage?: string;
  pollConfig?: {
    fn: () => unknown | Promise<unknown>;
    timeoutMs: number;
    intervals: number[];
  };
  promiseMode?: "resolves" | "rejects";
}

function formatMsg(ctx: MatcherContext, detail: string): string {
  return ctx.customMessage ? `${ctx.customMessage}: ${detail}` : detail;
}

function handleFailure(ctx: MatcherContext, detail: string): never | void {
  const err = new ExpectError(formatMsg(ctx, detail));
  if (ctx.isSoft && currentSoftErrors) {
    currentSoftErrors.push(err);
    return;
  }
  throw err;
}

interface SyncCheckResult {
  pass: boolean;
  actualVal?: unknown;
  verb?: string;
  expectedVal?: unknown;
  hasExpected?: boolean;
  detail?: string;
}

function renderCheckDetail(res: SyncCheckResult, isNot: boolean): string {
  if (res.detail !== undefined) return res.detail;
  const prefix = `Expected ${safeInspect(res.actualVal)} ${isNot ? "not " : ""}${res.verb ?? "to match"}`;
  return res.hasExpected ? `${prefix} ${safeInspect(res.expectedVal)}` : prefix;
}

function createMatchers(actual: any, ctx: MatcherContext): any {
  const runSyncCheck = (checkFn: (val: any) => SyncCheckResult): any => {
    if (ctx.pollConfig) {
      const { fn, timeoutMs, intervals } = ctx.pollConfig;
      return (async () => {
        const deadline = Date.now() + timeoutMs;
        let stepIdx = 0;
        let lastDetail: string;
        while (true) {
          try {
            const val = await fn();
            const res = checkFn(val);
            const ok = ctx.isNot ? !res.pass : res.pass;
            if (ok) return;
            lastDetail = renderCheckDetail(res, ctx.isNot);
          } catch (err) {
            lastDetail = err instanceof Error ? err.message : String(err);
          }
          if (Date.now() >= deadline) {
            handleFailure(ctx, lastDetail);
            return;
          }
          const delay = intervals[Math.min(stepIdx, intervals.length - 1)] ?? 100;
          stepIdx += 1;
          await Bun.sleep(Math.min(delay, Math.max(1, deadline - Date.now())));
        }
      })();
    }

    if (ctx.promiseMode === "resolves") {
      return Promise.resolve(actual).then((resolved) => {
        const res = checkFn(resolved);
        const ok = ctx.isNot ? !res.pass : res.pass;
        if (!ok) handleFailure(ctx, renderCheckDetail(res, ctx.isNot));
      });
    }

    if (ctx.promiseMode === "rejects") {
      return Promise.resolve(actual).then(
        () => {
          handleFailure(ctx, "Expected promise to reject, but it resolved");
        },
        (rejected) => {
          const res = checkFn(rejected);
          const ok = ctx.isNot ? !res.pass : res.pass;
          if (!ok) handleFailure(ctx, renderCheckDetail(res, ctx.isNot));
        },
      );
    }

    const res = checkFn(actual);
    const ok = ctx.isNot ? !res.pass : res.pass;
    if (!ok) {
      handleFailure(ctx, renderCheckDetail(res, ctx.isNot));
    }
  };

  const runLocatorAssert = async (
    spec: Record<string, unknown>,
    options?: { timeout?: number },
  ): Promise<void> => {
    if (!(actual instanceof Locator)) {
      throw new TypeError(`Async DOM matcher '${String(spec.kind)}' requires a Locator target`);
    }
    const expr = `__pw.evalAssertion(${JSON.stringify(actual.steps)}, ${JSON.stringify({
      ...spec,
      isNot: ctx.isNot,
    })})`;
    try {
      await actual.owner.port.requestJson({
        opcode: Opcode.OpLocatorAssert,
        slotId: actual.owner.slotId,
        slotGen: actual.owner.slotGen,
        timeoutMs:
          options?.timeout ?? actual.owner.defaultExpectTimeoutMs ?? globalDefaultExpectTimeoutMs,
        body: { expression: expr },
      });
    } catch (err) {
      handleFailure(ctx, err instanceof Error ? err.message : String(err));
    }
  };

  const api: Record<string, any> = {
    toBe(expected: unknown) {
      return runSyncCheck((val) => ({
        pass: Object.is(val, expected),
        actualVal: val,
        verb: "to be",
        expectedVal: expected,
        hasExpected: true,
      }));
    },
    toEqual(expected: unknown) {
      return runSyncCheck((val) => ({
        pass: deepEqual(val, expected),
        actualVal: val,
        verb: "to equal",
        expectedVal: expected,
        hasExpected: true,
      }));
    },
    toStrictEqual(expected: unknown) {
      return api.toEqual(expected);
    },
    toBeTruthy() {
      return runSyncCheck((val) => ({
        pass: Boolean(val),
        actualVal: val,
        verb: "to be truthy",
      }));
    },
    toBeFalsy() {
      return runSyncCheck((val) => ({
        pass: !val,
        actualVal: val,
        verb: "to be falsy",
      }));
    },
    toBeNull() {
      return runSyncCheck((val) => ({
        pass: val === null,
        actualVal: val,
        verb: "to be null",
      }));
    },
    toBeDefined() {
      return runSyncCheck((val) => ({
        pass: val !== undefined,
        actualVal: val,
        verb: "to be defined",
      }));
    },
    toBeUndefined() {
      return runSyncCheck((val) => ({
        pass: val === undefined,
        actualVal: val,
        verb: "to be undefined",
      }));
    },
    toBeGreaterThan(expected: number) {
      return runSyncCheck((val) => ({
        pass: Number(val) > expected,
        actualVal: val,
        verb: "to be >",
        expectedVal: expected,
        hasExpected: true,
      }));
    },
    toBeGreaterThanOrEqual(expected: number) {
      return runSyncCheck((val) => ({
        pass: Number(val) >= expected,
        actualVal: val,
        verb: "to be >=",
        expectedVal: expected,
        hasExpected: true,
      }));
    },
    toBeLessThan(expected: number) {
      return runSyncCheck((val) => ({
        pass: Number(val) < expected,
        actualVal: val,
        verb: "to be <",
        expectedVal: expected,
        hasExpected: true,
      }));
    },
    toBeLessThanOrEqual(expected: number) {
      return runSyncCheck((val) => ({
        pass: Number(val) <= expected,
        actualVal: val,
        verb: "to be <=",
        expectedVal: expected,
        hasExpected: true,
      }));
    },
    toHaveLength(expected: number) {
      return runSyncCheck((val) => ({
        pass: val != null && Number(val.length) === expected,
        detail: `Expected length ${expected}, got ${val?.length}`,
      }));
    },
    toHaveProperty(keyPath: string, expectedVal?: unknown) {
      return runSyncCheck((val) => {
        if (val == null || typeof val !== "object") {
          return { pass: false, detail: "Target is not an object" };
        }
        const parts = keyPath.split(".");
        let cur: any = val;
        for (const p of parts) {
          if (cur == null || !(p in Object(cur))) {
            return { pass: false, detail: `Missing property '${keyPath}'` };
          }
          cur = cur[p];
        }
        const pass = expectedVal === undefined ? true : deepEqual(cur, expectedVal);
        return {
          pass,
          actualVal: cur,
          verb: `at '${keyPath}' to equal`,
          expectedVal,
          hasExpected: expectedVal !== undefined,
        };
      });
    },
    toContain(expected: unknown) {
      return runSyncCheck((val) => {
        const pass =
          typeof val === "string"
            ? val.includes(String(expected))
            : Array.isArray(val)
              ? val.some((item) => deepEqual(item, expected))
              : val instanceof Set
                ? val.has(expected)
                : false;
        return {
          pass,
          actualVal: val,
          verb: "to contain",
          expectedVal: expected,
          hasExpected: true,
        };
      });
    },
    toMatch(expected: string | RegExp) {
      return runSyncCheck((val) => {
        const s = String(val ?? "");
        const pass = expected instanceof RegExp ? expected.test(s) : s.includes(expected);
        return {
          pass,
          detail: `Expected '${s}' ${ctx.isNot ? "not " : ""}to match ${String(expected)}`,
        };
      });
    },
    toThrow(expected?: string | RegExp) {
      if (ctx.promiseMode === "rejects") {
        return Promise.resolve(actual).then(
          () => {
            handleFailure(ctx, "Expected promise to reject, but it resolved");
          },
          (rejected) => {
            const msg = rejected instanceof Error ? rejected.message : String(rejected);
            let pass = true;
            if (typeof expected === "string") {
              pass = msg.includes(expected);
            } else if (expected instanceof RegExp) {
              pass = expected.test(msg);
            }
            const ok = ctx.isNot ? !pass : pass;
            if (!ok) {
              handleFailure(
                ctx,
                `Expected rejection '${msg}' ${ctx.isNot ? "not " : ""}to match '${String(expected)}'`,
              );
            }
          },
        );
      }
      return runSyncCheck((fn) => {
        if (typeof fn !== "function") {
          return { pass: false, detail: "toThrow target must be a function" };
        }
        try {
          fn();
          return { pass: false, detail: "Expected function to throw, but it did not" };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (typeof expected === "string") {
            return {
              pass: msg.includes(expected),
              detail: `Expected error '${msg}' to include '${expected}'`,
            };
          }
          if (expected instanceof RegExp) {
            return {
              pass: expected.test(msg),
              detail: `Expected error '${msg}' to match ${String(expected)}`,
            };
          }
          return { pass: true, detail: "Function threw" };
        }
      });
    },

    // Retry block assertion (`expect(async () => { ... }).toPass()`)
    async toPass(options: { timeout?: number; intervals?: number[] } = {}) {
      const timeoutMs = options.timeout ?? globalDefaultExpectTimeoutMs;
      const intervals = options.intervals ?? [100, 250, 500, 1000];
      const deadline = Date.now() + timeoutMs;
      let idx = 0;
      let lastErr: unknown;
      while (true) {
        try {
          await actual();
          if (ctx.isNot) {
            handleFailure(ctx, "Expected callback not to pass, but it succeeded");
          }
          return;
        } catch (err) {
          lastErr = err;
          if (ctx.isNot) {
            return;
          }
        }
        if (Date.now() >= deadline) {
          handleFailure(ctx, lastErr instanceof Error ? lastErr.message : String(lastErr));
          return;
        }
        const wait = intervals[Math.min(idx, intervals.length - 1)] ?? 250;
        idx += 1;
        await Bun.sleep(Math.min(wait, Math.max(1, deadline - Date.now())));
      }
    },

    // Async DOM / Page / Response matchers
    toBeVisible(options?: { timeout?: number }) {
      return runLocatorAssert({ kind: "toBeVisible" }, options);
    },
    toBeHidden(options?: { timeout?: number }) {
      return runLocatorAssert({ kind: "toBeHidden" }, options);
    },
    toBeInViewport(options?: { timeout?: number }) {
      return runLocatorAssert({ kind: "toBeInViewport" }, options);
    },
    toBeEnabled(options?: { timeout?: number }) {
      return runLocatorAssert({ kind: "toBeEnabled" }, options);
    },
    toBeDisabled(options?: { timeout?: number }) {
      return runLocatorAssert({ kind: "toBeDisabled" }, options);
    },
    toBeEditable(options?: { timeout?: number }) {
      return runLocatorAssert({ kind: "toBeEditable" }, options);
    },
    toBeChecked(options?: { checked?: boolean; timeout?: number }) {
      if (options?.checked === false) {
        return createMatchers(actual, { ...ctx, isNot: !ctx.isNot }).toBeChecked({
          timeout: options.timeout,
        });
      }
      return runLocatorAssert({ kind: "toBeChecked" }, options);
    },
    toBeFocused(options?: { timeout?: number }) {
      return runLocatorAssert({ kind: "toBeFocused" }, options);
    },
    toHaveCount(expected: number, options?: { timeout?: number }) {
      return runLocatorAssert({ kind: "toHaveCount", expected }, options);
    },
    toHaveText(expected: string | RegExp | Array<string | RegExp>, options?: { timeout?: number }) {
      if (Array.isArray(expected)) {
        return runLocatorAssert(
          {
            kind: "toHaveText",
            isArray: true,
            expectedArray: expected.map(serializeExpected),
          },
          options,
        );
      }
      return runLocatorAssert(
        { kind: "toHaveText", isArray: false, expected: serializeExpected(expected) },
        options,
      );
    },
    toContainText(
      expected: string | RegExp | Array<string | RegExp>,
      options?: { timeout?: number },
    ) {
      if (Array.isArray(expected)) {
        return runLocatorAssert(
          {
            kind: "toContainText",
            isArray: true,
            expectedArray: expected.map(serializeExpected),
          },
          options,
        );
      }
      return runLocatorAssert(
        { kind: "toContainText", isArray: false, expected: serializeExpected(expected) },
        options,
      );
    },
    toHaveValue(expected: string | RegExp, options?: { timeout?: number }) {
      return runLocatorAssert(
        { kind: "toHaveValue", expected: serializeExpected(expected) },
        options,
      );
    },
    toHaveAttribute(name: string, expected?: string | RegExp, options?: { timeout?: number }) {
      return runLocatorAssert(
        {
          kind: "toHaveAttribute",
          attrName: name,
          expected: expected === undefined ? undefined : serializeExpected(expected),
        },
        options,
      );
    },
    toHaveCSS(name: string, expected: string | RegExp, options?: { timeout?: number }) {
      return runLocatorAssert(
        { kind: "toHaveCSS", cssProp: name, expected: serializeExpected(expected) },
        options,
      );
    },
    toHaveClass(
      expected: string | RegExp | Array<string | RegExp>,
      options?: { timeout?: number },
    ) {
      if (Array.isArray(expected)) {
        return runLocatorAssert(
          {
            kind: "toHaveClass",
            isArray: true,
            expectedArray: expected.map(serializeExpected),
          },
          options,
        );
      }
      return runLocatorAssert(
        { kind: "toHaveClass", isArray: false, expected: serializeExpected(expected) },
        options,
      );
    },
    // `toContainClass` strictly accepts `string | string[]` (`docs/04` §2.2, no RegExp!)
    toContainClass(expected: string | string[], options?: { timeout?: number }) {
      if (
        (expected as unknown) instanceof RegExp ||
        (Array.isArray(expected) && expected.some((item) => (item as unknown) instanceof RegExp))
      ) {
        throw new TypeError("toContainClass only accepts string or string[]");
      }
      if (Array.isArray(expected)) {
        return runLocatorAssert(
          { kind: "toContainClass", isArray: true, expectedArray: expected },
          options,
        );
      }
      return runLocatorAssert({ kind: "toContainClass", isArray: false, expected }, options);
    },
    toMatchAriaSnapshot(expected: string, options?: { timeout?: number }) {
      return runLocatorAssert({ kind: "toMatchAriaSnapshot", expected }, options);
    },
    async toHaveURL(expected: string | RegExp, options?: { timeout?: number }) {
      if (!(actual instanceof Page)) {
        throw new TypeError("toHaveURL requires a Page target");
      }
      const baseURL = actual.context().useOptions.baseURL;
      const isRegex = expected instanceof RegExp;
      const expStr = isRegex ? expected.source : resolveWithBaseUrl(expected, baseURL);
      const flags = isRegex ? expected.flags : "";
      try {
        await actual.port.requestJson({
          opcode: Opcode.OpPageAssert,
          subcode: 1,
          slotId: actual.slotId,
          slotGen: actual.slotGen,
          timeoutMs:
            options?.timeout ?? actual.defaultExpectTimeoutMs ?? globalDefaultExpectTimeoutMs,
          body: {
            expected: expStr,
            isRegex,
            flags,
            isNot: ctx.isNot,
          },
        });
      } catch (err) {
        handleFailure(ctx, err instanceof Error ? err.message : String(err));
      }
    },
    async toHaveTitle(expected: string | RegExp, options?: { timeout?: number }) {
      if (!(actual instanceof Page)) {
        throw new TypeError("toHaveTitle requires a Page target");
      }
      const timeoutMs =
        options?.timeout ?? actual.defaultExpectTimeoutMs ?? globalDefaultExpectTimeoutMs;
      await createMatchers(async () => actual.title(), {
        ...ctx,
        pollConfig: {
          fn: () => actual.title(),
          timeoutMs,
          intervals: [25, 50, 100],
        },
      }).toMatch(
        expected instanceof RegExp
          ? expected
          : new RegExp(`^${expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`),
      );
    },
    async toBeOK() {
      if (!(actual instanceof APIResponse) && !(actual instanceof Response)) {
        throw new TypeError("toBeOK requires a Response or APIResponse target");
      }
      const ok = actual.ok();
      const pass = ctx.isNot ? !ok : ok;
      if (!pass) {
        handleFailure(
          ctx,
          `Expected response status ${actual.status()} ${ctx.isNot ? "not " : ""}to be OK`,
        );
      }
    },
  };

  Object.defineProperty(api, "not", {
    get() {
      return createMatchers(actual, { ...ctx, isNot: !ctx.isNot });
    },
  });
  Object.defineProperty(api, "resolves", {
    get() {
      return createMatchers(actual, { ...ctx, promiseMode: "resolves" });
    },
  });
  Object.defineProperty(api, "rejects", {
    get() {
      return createMatchers(actual, { ...ctx, promiseMode: "rejects" });
    },
  });

  return api;
}

export interface ExpectFunction {
  (actual: any, message?: string): any;
  poll: (
    fn: () => unknown | Promise<unknown>,
    options?: { message?: string; timeout?: number; intervals?: number[] },
  ) => any;
  soft: (actual: any, message?: string) => any;
}

export const expect: ExpectFunction = Object.assign(
  (actual: any, message?: string) =>
    createMatchers(actual, { isNot: false, isSoft: false, customMessage: message }),
  {
    poll(
      fn: () => unknown | Promise<unknown>,
      options: { message?: string; timeout?: number; intervals?: number[] } = {},
    ) {
      return createMatchers(undefined, {
        isNot: false,
        isSoft: false,
        customMessage: options.message,
        pollConfig: {
          fn,
          timeoutMs: options.timeout ?? globalDefaultExpectTimeoutMs,
          intervals: options.intervals ?? [50, 100, 250, 500],
        },
      });
    },
    soft(actual: any, message?: string) {
      return createMatchers(actual, { isNot: false, isSoft: true, customMessage: message });
    },
  },
);
