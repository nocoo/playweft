import { AsyncLocalStorage } from "node:async_hooks";
import { resolveWithBaseUrl } from "./glob";
import { Locator } from "./locator";
import { APIResponse, Response } from "./network";
import { Page } from "./page";
import { Opcode } from "./protocol";

export class ExpectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExpectError";
  }
}

const softErrorStorage = new AsyncLocalStorage<Error[]>();
const expectTimeoutStorage = new AsyncLocalStorage<number>();
let globalDefaultExpectTimeoutMs = 5_000;

export function setDefaultExpectTimeout(ms: number): void {
  globalDefaultExpectTimeoutMs = ms;
}

function currentDefaultExpectTimeout(): number {
  return expectTimeoutStorage.getStore() ?? globalDefaultExpectTimeoutMs;
}

export async function withSoftErrorCollector<T>(
  fn: () => Promise<T>,
  expectTimeoutMs?: number,
): Promise<{ result?: T; error?: unknown; softErrors: Error[] }> {
  const bucket: Error[] = [];
  const runInner = () => softErrorStorage.run(bucket, fn);
  try {
    const result =
      expectTimeoutMs !== undefined
        ? await expectTimeoutStorage.run(expectTimeoutMs, runInner)
        : await runInner();
    return { result, softErrors: bucket };
  } catch (error) {
    return { error, softErrors: bucket };
  }
}

function safeInspect(val: unknown): string {
  try {
    return Bun.inspect(val, { depth: 3 });
  } catch {
    return String(val);
  }
}

function serializeExpected(val: string | RegExp): string | { source: string; flags: string } {
  if (val instanceof RegExp) {
    return { source: val.source, flags: val.flags };
  }
  return String(val);
}

const ASYMMETRIC_SYM = Symbol.for("playweft.asymmetric_matcher");

interface AsymmetricMatcher {
  readonly [ASYMMETRIC_SYM]: true;
  readonly label: string;
  matches: (actual: unknown) => boolean;
}

function isAsymmetricMatcher(v: unknown): v is AsymmetricMatcher {
  return Boolean(v && typeof v === "object" && ASYMMETRIC_SYM in (v as Record<symbol, unknown>));
}

function hasCustomMatcherNode(v: unknown, visited = new Set<unknown>()): boolean {
  if (isAsymmetricMatcher(v)) return true;
  if (v === null || typeof v !== "object") return false;
  if (visited.has(v)) return false;
  visited.add(v);
  if (v instanceof Set) {
    for (const item of v) {
      if ((item !== null && typeof item === "object") || hasCustomMatcherNode(item, visited)) {
        return true;
      }
    }
    return false;
  }
  if (v instanceof Map) {
    for (const [mk, mv] of v) {
      if (hasCustomMatcherNode(mk, visited) || hasCustomMatcherNode(mv, visited)) return true;
    }
    return false;
  }
  if (Array.isArray(v)) {
    return v.some((item) => hasCustomMatcherNode(item, visited));
  }
  if (
    v instanceof Date ||
    v instanceof RegExp ||
    ArrayBuffer.isView(v) ||
    v instanceof ArrayBuffer
  ) {
    return false;
  }
  for (const k of Object.keys(v)) {
    if (hasCustomMatcherNode((v as Record<string, unknown>)[k], visited)) return true;
  }
  return false;
}

