import { afterAll, beforeAll, describe, expect as bunExpect, test as bunTest } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect as pwExpect } from "../src/expect.ts";
import { NativeEngine } from "../src/ffi-client.ts";
import { MICROKERNEL_SOURCE } from "../src/injected-microkernel.ts";
import { APIRequestContext, CookieJar } from "../src/network.ts";
import { normalizeTimeoutRaw, Opcode, TIMEOUT_DISABLED, TIMEOUT_INHERIT } from "../src/protocol.ts";
import { runPlayweftSuite } from "../src/runner.ts";

let serverA: ReturnType<typeof Bun.serve>;
let serverB: ReturnType<typeof Bun.serve>;
let originA = "";
let originB = "";
const seenOnB: Array<{ auth: string | null; proxyAuth: string | null; cookie: string | null }> = [];

beforeAll(() => {
  serverB = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/cross-land") {
        seenOnB.push({
          auth: req.headers.get("authorization"),
          proxyAuth: req.headers.get("proxy-authorization"),
          cookie: req.headers.get("cookie"),
        });
        return Response.json({ ok: true, origin: "B" });
      }
      return new Response("ok");
    },
  });
  originB = `http://127.0.0.1:${serverB.port}`;

  serverA = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/cross-redirect") {
        return new Response(null, {
          status: 302,
          headers: {
            location: `${originB}/cross-land`,
            "set-cookie": "a_only=secretA; Path=/; HttpOnly",
          },
        });
      }
      if (u.pathname === "/hop1") {
        return new Response(null, {
          status: 302,
          headers: { location: "/hop2" },
        });
      }
      if (u.pathname === "/hop2") {
        return new Response("<!doctype html><html><body><h1>Landed Hop 2</h1></body></html>", {
          headers: { "content-type": "text/html" },
        });
      }
      if (u.pathname === "/iso") {
        return new Response(
          `<!doctype html><html><body>
            <div id="non-edit">static div</div>
            <button id="dup-1" class="dup">Save</button>
            <button id="dup-2" class="dup">Save</button>
            <button id="aria-dis" aria-disabled="true">AriaDisabled</button>
          </body></html>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      return new Response("not found", { status: 404 });
    },
  });
  // Use `localhost` for originA and `127.0.0.1` for originB so they are cross-host AND cross-origin!
  originA = `http://localhost:${serverA.port}`;
});

afterAll(() => {
  serverA.stop(true);
  serverB.stop(true);
});

