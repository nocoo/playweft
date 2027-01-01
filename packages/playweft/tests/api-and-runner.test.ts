import { afterAll, beforeAll, describe, expect as bunExpect, test as bunTest } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  expect as pwExpect,
  setDefaultExpectTimeout,
  withSoftErrorCollector,
} from "../src/expect.ts";
import { Locator, parseSelectorToStep } from "../src/locator.ts";
import {
  APIRequestContext,
  executeRouteChain,
  type RegisteredRoute,
  Request,
  Response,
  Route,
} from "../src/network.ts";
import {
  discoverSpecFiles,
  findConfigFile,
  parseWorkerSetting,
  resolveDualWorkerCaps,
  runPlayweftSuite,
} from "../src/runner.ts";
import { defineConfig, devices, extractFixtureNames } from "../src/test-api.ts";

let testServer: ReturnType<typeof Bun.serve>;
let serverUrl = "";

beforeAll(() => {
  testServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/redirect-307") {
        return new globalThis.Response(null, {
          status: 307,
          headers: { location: "/dest" },
        });
      }
      if (url.pathname === "/dest") {
        return globalThis.Response.json({
          landed: true,
          cookie: req.headers.get("cookie") ?? "",
          q: url.searchParams.get("q"),
        });
      }
      if (url.pathname === "/login") {
        return new globalThis.Response(JSON.stringify({ loggedIn: true }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "set-cookie": "sid=secret_tok; Path=/; HttpOnly",
          },
        });
      }
      if (url.pathname === "/echo" && req.method !== "GET") {
        const body = await req.text();
        return globalThis.Response.json({
          method: req.method,
          ct: req.headers.get("content-type"),
          body,
        });
      }
      if (url.pathname === "/fail-500") {
        return new globalThis.Response("boom", { status: 500 });
      }
      if (url.pathname === "/stream-json") {
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          async start(controller) {
            controller.enqueue(encoder.encode('{"streamed":'));
            await Bun.sleep(45);
            controller.enqueue(encoder.encode("true}"));
            controller.close();
          },
        });
        return new globalThis.Response(stream, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/app") {
        return new globalThis.Response(
          `<!doctype html>
          <html>
            <head><title>Playweft Unit App - Dashboard</title></head>
            <body>
              <main>
                <h1>Dashboard</h1>
                <div class="card"><p>Total</p><p>42</p></div>
                <label for="name-inp">Username</label>
                <input id="name-inp" placeholder="Enter name" value="init" />
                <input id="chk" type="checkbox" />
                <select id="sel"><option value="a">A</option><option value="b">B</option></select>
                <button id="dis-btn" disabled>Disabled</button>
                <button id="dbl" type="button" ondblclick="this.dataset.dbl='yes'">Dbl</button>
                <button id="act" type="button" onclick="fetch('/dest?q=clicked').then(r=>r.json()).then(d=>{document.getElementById('out').textContent=String(d.q);})">Load</button>
                <button id="push-btn" type="button" onclick="history.pushState({},'','/pushed')">Push</button>
                <output id="out" role="status" class="pill active" data-testid="status-out" title="Status output">idle</output>
                <img alt="Logo" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" width="8" height="8" />
                <ul id="list"><li class="item first">One</li><li class="item second">Two</li></ul>
              </main>
            </body>
          </html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      return new globalThis.Response("not found", { status: 404 });
    },
  });
  serverUrl = `http://127.0.0.1:${testServer.port}`;
});

afterAll(() => {
  testServer.stop(true);
});