function deepEqualsWithMatchers(
  actual: any,
  expected: any,
  strict: boolean,
  seenPairs: WeakMap<object, WeakSet<object>> = new WeakMap(),
): boolean {
  if (isAsymmetricMatcher(expected)) {
    return expected.matches(actual);
  }
  if (!hasCustomMatcherNode(expected)) {
    return Bun.deepEquals(actual, expected, strict);
  }
  if (Object.is(actual, expected)) {
    return true;
  }
  if (
    actual === null ||
    expected === null ||
    typeof actual !== "object" ||
    typeof expected !== "object"
  ) {
    return false;
  }
  let paired = seenPairs.get(actual);
  if (paired?.has(expected)) {
    return true;
  }
  if (!paired) {
    paired = new WeakSet();
    seenPairs.set(actual, paired);
  }
  paired.add(expected);

  if (actual instanceof Date && expected instanceof Date) {
    return actual.getTime() === expected.getTime();
  }
  if (actual instanceof RegExp && expected instanceof RegExp) {
    return actual.source === expected.source && actual.flags === expected.flags;
  }
  if (actual instanceof Set && expected instanceof Set) {
    if (actual.size !== expected.size) return false;
    const actItems = [...actual];
    const used = new Array<boolean>(actItems.length).fill(false);
    for (const expItem of expected) {
      let found = false;
      for (let i = 0; i < actItems.length; i++) {
        if (!used[i] && deepEqualsWithMatchers(actItems[i], expItem, strict, seenPairs)) {
          used[i] = true;
          found = true;
          break;
        }
      }
      if (!found) return false;
    }
    return true;
  }
  if (actual instanceof Map && expected instanceof Map) {
    if (actual.size !== expected.size) return false;
    for (const [ek, ev] of expected) {
      if (!actual.has(ek) || !deepEqualsWithMatchers(actual.get(ek), ev, strict, seenPairs)) {
        return false;
      }
    }
    return true;
  }
  if (Array.isArray(actual) !== Array.isArray(expected)) {
    return false;
  }
  if (Array.isArray(actual)) {
    if (actual.length !== expected.length) return false;
    for (let i = 0; i < actual.length; i++) {
      if (strict && i in actual !== i in expected) return false;
      if (!deepEqualsWithMatchers(actual[i], expected[i], strict, seenPairs)) return false;
    }
    return true;
  }
  if (strict && Object.getPrototypeOf(actual) !== Object.getPrototypeOf(expected)) {
    return false;
  }
  const actKeys = Object.keys(actual).filter((k) => strict || actual[k] !== undefined);
  const expKeys = Object.keys(expected).filter((k) => strict || expected[k] !== undefined);
  if (actKeys.length !== expKeys.length) return false;
  for (const k of expKeys) {
    if (strict && !Object.prototype.hasOwnProperty.call(actual, k)) return false;
    if (!deepEqualsWithMatchers(actual[k], expected[k], strict, seenPairs)) return false;
  }
  return true;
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
  const softBucket = softErrorStorage.getStore();
  if (ctx.isSoft && softBucket) {
    softBucket.push(err);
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

async function awaitWithRemainingBudget<T>(
  thunk: () => T | Promise<T>,
  deadlineMs: number | null,
): Promise<T> {
  if (deadlineMs === null) {
    return await thunk();
  }
  const rem = deadlineMs - performance.now();
  if (rem <= 0) {
    throw new Error("expect.poll timed out before callback execution");
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      Promise.resolve().then(thunk),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`expect.poll callback timed out after ${Math.ceil(rem)}ms`)),
          Math.max(1, Math.ceil(rem)),
        );
      }),
    ]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