describe("Round 1 Review Regressions (P0-01..P1-18)", () => {
  bunTest(
    "P1-07 & P1-14: sub-ms timeouts round up, .not.toPass() fails on passing callback, and Set/Map deepEquals is exact",
    async () => {
      bunExpect(normalizeTimeoutRaw(undefined)).toBe(TIMEOUT_INHERIT);
      bunExpect(normalizeTimeoutRaw(0)).toBe(TIMEOUT_DISABLED);
      bunExpect(normalizeTimeoutRaw(0.2)).toBe(1);
      bunExpect(() => normalizeTimeoutRaw(-5)).toThrow(RangeError);

      // P1-14 mandatory regressions from review report:
      await bunExpect(pwExpect(async () => {}).not.toPass({ timeout: 100 })).rejects.toThrow(
        /not to pass/,
      );
      await pwExpect(async () => {
        throw new Error("expected failure");
      }).not.toPass({ timeout: 100 });

      bunExpect(() => pwExpect(new Set([1])).toEqual(new Set([2]))).toThrow();
      pwExpect(new Set([1, 2])).toEqual(new Set([2, 1]));
      bunExpect(() => pwExpect(new Map([["a", 1]])).toEqual(new Map([["a", 2]]))).toThrow();
      pwExpect({ a: 1, b: undefined }).toEqual({ a: 1 });
      bunExpect(() => pwExpect({ a: 1, b: undefined }).toStrictEqual({ a: 1 })).toThrow();
    },
  );

  bunTest(
    "P0-03: RFC 6265 CookieJar enforces hostOnly, path boundaries, Secure, Max-Age<=0, and strips credentials on cross-origin redirect",
    async () => {
      const jar = new CookieJar();
      const base = new URL("http://app.example.com/admin/panel");

      // Host-only cookie must NOT leak to sub.app.example.com or example.com
      jar.applySetCookies(base, [
        "host_tok=h1; Path=/admin",
        "dom_tok=d1; Domain=example.com; Path=/",
        "sec_tok=s1; Secure; Path=/", // rejected over http:
        "evil_tok=e1; Domain=other.org; Path=/", // rejected cross-domain
      ]);

      bunExpect(jar.getCookieHeader(new URL("http://app.example.com/admin"))).toBe(
        "host_tok=h1; dom_tok=d1",
      );
      // `/administrator` MUST NOT match `Path=/admin`!
      bunExpect(jar.getCookieHeader(new URL("http://app.example.com/administrator"))).toBe(
        "dom_tok=d1",
      );
      // Subdomain sees `Domain=example.com` but NOT host-only `host_tok`!
      bunExpect(jar.getCookieHeader(new URL("http://sub.app.example.com/admin"))).toBe(
        "dom_tok=d1",
      );

      // Secure cookie accepted over https: and withheld over http:
      jar.applySetCookies(new URL("https://app.example.com/"), ["sec_tok=s2; Secure; Path=/"]);
      bunExpect(jar.getCookieHeader(new URL("https://app.example.com/"))).toContain("sec_tok=s2");
      bunExpect(jar.getCookieHeader(new URL("http://app.example.com/"))).not.toContain(
        "sec_tok=s2",
      );

      // Max-Age=0 deletes existing cookie immediately
      jar.applySetCookies(base, ["host_tok=deleted; Path=/admin; Max-Age=0"]);
      bunExpect(jar.getCookieHeader(new URL("http://app.example.com/admin"))).toBe("dom_tok=d1");

      // Cross-origin 302 redirect strips Authorization, Proxy-Authorization, and Cookie!
      seenOnB.length = 0;
      const api = new APIRequestContext({
        baseURL: originA,
        extraHTTPHeaders: {
          Authorization: "Bearer top_secret_a",
          "Proxy-Authorization": "Basic proxy_secret",
        },
      });
      const res = await api.get("/cross-redirect", {
        headers: { Cookie: "manual=1" },
      });
      bunExpect(res.status()).toBe(200);
      bunExpect(seenOnB.length).toBe(1);
      bunExpect(seenOnB[0]!).toEqual({
        auth: null,
        proxyAuth: null,
        cookie: null,
      });
      await api.dispose();
    },
  );

  bunTest(
    "P1-07, P1-08, P1-10, P1-17, P1-18, P2-05, P2-06: backpressure deadline & cancel, socket fallback, watchdog webServer unwind, project dependencies, waiter close rejection, and Frame APIs",
    async () => {
      // 1. CookieJar additional RFC 6265 branches (SameSite, Expires, IP literals)
      const jar = new CookieJar();
      const futureStr = new Date(Date.now() + 60_000).toUTCString();
      const pastStr = new Date(Date.now() - 60_000).toUTCString();
      jar.applySetCookies(new URL("https://127.0.0.1/path/sub"), [
        `s_strict=1; SameSite=Strict; Expires=${futureStr}`,
        `s_lax=2; SameSite=Lax`,
        `s_none=3; SameSite=None; Secure`,
        `ip_dom=4; Domain=127.0.0.1`,
      ]);
      bunExpect(jar.getCookieHeader(new URL("https://127.0.0.1/path/x"))).toContain("s_strict=1");
      bunExpect(jar.allCookies().length).toBe(4);
      jar.applySetCookies(new URL("https://127.0.0.1/path/sub"), [
        `s_strict=gone; Expires=${pastStr}`,
      ]);
      jar.clear();
      bunExpect(jar.allCookies().length).toBe(0);

      // 2. P1-07 & P1-08: PortClient backpressure queue flush, local backpressure expiry, cancelRequest, and notifySocket fallback
      const eng = new NativeEngine({
        queue_cap_frames: 1,
        inflight_cap: 1,
        renderer_limit: 1,
        warm_target: 0,
        microkernel_source: MICROKERNEL_SOURCE,
        lazy_browser: true,
      });
      try {
        const port = eng.openPort();
        const internalSock = (port as any).notifySocket;
        if (internalSock) {
          internalSock.emit("close");
        }

        const lease = await port.requestJson<{ slotId: number; slotGen: number }>({
          opcode: Opcode.OpCtxLease,
          timeoutMs: 10_000,
          body: {},
        });

        const slowHold = port.requestJson({
          opcode: Opcode.OpEval,
          subcode: 1,
          slotId: lease.value.slotId,
          slotGen: lease.value.slotGen,
          timeoutMs: 5_000,
          body: { expression: "new Promise((r) => setTimeout(() => r('held'), 120))" },
        });

        const expiredQueued = port.requestJson({
          opcode: Opcode.OpEval,
          subcode: 1,
          slotId: lease.value.slotId,
          slotGen: lease.value.slotGen,
          timeoutMs: 15,
          body: { expression: "1 + 1" },
        });

        const flushedQueued = port.requestJson<{ result?: { value?: number } }>({
          opcode: Opcode.OpEval,
          subcode: 1,
          slotId: lease.value.slotId,
          slotGen: lease.value.slotGen,
          timeoutMs: 5_000,
          body: { expression: "40 + 2" },
        });

        await bunExpect(expiredQueued).rejects.toThrow(/timed out/);
        await slowHold;
        const flushedRes = await flushedQueued;
        bunExpect(flushedRes.value.result?.value).toBe(42);

        const toCancel = port.requestJson({
          opcode: Opcode.OpEval,
          subcode: 1,
          slotId: lease.value.slotId,
          slotGen: lease.value.slotGen,
          timeoutMs: 5_000,
          body: { expression: "new Promise((r) => setTimeout(() => r('never'), 4000))" },
        });
        await Bun.sleep(15);
        const activeReqIds = [...((port as any).pending.keys() as Iterable<number>)];
        for (const rid of activeReqIds) {
          port.cancelRequest(rid);
        }
        await bunExpect(toCancel).rejects.toThrow(/cancelled/i);

        await port.requestJson({
          opcode: Opcode.OpCtxRelease,
          slotId: lease.value.slotId,
          slotGen: lease.value.slotGen,
        });
        port.close();
      } finally {
        eng.shutdown();
      }

      // 3. P1-17: Production startManagedWebServers via playweft-watchdog unwinds partial multi-server startup AND kills grandchildren!
      const wsFailDir = mkdtempSync(join(tmpdir(), "pw-ws-unwind-"));
      const pidFile = join(wsFailDir, "grandchild.pid");
      const playweftEntry = join(import.meta.dir, "../src/index.ts");
      try {
        writeFileSync(
          join(wsFailDir, "playwright.config.ts"),
          `import { defineConfig } from ${JSON.stringify(playweftEntry)};
           export default defineConfig({
             testDir: ".",
             webServer: [
               {
                 command: ${JSON.stringify(`sh -c 'sleep 30' & echo $! > ${JSON.stringify(pidFile)}; sleep 30`)},
                 url: ${JSON.stringify(`${originA}/iso`)},
                 reuseExistingServer: false,
                 timeout: 3000,
               },
               {
                 command: "sleep 30",
                 url: "http://127.0.0.1:59998/unreachable",
                 reuseExistingServer: false,
                 timeout: 220,
               },
             ],
           });\n`,
        );
        writeFileSync(
          join(wsFailDir, "dummy.spec.ts"),
          `import { test, expect } from ${JSON.stringify(playweftEntry)};
           test("never reached", async () => { expect(1).toBe(1); });\n`,
        );

        await bunExpect(runPlayweftSuite({ cwd: wsFailDir })).rejects.toThrow(
          /readiness timed out/,
        );
        if (existsSync(pidFile)) {
          const gpid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
          if (gpid > 1) {
            let alive = true;
            try {
              process.kill(gpid, 0);
            } catch {
              alive = false;
            }
            bunExpect(alive).toBe(false);
          }
        }
      } finally {
        rmSync(wsFailDir, { recursive: true, force: true });
      }

      // 4. P1-10, P1-18, P2-05, P2-06: Project dependencies, testMatch/testIgnore, watchdog owned webServer success,
      // Frame methods, page.close() waiter rejection, and unhandled route handler exception propagation!
      const projDir = mkdtempSync(join(tmpdir(), "pw-proj-deps-"));
      try {
        const probe = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          fetch: () => new Response("ok"),
        });
        const freePort = probe.port;
        probe.stop(true);

        writeFileSync(
          join(projDir, "playwright.config.ts"),
          `import { defineConfig } from ${JSON.stringify(playweftEntry)};
           export default defineConfig({
             testDir: ".",
             testMatch: "**/*.e2e.ts",
             testIgnore: "**/ignored.e2e.ts",
             webServer: [
               {
                 command: ${JSON.stringify(`bun -e "Bun.serve({ hostname: '127.0.0.1', port: ${freePort}, fetch: () => new Response('<!doctype html><html><head><title>WS Title</title></head><body><iframe id=\\"f\\" srcdoc=\\"<title>ChildT</title><p>BodyC</p>\\"></iframe></body></html>', { headers: { 'content-type': 'text/html' } }) }); await Bun.sleep(30000);"`)},
                 port: ${freePort},
                 reuseExistingServer: false,
                 timeout: 5000,
               },
               {
                 command: "exit 1",
                 url: ${JSON.stringify(`${originA}/iso`)},
                 reuseExistingServer: true,
               },
             ],
             projects: [
               { name: "setup", workers: 1 },
               { name: "app", dependencies: ["setup"], workers: 1 },
             ],
           });\n`,
        );

        writeFileSync(
          join(projDir, "ignored.e2e.ts"),
          `import { test } from ${JSON.stringify(playweftEntry)};
           test("must be ignored", async () => { throw new Error("should not run"); });\n`,
        );

        writeFileSync(
          join(projDir, "flow.e2e.ts"),
          `import { test, expect } from ${JSON.stringify(playweftEntry)};
           const order: string[] = (globalThis as any).__projWaveOrder ?? ((globalThis as any).__projWaveOrder = []);

           test("wave check, Frame methods, and waiter close rejection", async ({ page }) => {
             order.push(test.info().project.name);
             await page.goto("http://127.0.0.1:${freePort}/");
             const mf = page.mainFrame();
             expect(await mf.url()).toContain("${freePort}");
             expect(await mf.title()).toBe("WS Title");
             expect(await mf.content()).toContain("iframe");
             expect(mf.locator("#f")).toBeDefined();

             await page.waitForFunction(() => {
               const f = document.getElementById("f") as HTMLIFrameElement | null;
               return Boolean(f?.contentDocument?.body);
             });
             const fh = await page.evaluateHandle(() => document.getElementById("f")!);
             const cf = await fh.asElement()!.contentFrame();
             expect(await cf.title()).toBe("ChildT");
             expect(await cf.content()).toContain("BodyC");
             expect(() => cf.locator("p")).toThrow(/UnsupportedApiError/);
             await fh.dispose();

             const waitErrPromise = page
               .waitForEvent("console", { timeout: 10000 })
               .then(
                 () => "",
                 (e: any) => String(e?.message ?? e),
               );
             await page.close();
             expect(await waitErrPromise).toContain("TargetClosedError");
           });\n`,
        );

        const depSummary = await runPlayweftSuite({
          cwd: projDir,
          projectsFilter: ["app"],
        });
        bunExpect(depSummary.failed).toBe(0);
        bunExpect(depSummary.passed).toBe(2);
        bunExpect((globalThis as any).__projWaveOrder).toEqual(["setup", "app"]);

        writeFileSync(
          join(projDir, "route-err.e2e.ts"),
          `import { test } from ${JSON.stringify(playweftEntry)};
           test("unhandled route exception fails test", async ({ page }) => {
             await page.route("**/boom-route", () => {
               throw new Error("route handler kaboom");
             });
             await page.goto(${JSON.stringify(`${originA}/iso`)});
             await page.evaluate(() => fetch("/boom-route").catch(() => null));
           });\n`,
        );
        const routeFail = await runPlayweftSuite({
          cwd: projDir,
          fileFilters: ["route-err.e2e.ts"],
          projectsFilter: ["setup"],
        });
        bunExpect(routeFail.failed).toBe(1);
      } finally {
        delete (globalThis as any).__projWaveOrder;
        rmSync(projDir, { recursive: true, force: true });
      }
    },
  );

  bunTest(
    "P0-01, P1-11, P1-12, P1-13, P1-15, P1-16, P2-04: concurrent BrowserContext isolation, strict mode immediate failure, redirect chain, and hook/fixture teardown guarantees",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "pw-r1-reg-"));
      const playweftEntry = join(import.meta.dir, "../src/index.ts");
      const sideEffectFile = join(dir, "hooks-log.json");
      writeFileSync(sideEffectFile, "[]");

      try {
        writeFileSync(
          join(dir, "playwright.config.ts"),
          `import { defineConfig } from ${JSON.stringify(playweftEntry)};
         export default defineConfig({
           testDir: ".",
           workers: 4,
           fullyParallel: true,
           timeout: 8000,
           expect: { timeout: 3000 },
           use: { baseURL: ${JSON.stringify(originA)} },
         });\n`,
        );

        // 1. Concurrent isolation + redirect chain + strict mode immediate fail + non-editable fill error + worker fixture
        writeFileSync(
          join(dir, "isolation-and-actions.spec.ts"),
          `import { test as base, expect } from ${JSON.stringify(playweftEntry)};

         let workerInits = 0;
         const test = base.extend<{ workerStamp: string }>({
           workerStamp: [async ({}, use) => {
             workerInits += 1;
             await use("w_" + workerInits);
           }, { scope: "worker" }],
         });

         for (let i = 1; i <= 6; i++) {
           test("concurrent context isolation #" + i, async ({ page, context, workerStamp }) => {
             expect(workerStamp.startsWith("w_")).toBe(true);
             expect(test.info().title).toBe("concurrent context isolation #" + i);
             await page.goto("/iso");
             expect(await page.evaluate(() => localStorage.getItem("shared_key"))).toBeNull();
             expect(await context.cookies()).toHaveLength(0);
             await page.evaluate((val) => localStorage.setItem("shared_key", val), "case_" + i);
             await context.addCookies([{ name: "iso_cookie", value: "c_" + i, url: ${JSON.stringify(originA)} }]);
             await page.waitForTimeout(25);
             expect(await page.evaluate(() => localStorage.getItem("shared_key"))).toBe("case_" + i);
             const cookies = await context.cookies();
             expect(cookies.map((c) => c.value)).toEqual(["c_" + i]);
           });
         }

         test("strict mode fails immediately without waiting for 3000ms timeout and non-editable fill fails immediately", async ({ page }) => {
           await page.goto("/iso");
           const t0 = performance.now();
           let clickErr = "";
           try {
             await page.locator("button.dup").click({ timeout: 3000 });
           } catch (e: any) {
             clickErr = String(e?.message ?? e);
           }
           expect(clickErr).toContain("StrictModeViolationError");
           expect(performance.now() - t0).toBeLessThan(1000);

           const t1 = performance.now();
           let assertErr = "";
           try {
             await expect(page.locator("button.dup")).toHaveText("Save", { timeout: 3000 });
           } catch (e: any) {
             assertErr = String(e?.message ?? e);
           }
           expect(assertErr).toContain("StrictModeViolationError");
           expect(performance.now() - t1).toBeLessThan(1000);

           let fillErr = "";
           try {
             await page.locator("#non-edit").fill("nope", { timeout: 1000 });
           } catch (e: any) {
             fillErr = String(e?.message ?? e);
           }
           expect(fillErr).toContain("not an <input>");
         });

         test("redirectedFrom / redirectedTo preserves per-hop Request identity and non-HTTP goto returns null", async ({ page }) => {
           const blankResp = await page.goto("about:blank");
           expect(blankResp).toBeNull();

           const seenReqs: any[] = [];
           page.on("request", (r) => seenReqs.push(r));
           const navResp = await page.goto("/hop1");
           expect(navResp?.status()).toBe(200);
           const hop2 = seenReqs.find((r) => r.url().endsWith("/hop2"));
           expect(hop2).toBeDefined();
           expect(hop2.redirectedFrom()?.url()).toContain("/hop1");
           expect(hop2.redirectedFrom()?.redirectedTo()).toBe(hop2);
         });
        `,
        );

        const passSummary = await runPlayweftSuite({ cwd: dir });
        bunExpect(passSummary.failed).toBe(0);
        bunExpect(passSummary.passed).toBe(8);

        // 2. Verify P1-12, P1-13, P1-18, P2-07 failure & teardown semantics (must NOT report false green!)
        const failDir = mkdtempSync(join(tmpdir(), "pw-r1-fail-"));
        try {
          writeFileSync(
            join(failDir, "playwright.config.ts"),
            `import { defineConfig } from ${JSON.stringify(playweftEntry)};
           export default defineConfig({
             testDir: ".",
             workers: 2,
             fullyParallel: true,
             failOnFlakyTests: true,
             retries: 1,
             use: { baseURL: ${JSON.stringify(originA)} },
           });\n`,
          );

          let afterEachRecorded = false;
          (globalThis as any).__r1AfterEachOnFailure = () => {
            afterEachRecorded = true;
          };

          writeFileSync(
            join(failDir, "teardown-and-timeout.spec.ts"),
            `import { test as base, expect } from ${JSON.stringify(playweftEntry)};

           const test = base.extend<{ badTeardown: string; missingUse: string }>({
             badTeardown: async ({}, use) => {
               await use("ok");
               throw new Error("fixture teardown exploded");
             },
             missingUse: async () => {
               // Deliberately returns without calling use()!
             },
           });

           test.afterEach(() => {
             (globalThis as any).__r1AfterEachOnFailure?.();
           });

           test("throwing fixture teardown fails test", { retries: 0 } as any, async ({ badTeardown }) => {
             expect(badTeardown).toBe("ok");
           });

           test("fixture without use() fails test immediately", async ({ missingUse }) => {
             expect(missingUse).toBeDefined();
           });

           test("dynamic setTimeout(60) times out hanging body and still runs afterEach", async () => {
             test.setTimeout(60);
             await new Promise((r) => setTimeout(r, 400));
           });

           let flakyCount = 0;
           test("flaky test under failOnFlakyTests fails and emits flaky_failed diagnostic", async () => {
             flakyCount += 1;
             if (flakyCount === 1) {
               throw new Error("first attempt transient error");
             }
           });
          `,
          );

          const failSummary = await runPlayweftSuite({ cwd: failDir, retries: 1 });
          bunExpect(afterEachRecorded).toBe(true);
          bunExpect(failSummary.failed).toBe(4);
          bunExpect(failSummary.flaky).toBe(1);
          bunExpect(failSummary.failureFramesPath).not.toBeNull();
          bunExpect(failSummary.failureYamlPath).not.toBeNull();
          bunExpect(existsSync(failSummary.failureYamlPath!)).toBe(true);
          const jsonlContent = readFileSync(failSummary.failureFramesPath!, "utf8");
          bunExpect(jsonlContent).toContain('"status":"flaky_failed"');

          // P1-18: Missing explicit config and empty run must fail closed!
          await bunExpect(
            runPlayweftSuite({ cwd: failDir, configPath: "does-not-exist.config.ts" }),
          ).rejects.toThrow(/Config file not found/);
          await bunExpect(
            runPlayweftSuite({ cwd: failDir, grep: /__never_matches_anything__/ }),
          ).rejects.toThrow(/No tests found/);
          const allowedEmpty = await runPlayweftSuite({
            cwd: failDir,
            grep: /__never_matches_anything__/,
            passWithNoTests: true,
          });
          bunExpect(allowedEmpty.failed).toBe(0);
        } finally {
          delete (globalThis as any).__r1AfterEachOnFailure;
          rmSync(failDir, { recursive: true, force: true });
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