describe("expect matchers, poll, soft, and toPass", () => {
  bunTest("covers sync, negated, promise, poll, soft, and error branches", async () => {
    setDefaultExpectTimeout(300);
    pwExpect(42).toBe(42);
    pwExpect(42).not.toBe(7);
    pwExpect({ a: [1, { b: "x" }], d: new Date(1000), r: /a/i }).toEqual({
      a: [1, { b: "x" }],
      d: new Date(1000),
      r: /a/i,
    });
    pwExpect({ a: 1 }).not.toEqual({ a: 2 });
    pwExpect({ a: 1 }).not.toEqual({ b: 1 });
    pwExpect([1]).not.toEqual([1, 2]);
    pwExpect({ a: 1 }).toStrictEqual({ a: 1 });
    pwExpect("hello").toBeTruthy();
    pwExpect(0).toBeFalsy();
    pwExpect(null).toBeNull();
    pwExpect("x").toBeDefined();
    pwExpect(undefined).toBeUndefined();
    pwExpect(10).toBeGreaterThan(5);
    pwExpect(10).toBeGreaterThanOrEqual(10);
    pwExpect(3).toBeLessThan(5);
    pwExpect(5).toBeLessThanOrEqual(5);
    pwExpect([1, 2, 3]).toHaveLength(3);
    pwExpect({ nested: { key: "val" } }).toHaveProperty("nested.key", "val");
    pwExpect({ nested: { key: "val" } }).not.toHaveProperty("nested.missing");
    pwExpect("playweft").toContain("weft");
    pwExpect(["a", "b"]).toContain("b");
    pwExpect(new Set(["z"])).toContain("z");
    pwExpect("hello world").toMatch(/world$/);
    pwExpect("hello world").toMatch("world");
    pwExpect(() => {
      throw new Error("boom 500");
    }).toThrow("boom 500");
    pwExpect(() => {
      throw new Error("boom 500");
    }).toThrow(/500$/);
    pwExpect(() => {
      throw new Error("any");
    }).toThrow();

    bunExpect(() => pwExpect(1, "custom").toBe(2)).toThrow(/custom/);

    await pwExpect(Promise.resolve("ok")).resolves.toBe("ok");
    await pwExpect(Promise.reject(new Error("500 /api/usage"))).rejects.toThrow("500 /api/usage");
    await pwExpect(Promise.reject(new Error("500 /api/usage"))).rejects.toThrow(/500/);

    let counter = 0;
    await pwExpect
      .poll(() => {
        counter += 1;
        return counter;
      })
      .toBeGreaterThanOrEqual(2);

    let passTries = 0;
    await pwExpect(async () => {
      passTries += 1;
      if (passTries < 2) throw new Error("not yet");
    }).toPass({ intervals: [5] });

    const softRes = await withSoftErrorCollector(async () => {
      pwExpect.soft(1, "first soft").toBe(2);
      pwExpect.soft("ok").toBe("ok");
    });
    bunExpect(softRes.softErrors.length).toBe(1);

    const dummyOwner: any = {
      port: {},
      slotId: 1,
      slotGen: 1,
      defaultActionTimeoutMs: 100,
      defaultExpectTimeoutMs: 100,
    };
    const loc = new Locator(dummyOwner, [{ kind: "css", selector: "div" }]);
    bunExpect(() => pwExpect(loc).toContainClass(/abc/ as any)).toThrow(TypeError);

    // Circular object deepEqual + error branches
    const cycA: any = { k: 1n };
    cycA.self = cycA;
    const cycB: any = { k: 1n };
    cycB.self = cycB;
    pwExpect(cycA).toEqual(cycB);
    bunExpect(() => pwExpect(null).toHaveProperty("a")).toThrow(/not an object/);
    bunExpect(() => pwExpect(123 as any).toThrow()).toThrow(/must be a function/);
    bunExpect(() => pwExpect(() => {}).toThrow()).toThrow(/did not/);
    await bunExpect(pwExpect(Promise.resolve(1)).rejects.toBe(1)).rejects.toThrow(/resolved/);
    await bunExpect(pwExpect(Promise.reject(new Error("x"))).rejects.toBe(1)).rejects.toThrow();
    await bunExpect(
      pwExpect.poll(() => 1, { timeout: 30, intervals: [10] }).toBe(2),
    ).rejects.toThrow();
    await bunExpect(
      pwExpect(async () => {
        throw new Error("always");
      }).toPass({ timeout: 30, intervals: [10] }),
    ).rejects.toThrow(/always/);
  });
});