function createMatchers(actual: any, ctx: MatcherContext): any {
  const runSyncCheck = (checkFn: (val: any) => SyncCheckResult): any => {
    if (ctx.pollConfig) {
      const { fn, timeoutMs, intervals } = ctx.pollConfig;
      return (async () => {
        const deadline = timeoutMs === 0 ? null : performance.now() + timeoutMs;
        let stepIdx = 0;
        let lastDetail: string | undefined;
        while (true) {
          if (lastDetail !== undefined && deadline !== null && performance.now() >= deadline) {
            handleFailure(ctx, lastDetail);
            return;
          }
          try {
            const val = await awaitWithRemainingBudget(fn, deadline);
            const res = checkFn(val);
            const ok = ctx.isNot ? !res.pass : res.pass;
            if (ok) return;
            lastDetail = renderCheckDetail(res, ctx.isNot);
          } catch (err) {
            const m = err instanceof Error ? err.message : String(err);
            if (lastDetail === undefined || !m.includes("timed out before callback execution")) {
              lastDetail = m;
            }
          }
          if (deadline !== null && performance.now() >= deadline) {
            handleFailure(ctx, lastDetail ?? "expect.poll timed out");
            return;
          }
          const delay = intervals[Math.min(stepIdx, intervals.length - 1)] ?? 100;
          stepIdx += 1;
          const sleepMs =
            deadline === null ? delay : Math.min(delay, Math.max(1, deadline - performance.now()));
          await Bun.sleep(sleepMs);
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
    try {
      await actual.owner.port.requestJson({
        opcode: Opcode.OpLocatorAssert,
        slotId: actual.owner.slotId,
        slotGen: actual.owner.slotGen,
        timeoutMs:
          options?.timeout ?? actual.owner.defaultExpectTimeoutMs ?? currentDefaultExpectTimeout(),
        body: {
          pwFn: "evalAssertion",
          pwArgs: [actual.steps, { ...spec, isNot: ctx.isNot }],
        },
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
        pass: deepEqualsWithMatchers(val, expected, false),
        actualVal: val,
        verb: "to equal",
        expectedVal: expected,
        hasExpected: true,
      }));
    },
    toStrictEqual(expected: unknown) {
      return runSyncCheck((val) => ({
        pass: deepEqualsWithMatchers(val, expected, true),
        actualVal: val,
        verb: "to strictly equal",
        expectedVal: expected,
        hasExpected: true,
      }));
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
    toBeInstanceOf(expected: any) {
      return runSyncCheck((val) => ({
        pass: typeof expected === "function" && val instanceof expected,
        actualVal: val,
        verb: `to be an instance of ${expected?.name ?? String(expected)}`,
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
        const pass = expectedVal === undefined ? true : Bun.deepEquals(cur, expectedVal, false);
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
              ? val.some((item) => Bun.deepEquals(item, expected, false))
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

    // Retry block assertion (`expect(async () => { ... }).toPass()`, `P1-14`)
    async toPass(options: { timeout?: number; intervals?: number[] } = {}) {
      const timeoutMs = options.timeout ?? currentDefaultExpectTimeout();
      const intervals = options.intervals ?? [100, 250, 500, 1000];
      const deadline = timeoutMs === 0 ? null : performance.now() + timeoutMs;
      let idx = 0;
      let lastErr: unknown;
      let hasAttempted = false;
      while (true) {
        if (hasAttempted && deadline !== null && performance.now() >= deadline) {
          handleFailure(ctx, lastErr instanceof Error ? lastErr.message : String(lastErr));
          return;
        }
        let callbackPassed = false;
        try {
          await awaitWithRemainingBudget(actual, deadline);
          callbackPassed = true;
        } catch (err) {
          const m = err instanceof Error ? err.message : String(err);
          if (!hasAttempted || !m.includes("timed out before callback execution")) {
            lastErr = err;
          }
        }
        hasAttempted = true;
        // Keep `handleFailure` strictly OUTSIDE `try/catch` so `.not.toPass()` never catches its own failure (`P1-14`)!
        if (callbackPassed) {
          if (ctx.isNot) {
            handleFailure(ctx, "Expected callback not to pass, but it succeeded");
          }
          return;
        }
        if (ctx.isNot) {
          return;
        }
        if (deadline !== null && performance.now() >= deadline) {
          handleFailure(ctx, lastErr instanceof Error ? lastErr.message : String(lastErr));
          return;
        }
        const wait = intervals[Math.min(idx, intervals.length - 1)] ?? 250;
        idx += 1;
        const sleepMs =
          deadline === null ? wait : Math.min(wait, Math.max(1, deadline - performance.now()));
        await Bun.sleep(sleepMs);
      }
    },

    // Async DOM / Page / Response matchers
    toBeVisible(options?: { visible?: boolean; timeout?: number }) {
      if (options?.visible === false) {
        return createMatchers(actual, { ...ctx, isNot: !ctx.isNot }).toBeVisible({
          timeout: options.timeout,
        });
      }
      return runLocatorAssert({ kind: "toBeVisible" }, options);
    },
    toBeHidden(options?: { timeout?: number }) {
      return runLocatorAssert({ kind: "toBeHidden" }, options);
    },
    toBeInViewport(options?: { timeout?: number }) {
      return runLocatorAssert({ kind: "toBeInViewport" }, options);
    },
    toBeEnabled(options?: { enabled?: boolean; timeout?: number }) {
      if (options?.enabled === false) {
        return createMatchers(actual, { ...ctx, isNot: !ctx.isNot }).toBeEnabled({
          timeout: options.timeout,
        });
      }
      return runLocatorAssert({ kind: "toBeEnabled" }, options);
    },
    toBeDisabled(options?: { timeout?: number }) {
      return runLocatorAssert({ kind: "toBeDisabled" }, options);
    },
    toBeEditable(options?: { editable?: boolean; timeout?: number }) {
      if (options?.editable === false) {
        return createMatchers(actual, { ...ctx, isNot: !ctx.isNot }).toBeEditable({
          timeout: options.timeout,
        });
      }
      return runLocatorAssert({ kind: "toBeEditable" }, options);
    },
    toBeChecked(options?: { checked?: boolean; indeterminate?: boolean; timeout?: number }) {
      if (options?.indeterminate !== undefined && options?.checked !== undefined) {
        return Promise.reject(
          new ExpectError("Can't assert indeterminate and checked at the same time"),
        );
      }
      if (options?.indeterminate !== undefined) {
        if (options.indeterminate === false) {
          return createMatchers(actual, { ...ctx, isNot: !ctx.isNot }).toBeChecked({
            indeterminate: true,
            timeout: options.timeout,
          });
        }
        return runLocatorAssert({ kind: "toBeChecked", indeterminate: true }, options);
      }
      if (options?.checked === false) {
        return createMatchers(actual, { ...ctx, isNot: !ctx.isNot }).toBeChecked({
          timeout: options.timeout,
        });
      }
      return runLocatorAssert({ kind: "toBeChecked" }, options);
    },
    toBeEmpty(options?: { timeout?: number }) {
      return runLocatorAssert({ kind: "toBeEmpty" }, options);
    },
    toBeFocused(options?: { timeout?: number }) {
      return runLocatorAssert({ kind: "toBeFocused" }, options);
    },
    toHaveCount(expected: number, options?: { timeout?: number }) {
      return runLocatorAssert({ kind: "toHaveCount", expected }, options);
    },
    toHaveText(
      expected: string | RegExp | Array<string | RegExp>,
      options?: { timeout?: number; ignoreCase?: boolean; useInnerText?: boolean },
    ) {
      if (Array.isArray(expected)) {
        return runLocatorAssert(
          {
            kind: "toHaveText",
            isArray: true,
            expectedArray: expected.map(serializeExpected),
            ignoreCase: options?.ignoreCase,
            useInnerText: options?.useInnerText,
          },
          options,
        );
      }
      return runLocatorAssert(
        {
          kind: "toHaveText",
          isArray: false,
          expected: serializeExpected(expected),
          ignoreCase: options?.ignoreCase,
          useInnerText: options?.useInnerText,
        },
        options,
      );
    },
    toContainText(
      expected: string | RegExp | Array<string | RegExp>,
      options?: { timeout?: number; ignoreCase?: boolean; useInnerText?: boolean },
    ) {
      if (Array.isArray(expected)) {
        return runLocatorAssert(
          {
            kind: "toContainText",
            isArray: true,
            expectedArray: expected.map(serializeExpected),
            ignoreCase: options?.ignoreCase,
            useInnerText: options?.useInnerText,
          },
          options,
        );
      }
      return runLocatorAssert(
        {
          kind: "toContainText",
          isArray: false,
          expected: serializeExpected(expected),
          ignoreCase: options?.ignoreCase,
          useInnerText: options?.useInnerText,
        },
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
        {
          kind: "toHaveCSS",
          cssProp: name,
          expected: serializeExpected(expected),
        },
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
      if (actual instanceof Page) {
        return createMatchers(actual.locator("body"), ctx).toMatchAriaSnapshot(expected, options);
      }
      return runLocatorAssert({ kind: "toMatchAriaSnapshot", expected }, options);
    },
    async toHaveURL(expected: string | RegExp, options?: { timeout?: number }) {
      if (!(actual instanceof Page)) {
        throw new TypeError("toHaveURL requires a Page target");
      }
      const timeoutMs =
        options?.timeout ?? actual.defaultExpectTimeoutMs ?? currentDefaultExpectTimeout();
      if (expected instanceof RegExp) {
        await actual._startEventSubscription();
        const deadline = timeoutMs === 0 ? null : performance.now() + timeoutMs;
        if (!ctx.isNot && actual._isEventSubscribed()) {
          actual.port.drainOnce();
          const cachedUrl = actual.url();
          expected.lastIndex = 0;
          if (expected.test(cachedUrl)) {
            return;
          }
        }
        while (true) {
          const { value } = await actual.port.requestJson<{ url?: string }>({
            opcode: Opcode.OpWaitLoad,
            subcode: 3,
            slotId: actual.slotId,
            slotGen: actual.slotGen,
            timeoutMs:
              deadline === null ? 0 : Math.max(50, Math.ceil(deadline - performance.now())),
          });
          const lastUrl = value.url ?? "";
          expected.lastIndex = 0;
          const matched = expected.test(lastUrl);
          const ok = ctx.isNot ? !matched : matched;
          if (ok) return;
          const rem = deadline !== null ? deadline - performance.now() : 40;
          if (deadline !== null && rem <= 0) {
            handleFailure(
              ctx,
              `Expected page URL ${ctx.isNot ? "not to match" : "to match"} ${String(expected)}, received '${lastUrl}'`,
            );
            return;
          }
          await actual._waitForUrlChange(rem);
        }
      }
      const baseURL = actual.context().useOptions.baseURL;
      const expStr = resolveWithBaseUrl(expected, baseURL);
      try {
        await actual.port.requestJson({
          opcode: Opcode.OpPageAssert,
          subcode: 1,
          slotId: actual.slotId,
          slotGen: actual.slotGen,
          timeoutMs,
          body: {
            expected: expStr,
            isRegex: false,
            flags: "",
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
        options?.timeout ?? actual.defaultExpectTimeoutMs ?? currentDefaultExpectTimeout();
      await createMatchers(async () => actual.title(), {
        ...ctx,
        pollConfig: {
          fn: () => actual.title(),
          timeoutMs,
          intervals: [4, 10, 25, 50],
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
  anything: () => AsymmetricMatcher;
  any: (ctor: any) => AsymmetricMatcher;
  objectContaining: (subset: Record<string, unknown>) => AsymmetricMatcher;
  arrayContaining: (subset: unknown[]) => AsymmetricMatcher;
  stringContaining: (substring: string) => AsymmetricMatcher;
  stringMatching: (pattern: string | RegExp) => AsymmetricMatcher;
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
          timeoutMs: options.timeout ?? currentDefaultExpectTimeout(),
          intervals: options.intervals ?? [10, 25, 50, 100, 250],
        },
      });
    },
    soft(actual: any, message?: string) {
      return createMatchers(actual, { isNot: false, isSoft: true, customMessage: message });
    },
    anything(): AsymmetricMatcher {
      return {
        [ASYMMETRIC_SYM]: true,
        label: "Anything",
        matches: (v) => v !== null && v !== undefined,
      };
    },
    any(ctor: any): AsymmetricMatcher {
      return {
        [ASYMMETRIC_SYM]: true,
        label: `Any<${ctor?.name ?? "unknown"}>`,
        matches: (v) => {
          if (ctor === String) return typeof v === "string" || v instanceof String;
          if (ctor === Number) return typeof v === "number" || v instanceof Number;
          if (ctor === Boolean) return typeof v === "boolean" || v instanceof Boolean;
          if (ctor === Function) return typeof v === "function";
          if (ctor === Object) return v !== null && typeof v === "object";
          if (ctor === Array) return Array.isArray(v);
          return v != null && v instanceof ctor;
        },
      };
    },
    objectContaining(subset: Record<string, unknown>): AsymmetricMatcher {
      return {
        [ASYMMETRIC_SYM]: true,
        label: "ObjectContaining",
        matches: (v) => {
          if (v === null || typeof v !== "object") return false;
          const rec = v as Record<string, unknown>;
          return Object.keys(subset).every(
            (k) => k in rec && deepEqualsWithMatchers(rec[k], subset[k], false),
          );
        },
      };
    },
    arrayContaining(subset: unknown[]): AsymmetricMatcher {
      return {
        [ASYMMETRIC_SYM]: true,
        label: "ArrayContaining",
        matches: (v) =>
          Array.isArray(v) &&
          subset.every((expItem) =>
            v.some((actItem) => deepEqualsWithMatchers(actItem, expItem, false)),
          ),
      };
    },
    stringContaining(substring: string): AsymmetricMatcher {
      return {
        [ASYMMETRIC_SYM]: true,
        label: "StringContaining",
        matches: (v) => typeof v === "string" && v.includes(substring),
      };
    },
    stringMatching(pattern: string | RegExp): AsymmetricMatcher {
      return {
        [ASYMMETRIC_SYM]: true,
        label: "StringMatching",
        matches: (v) =>
          typeof v === "string" &&
          (pattern instanceof RegExp ? pattern.test(v) : v.includes(pattern)),
      };
    },
  },
);