describe("APIRequestContext, Request/Response wrappers, and Route LIFO chain", () => {
  bunTest(
    "supports maxRedirects: 0, redirect following, isolated cookies, and POST/PUT/DELETE",
    async () => {
      const api = new APIRequestContext({
        baseURL: serverUrl,
        extraHTTPHeaders: { "X-Suite": "unit" },
      });

      const raw307 = await api.get("/redirect-307", { maxRedirects: 0 });
      bunExpect(raw307.status()).toBe(307);
      bunExpect(raw307.ok()).toBe(false);
      bunExpect(raw307.url()).toContain("/redirect-307");
      bunExpect(raw307.headers().location).toBe("/dest");
      bunExpect(raw307.headersArray().length).toBeGreaterThan(0);
      bunExpect((await raw307.body()).byteLength).toBe(0);
      await pwExpect(raw307).not.toBeOK();

      const followed = await api.get("/redirect-307", { params: { q: "hi" } });
      await pwExpect(followed).toBeOK();

      const login = await api.post("/login");
      bunExpect((await login.json()).loggedIn).toBe(true);
      const dest = await api.get("/dest", { params: { q: "auth" } });
      const destJson = await dest.json();
      bunExpect(destJson.cookie).toContain("sid=secret_tok");
      bunExpect(destJson.q).toBe("auth");
      bunExpect((await api.storageState()).cookies.length).toBe(1);

      const putRes = await api.put("/echo", { data: { x: 1 }, headers: { "X-Req": "1" } });
      bunExpect((await putRes.json()).method).toBe("PUT");
      const patchRes = await api.patch("/echo", { form: { k: "v" } });
      bunExpect((await patchRes.json()).ct).toContain("application/x-www-form-urlencoded");
      bunExpect((await api.delete("/echo", { data: "raw" })).status()).toBe(200);
      bunExpect((await api.head("/dest")).status()).toBe(200);
      await bunExpect(api.get("/fail-500", { failOnStatusCode: true })).rejects.toThrow(/500/);
      await followed.dispose();
      await api.dispose();
    },
  );

  bunTest(
    "formats Locator step previews, handles destroyed-context fallbacks, and evaluates asymmetric Map/Set/negated matchers",
    async () => {
      let destroyNext = false;
      const fakeOwner: any = {
        slotId: 1,
        slotGen: 1,
        defaultActionTimeoutMs: 500,
        defaultExpectTimeoutMs: 500,
        page: () => fakeOwner,
        resolveElementFrames: async () => ({ ownerFrame: null, contentFrame: null }),
        port: {
          requestJson: async (spec: any) => {
            if (destroyNext) {
              throw new Error("Execution context was destroyed");
            }
            if (spec.body?.pwFn === "count") {
              return { targetSeq: 1, value: { result: { value: 2 } } };
            }
            if (spec.body?.pwFn === "queryAll") {
              return { targetSeq: 1, value: { result: { objectId: "arr-1" } } };
            }
            if (spec.body?.method === "Runtime.getProperties") {
              return {
                targetSeq: 1,
                value: {
                  result: [
                    { name: "1", value: { objectId: "el-1" } },
                    { name: "0", value: { objectId: "el-0" } },
                    { name: "length", value: {} },
                  ],
                },
              };
            }
            if (spec.body?.pwFn === "queryProp") {
              return { targetSeq: 1, value: { result: { value: false } } };
            }
            if (spec.body?.pwFn === "evalAssertion") {
              return { targetSeq: 1, value: { pass: false, message: "not matched" } };
            }
            return { targetSeq: 1, value: { ok: true } };
          },
        },
      };

      const root = new Locator(fakeOwner, []);
      const richRole = root.getByRole("button", {
        name: "Save",
        exact: true,
        level: 2,
        checked: "mixed",
        disabled: false,
        expanded: true,
        selected: false,
        pressed: "mixed",
        includeHidden: true,
      });
      bunExpect(richRole.toString()).toContain("getByRole('button'");
      bunExpect(richRole.page()).toBe(fakeOwner);

      const regexRole = root.getByRole("heading", { name: /welcome/i });
      bunExpect(regexRole.toString()).toContain("/welcome/i");
      bunExpect(root.getByText("hi", { exact: true }).toString()).toBe(
        "getByText('hi', { exact: true })",
      );
      bunExpect(root.getByText(/hi/i).toString()).toBe("getByText(/hi/i)");
      bunExpect(root.getByLabel("Email", { exact: true }).toString()).toBe(
        "getByLabel('Email', { exact: true })",
      );
      bunExpect(root.getByLabel(/mail/i).toString()).toBe("getByLabel(/mail/i)");
      bunExpect(root.getByPlaceholder("Search", { exact: true }).toString()).toContain(
        "getByPlaceholder('Search', { exact: true })",
      );
      bunExpect(root.getByAltText(/logo/i).toString()).toBe("getByAltText(/logo/i)");
      bunExpect(root.getByTitle("Info", { exact: true }).toString()).toBe(
        "getByTitle('Info', { exact: true })",
      );
      bunExpect(root.getByTestId("card").toString()).toBe("getByTestId('card')");

      const composed = root
        .locator("section")
        .locator(root.locator("xpath=//span"))
        .filter({ hasText: "ok" })
        .and(root.locator(".a"))
        .or(root.locator(".b"))
        .first()
        .last()
        .nth(2);
      bunExpect(composed.toString()).toContain("nth(2)");
      const described = composed.describe("custom-card");
      bunExpect(described.description()).toBe("custom-card");
      bunExpect(described.toString()).toBe("custom-card");

      const allLocs = await root.locator("li").all();
      bunExpect(allLocs.length).toBe(2);
      const handles = await root.locator("li").elementHandles();
      bunExpect(handles.map((h) => h.objectId)).toEqual(["el-0", "el-1"]);
      bunExpect(await handles[0]!.contentFrame()).toBeNull();
      bunExpect(await root.locator("li").isHidden()).toBe(true);

      destroyNext = true;
      bunExpect(await root.locator("li").count()).toBe(0);
      bunExpect(await root.locator("li").isVisible()).toBe(false);
      destroyNext = false;

      await pwExpect(root.locator("li")).toBeVisible({ visible: false });
      await pwExpect(root.locator("li")).toBeEnabled({ enabled: false });
      await pwExpect(root.locator("li")).toBeEditable({ editable: false });
      await bunExpect(
        pwExpect(root.locator("li")).toBeChecked({ checked: true, indeterminate: true }),
      ).rejects.toThrow(/indeterminate and checked/);

      pwExpect(new Map([["k", { n: 3 }]])).toEqual(new Map([["k", { n: pwExpect.any(Number) }]]));
      pwExpect(new Map([["k", 1]])).not.toEqual(new Map([["other", pwExpect.any(Number)]]));
      pwExpect(new Set(["alpha", "beta"])).toEqual(
        new Set([pwExpect.stringContaining("alp"), "beta"]),
      );
      pwExpect(new Set(["alpha"])).not.toEqual(new Set([pwExpect.stringContaining("zzz")]));
      const sparse = new Array<number>(3);
      sparse[0] = 1;
      sparse[2] = 3;
      pwExpect(sparse).not.toStrictEqual([1, pwExpect.anything(), 3]);
    },
  );

  bunTest(
    "executes Route handlers in LIFO order with fallback, continue, fulfill, and abort",
    async () => {
      const decisions: any[] = [];
      const fakePort: any = {
        requestJson: async (spec: any) => {
          decisions.push(spec.body);
          return { targetSeq: 1, value: { ok: true } };
        },
      };

      const req = new Request({
        networkId: "n1",
        url: `${serverUrl}/api/items`,
        method: "POST",
        headers: { "X-Custom": "1" },
        postData: JSON.stringify({ id: 9 }),
        resourceType: "Fetch",
      });
      bunExpect(req.postData()).toContain('"id":9');
      bunExpect(req.resourceType()).toBe("fetch");
      bunExpect(req.headers()["x-custom"]).toBe("1");
      bunExpect(req.postDataJSON()).toEqual({ id: 9 });
      bunExpect(req.failure()).toBeNull();
      req._setFailure("net::ERR_ABORTED");
      bunExpect(req.failure()?.errorText).toBe("net::ERR_ABORTED");

      const resp = new Response({
        networkId: "n1",
        url: req.url(),
        status: 201,
        headers: { "Content-Type": "application/json" },
        request: req,
        bodyFetcher: async () => new TextEncoder().encode('{"ok":true}'),
      });
      bunExpect(resp.url()).toBe(req.url());
      bunExpect(resp.ok()).toBe(true);
      bunExpect(resp.request()).toBe(req);
      bunExpect(resp.headers()["content-type"]).toBe("application/json");
      bunExpect(resp.headersArray().length).toBe(1);
      bunExpect(await resp.json()).toEqual({ ok: true });

      const trace: string[] = [];
      const routes: RegisteredRoute[] = [
        {
          matcher: "**/api/**",
          remainingTimes: null,
          handler: async (r) => {
            trace.push("catch-all");
            await r.fulfill({ status: 200, contentType: "text/plain", body: "plain-ok" });
          },
        },
        {
          matcher: "**/api/items",
          remainingTimes: 1,
          handler: async (r) => {
            trace.push("specific-fallback");
            await r.fallback({ headers: { "x-added": "yes" } });
          },
        },
      ];

      const route1 = new Route(fakePort, 1, 1, 101, req);
      await executeRouteChain(routes, route1, serverUrl);
      bunExpect(trace).toEqual(["specific-fallback", "catch-all"]);
      bunExpect(decisions[0].decision.action).toBe("fulfill");

      const route2 = new Route(fakePort, 1, 1, 102, req);
      const fetched = await route2.fetch({ url: `${serverUrl}/dest` });
      bunExpect(fetched.status()).toBe(200);
      await route2.continue({ method: "POST", postData: "abc" });
      bunExpect(decisions[1].decision.action).toBe("continue");

      const route3 = new Route(fakePort, 1, 1, 103, req);
      await route3.abort("aborted");
      bunExpect(decisions[2].decision.action).toBe("abort");
    },
  );
});

describe("Locator AST, fixture parser, dual worker caps, and full browser Runner", () => {
  bunTest(
    "parses selector steps, fixture names, and simultaneous global x project worker caps",
    () => {
      bunExpect(parseSelectorToStep("..")).toEqual({ kind: "xpath", expression: ".." });
      bunExpect(parseSelectorToStep("../..")).toEqual({ kind: "xpath", expression: "../.." });
      bunExpect(parseSelectorToStep("../../..")).toEqual({ kind: "xpath", expression: "../../.." });
      bunExpect(parseSelectorToStep("xpath=//div")).toEqual({ kind: "xpath", expression: "//div" });
      bunExpect(parseSelectorToStep("css=.btn")).toEqual({ kind: "css", selector: ".btn" });
      bunExpect(parseSelectorToStep("text=Hello")).toEqual({
        kind: "text",
        text: "Hello",
        exact: false,
      });

      const dummyOwner: any = {
        port: {},
        slotId: 1,
        slotGen: 1,
        defaultActionTimeoutMs: 100,
        defaultExpectTimeoutMs: 100,
      };
      const root = new Locator(dummyOwner, []);
      const chained = root
        .locator(root.locator("div"))
        .getByRole("button", { name: /Save/i, exact: true })
        .filter({
          hasText: "Save",
          hasNotText: /Cancel/,
          has: root.getByTestId("icon"),
          hasNot: root.getByTestId("bad"),
        })
        .and(root.getByTitle(/Save/))
        .or(root.getByPlaceholder(/alt/))
        .or(root.getByAltText(/img/))
        .or(root.getByLabel(/lbl/))
        .first()
        .last()
        .nth(0);
      bunExpect(chained.steps.length).toBe(10);

      bunExpect(
        extractFixtureNames(async ({ page, request: req = null, context }: any) => {
          return [page, req, context];
        }),
      ).toEqual(["page", "request", "context"]);
      bunExpect(extractFixtureNames(() => {})).toEqual([]);

      bunExpect(parseWorkerSetting("50%", 8)).toBe(4);
      bunExpect(parseWorkerSetting("10", 8)).toBe(10);
      bunExpect(parseWorkerSetting(3, 8)).toBe(3);
      bunExpect(parseWorkerSetting("auto", 8)).toBeUndefined();

      const caps1 = resolveDualWorkerCaps(undefined, 1, [{ name: "p", workers: 4 }], 8);
      bunExpect(caps1.globalCap).toBe(1);
      bunExpect(caps1.projectCaps.get(0)).toBe(4);

      const caps2 = resolveDualWorkerCaps(
        8,
        2,
        [
          { name: "dupName", workers: 1 },
          { name: "dupName", workers: 3 },
        ],
        8,
      );
      bunExpect(caps2.globalCap).toBe(8);
      bunExpect(caps2.projectCaps.get(0)).toBe(1);
      bunExpect(caps2.projectCaps.get(1)).toBe(3);

      bunExpect(devices["Desktop Chromium"]!.viewport).toEqual({ width: 1280, height: 720 });
      bunExpect(defineConfig({ timeout: 1234 }).timeout).toBe(1234);
    },
  );

  bunTest(
    "executes comprehensive browser journeys, hooks, serial mode, and 2KiB failure recording",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "pw-runner-unit-"));
      try {
        const playweftEntry = join(import.meta.dir, "../src/index.ts");
        writeFileSync(
          join(dir, "playwright.config.ts"),
          `import { defineConfig, devices } from ${JSON.stringify(playweftEntry)};
         export default defineConfig({
           testDir: ".",
           workers: 2,
           timeout: 15000,
           expect: { timeout: 2500 },
           use: { baseURL: ${JSON.stringify(serverUrl)}, timezoneId: "UTC" },
           projects: [{ name: "chromium", workers: 2, use: { ...devices["Desktop Chromium"] } }],
         });`,
        );
        writeFileSync(
          join(dir, "comprehensive.spec.ts"),
          `import { test as base, expect } from ${JSON.stringify(playweftEntry)};
         const test = base.extend<{ greeting: string }>({
           greeting: async ({}, use) => { await use("loaded"); },
         });

         let hooksLog: string[] = [];
         test.beforeAll(() => { hooksLog.push("beforeAll"); });
         test.afterAll(() => { hooksLog.push("afterAll"); });
         test.beforeEach(() => { hooksLog.push("beforeEach"); });
         test.afterEach(() => { hooksLog.push("afterEach"); });
         test.use({ colorScheme: "dark" });

         test.describe.serial("serial flow", () => {
           test("full Page, BrowserContext, Locator, Handle, and Expect matrix", async ({ page, context, request, greeting }) => {
             test.slow();
             test.setTimeout(20000);
             expect(test.info().project.name).toBe("chromium");
             expect(greeting).toBe("loaded");

             const r307 = await request.get("/redirect-307", { maxRedirects: 0 });
             expect(r307.status()).toBe(307);

             await page.request.post("/login");
             const bridged = await page.request.get("/dest?q=bridged");
             expect((await bridged.json()).cookie).toContain("sid=secret_tok");

             await context.addCookies([{ name: "c1", value: "v1", url: ${JSON.stringify(serverUrl)} }]);
             expect((await context.cookies()).some((c) => c.name === "c1")).toBe(true);
             await context.addInitScript(() => { (window as any).__initRan = true; });
             await page.emulateMedia({ colorScheme: "dark" });
             await page.setExtraHTTPHeaders({ "x-test-hdr": "1" });
             await page.setViewportSize({ width: 1024, height: 768 });
             expect(page.viewportSize()).toEqual({ width: 1024, height: 768 });
             expect(context.pages().length).toBe(1);

             await page.clock.setFixedTime(new Date("2026-09-15T12:00:00Z"));
             await page.clock.setFixedTime("2026-09-15T12:00:01Z");
             await page.clock.setFixedTime(1789473602000);
             await page.clock.fastForward(1000);
             await page.clock.runFor("500");

             const seenEvents: string[] = [];
             const onceFn = () => seenEvents.push("once-req");
             page.once("request", onceFn);
             page.on("response", () => seenEvents.push("resp"));

             await context.route("**/api/ctx-mock", (r) => r.fulfill({ json: { ctx: true } }));
             await context.unroute("**/api/ctx-mock");
             await page.route("**/api/temp", (r) => r.fulfill({ json: { temp: 1 } }));
             await page.unroute("**/api/temp");

             const resp = await page.goto("/app");
             expect(resp?.status()).toBe(200);

             // Regression test: reading response.json() inside page.on("response") before body stream completes
             let streamedPayload: any = null;
             const streamDone = new Promise<void>((resolveStream, rejectStream) => {
               const onStreamResp = async (r: any) => {
                 if (!r.url().includes("/stream-json")) return;
                 page.off("response", onStreamResp);
                 try {
                   streamedPayload = await r.json();
                   resolveStream();
                 } catch (e) {
                   rejectStream(e);
                 }
               };
               page.on("response", onStreamResp);
             });
             await page.evaluate(() => fetch("/stream-json").then((r) => r.text()));
             await streamDone;
             expect(streamedPayload).toEqual({ streamed: true });

             await page.route("**/api/live-mock", async (route) => {
               await route.fulfill({ status: 200, json: { liveMock: 99 } });
             });
             const liveMockWait = page.waitForResponse("**/api/live-mock");
             const liveData = await page.evaluate(async () => {
               const r = await fetch("/api/live-mock", { method: "POST", body: "hi" });
               return await r.json();
             });
             expect(liveData).toEqual({ liveMock: 99 });
             expect(await (await liveMockWait).json()).toEqual({ liveMock: 99 });
             await page.unrouteAll({ behavior: "wait" });
             expect(await page.evaluate(() => (window as any).__initRan)).toBe(true);
             expect((await page.content()).includes("Dashboard")).toBe(true);
             await expect(page).toHaveTitle("Playweft Unit App - Dashboard");
             await expect(page.getByText("Dashboard")).toBeVisible();
             await expect(page).toHaveURL(/\\/app$/);

             // Locator queries & matchers
             const inp = page.getByLabel("Username");
             await inp.scrollIntoViewIfNeeded();
             await inp.focus();
             await expect(inp).toBeFocused();
             await expect(inp).toBeEditable();
             await expect(inp).toBeEnabled();
             await expect(inp).toBeInViewport();
             await inp.blur();
             await inp.clear();
             await expect(inp).toHaveValue("");
             await inp.fill("nocoo");
             expect(await inp.inputValue()).toBe("nocoo");
             await inp.press("Backspace");
             await inp.type("o");
             expect(await inp.inputValue()).toBe("nocoo");

             const chk = page.locator("#chk");
             expect(await chk.isChecked()).toBe(false);
             await chk.check();
             await expect(chk).toBeChecked();
             await chk.uncheck();
             await expect(chk).toBeChecked({ checked: false });

             const sel = page.locator("#sel");
             expect(await sel.selectOption("b")).toEqual(["b"]);

             await expect(page.locator("#dis-btn")).toBeDisabled();
             expect(await page.locator("#dis-btn").isDisabled()).toBe(true);
             expect(await page.locator("#dis-btn").isEnabled()).toBe(false);
             expect(await inp.isEditable()).toBe(true);
             expect(await inp.isVisible()).toBe(true);
             expect(await inp.boundingBox()).not.toBeNull();

             const out = page.getByTestId("status-out");
             expect(await out.textContent()).toBe("idle");
             expect(await out.innerText()).toBe("idle");
             expect(await out.getAttribute("role")).toBe("status");
             await expect(out).toHaveAttribute("role", "status");
             await expect(out).toHaveClass("pill active");
             await expect(out).toContainClass("pill");
             await expect(out).toHaveCSS("display", /inline|block/);
             await expect(page.getByTitle("Status output")).toBeVisible();
             await expect(page.getByAltText("Logo")).toBeVisible();
             await expect(page.locator("main")).toMatchAriaSnapshot("- heading");

             await expect(page.locator("#list li")).toContainClass(["item first", "second"]);
             await expect(page.locator("#list li")).toHaveClass([/first/, /second/]);
             await expect(page.locator("#missing-ghost")).toBeHidden();
             expect(await page.locator("#list li").evaluateAll((els) => els.length)).toBe(2);
             expect(await page.locator("#list li").first().evaluate((el) => el.tagName)).toBe("LI");

             const consoleWait = page.waitForEvent("console", (m: any) => m.text().includes("hi-con"));
             const pageErrWait = page.waitForEvent("pageerror", { timeout: 2000 });
             await page.evaluate(() => {
               console.log("hi-con");
               setTimeout(() => { throw new Error("uncaught-boom"); }, 5);
             });
             expect((await consoleWait).type()).toBe("log");
             expect((await pageErrWait).message).toContain("uncaught-boom");

             expect(await page.locator("#list li").allTextContents()).toEqual(["One", "Two"]);
             expect((await page.locator("#list li").allInnerTexts()).length).toBe(2);
             expect((await page.locator("#list li").all()).length).toBe(2);
             await expect(page.locator("#list li")).toHaveCount(2);
             await expect(page.locator("#list li")).toHaveText(["One", "Two"]);
             await expect(page.locator("#list li")).toContainText(["One", "Two"]);

             await page.locator("#dbl").hover();
             await page.locator("#dbl").dblclick();
             await expect(page.locator("#dbl")).toHaveAttribute("data-dbl", "yes");
             await page.locator("#dbl").dispatchEvent("custom-ev");

             // ElementHandle + JSHandle
             const jsH = await page.evaluateHandle(() => ({ k: 7 }));
             expect(jsH.asElement()).toBeNull();
             expect(await jsH.jsonValue()).toEqual({ k: 7 });
             await jsH.dispose();

             const elHandles = await page.locator("#list li").elementHandles();
             expect(elHandles.length).toBe(2);
             expect(elHandles[0]!.asElement()).toBe(elHandles[0]!);
             expect((await elHandles[0]!.ownerFrame())?.page()).toBe(page);
             expect(await elHandles[0]!.contentFrame()).toBeNull();
             expect(await elHandles[0]!.isVisible()).toBe(true);
             expect(await elHandles[0]!.evaluate((el) => el.textContent)).toBe("One");
             for (const h of elHandles) await h.dispose();

             // Verify evaluateHandle DOM subtype -> ElementHandle + iframe contentFrame() evaluation (P2-06)
             await page.evaluate(() => {
               const ifr = document.createElement("iframe");
               ifr.id = "child-ifr";
               ifr.srcdoc = "<!doctype html><html><body><span id='inside'>ChildFrameOK</span></body></html>";
               document.body.appendChild(ifr);
             });
             await page.waitForFunction(() => {
               const ifr = document.getElementById("child-ifr") as HTMLIFrameElement | null;
               return Boolean(ifr?.contentDocument?.getElementById("inside"));
             });
             const ifrHandle = await page.evaluateHandle(() => document.getElementById("child-ifr")!);
             const ifrEl = ifrHandle.asElement();
             expect(ifrEl).not.toBeNull();
             const childFrame = await ifrEl!.contentFrame();
             expect(childFrame).not.toBeNull();
             expect(await childFrame!.evaluate(() => document.getElementById("inside")!.textContent)).toBe("ChildFrameOK");
             await ifrHandle.dispose();

             // Keyboard, Mouse, network waiters, SPA history
             await page.mouse.move(10, 10);
             await page.mouse.click(10, 10);
             await page.keyboard.type("x");
             await page.keyboard.press("Escape");

             const reqP = page.waitForRequest((r) => r.url().includes("/dest?q=clicked"));
             const resP = page.waitForResponse("/dest?q=clicked");
             await test.step("trigger fetch", async () => {
               await page.getByRole("button", { name: "Load" }).click();
             });
             expect((await reqP).url()).toContain("q=clicked");
             expect((await resP).status()).toBe(200);
             await expect(out).toHaveText("clicked");

             await page.locator("#push-btn").click();
             await page.waitForURL(/\\/pushed$/);
             await page.goBack();
             await page.waitForURL(/\\/app$/);
             await page.goForward();
             await page.waitForURL(/\\/pushed$/);
             await page.goBack();
             await page.waitForFunction(() => document.title.includes("Unit"));
             await page.waitForLoadState("load");
             await page.waitForTimeout(5);
             expect((await page.screenshot()).byteLength).toBeGreaterThan(50);

             await page.setContent("<h2>Inline</h2>");
             await expect(page.locator("h2")).toHaveText("Inline");
             await page.reload();

             await context.setOffline(false);
             await context.clearCookies();
             expect((await page.consoleMessages()).length).toBeGreaterThanOrEqual(0);
             expect((await page.pageErrors()).length).toBe(1);
           });

           test("runtime skip signal", async () => {
             test.skip(true, "dynamic skip");
           });

           test.fixme("static fixme case", async () => {});
         });

         let retryAttempt = 0;
         test.describe.parallel("parallel locked & flaky suite", () => {
           test("locked parallel case", { lock: "shared-resource", tag: "@smoke" }, async ({ page }) => {
             await page.goto("/app");
             expect(page.isClosed()).toBe(false);
             expect(page.url()).toContain("/app");
           });

           test("flaky case passes on retry", async () => {
             retryAttempt += 1;
             if (retryAttempt === 1) {
               throw new Error("transient first attempt");
             }
           });
         });`,
        );

        bunExpect(findConfigFile(dir)).toContain("playwright.config.ts");
        bunExpect(discoverSpecFiles(dir, [], { index: 1, total: 2 }).length).toBe(1);

        const listSummary = await runPlayweftSuite({ cwd: dir, listOnly: true });
        bunExpect(listSummary.runId).toBe("list_only");

        const runSummary = await runPlayweftSuite({ cwd: dir, workers: 2, retries: 1 });
        bunExpect(runSummary.passed).toBe(3);
        bunExpect(runSummary.flaky).toBe(1);
        bunExpect(runSummary.skipped).toBe(2);
        bunExpect(runSummary.failed).toBe(0);
        bunExpect(runSummary.failureFramesPath).toBeNull();

        // Also verify failure path writes bounded <= 2,048 B diagnostic frame!
        const failDir = mkdtempSync(join(tmpdir(), "pw-runner-fail-"));
        try {
          writeFileSync(
            join(failDir, "playwright.config.ts"),
            `import { defineConfig } from ${JSON.stringify(playweftEntry)};
           export default defineConfig({ testDir: ".", expect: { timeout: 120 }, use: { baseURL: ${JSON.stringify(serverUrl)} } });`,
          );
          writeFileSync(
            join(failDir, "fail.spec.ts"),
            `import { test, expect } from ${JSON.stringify(playweftEntry)};
           test("deliberate failure emits <= 2048B diagnostic frame", async ({ page }) => {
             await page.goto("/app");
             await expect(page.locator("#missing-node")).toBeVisible();
           });`,
          );
          const failSummary = await runPlayweftSuite({ cwd: failDir, workers: 1 });
          bunExpect(failSummary.failed).toBe(1);
          bunExpect(failSummary.failureFramesPath).not.toBeNull();
          bunExpect(existsSync(failSummary.failureFramesPath!)).toBe(true);
          const line = readFileSync(failSummary.failureFramesPath!, "utf8");
          bunExpect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(2048);
          const parsed = JSON.parse(line);
          bunExpect(parsed.status).toBe("failed");
          bunExpect(parsed.untrusted_evidence.aria_snapshot.state).toBe("captured");
        } finally {
          rmSync(failDir, { recursive: true, force: true });
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    25_000,
  );
});
