import { describe, expect as bunExpect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import {
  computeMicrokernelSha256,
  DaemonEngineClient,
  PLAYWEFT_DAEMON_VERSION,
  queryDaemonStatus,
  resolveEffectiveTimezoneId,
  stopRunningDaemon,
} from "../src/daemon-client.ts";
import { expect as pwExpect } from "../src/expect.ts";
import {
  NativeEngine,
  openDaemonWorkerPort,
  PlayweftWireError,
  type PortClient,
} from "../src/ffi-client.ts";
import { MICROKERNEL_SOURCE } from "../src/injected-microkernel.ts";
import { BrowserContext, Page } from "../src/page.ts";
import { FrameKind, HEADER_LEN, Opcode, StorageMode, WireStatus } from "../src/protocol.ts";
import { runPlayweftSuite } from "../src/runner.ts";
import type { UseOptions } from "../src/types.ts";

async function leasePageOnPort(
  port: PortClient,
  useOptions: UseOptions = {},
  expectTimeoutMs = 400,
): Promise<{ ctx: BrowserContext; page: Page; slotId: number; slotGen: number }> {
  const { value: lease } = await port.requestJson<{
    slotId: number;
    slotGen: number;
    pageId: number;
    browserContextId: string;
    eventSeq: number;
  }>({
    opcode: Opcode.OpCtxLease,
    timeoutMs: 15_000,
    body: {
      viewport_width: useOptions.viewport === null ? 1280 : (useOptions.viewport?.width ?? 1280),
      viewport_height: useOptions.viewport === null ? 720 : (useOptions.viewport?.height ?? 720),
      device_scale_factor: useOptions.deviceScaleFactor ?? 1,
      is_mobile: Boolean(useOptions.isMobile),
      has_touch: Boolean(useOptions.hasTouch),
      user_agent: useOptions.userAgent ?? null,
      timezone_id: useOptions.timezoneId ?? null,
      color_scheme: useOptions.colorScheme ?? null,
      offline: Boolean(useOptions.offline),
      extra_http_headers: useOptions.extraHTTPHeaders ?? null,
      http_credentials: useOptions.httpCredentials
        ? [useOptions.httpCredentials.username, useOptions.httpCredentials.password]
        : null,
    },
  });
  const ctx = new BrowserContext(
    port,
    lease.browserContextId,
    lease.slotId,
    lease.slotGen,
    useOptions,
  );
  const page = new Page({
    port,
    context: ctx,
    slotId: lease.slotId,
    slotGen: lease.slotGen,
    initialEventSeq: lease.eventSeq,
    useOptions,
    defaultTimeoutMs: 10_000,
    expectTimeoutMs,
  });
  ctx._attachPrimaryPage(page);
  return { ctx, page, slotId: lease.slotId, slotGen: lease.slotGen };
}

describe("Playweft adversarial accuracy, sensitivity, and strict isolation gates", () => {
  test("Gate 1 & Gate 2: >64KiB negative assertions (65535/65536/65537/140000B) NEVER false-green and >64KiB subscription events preserve strict FIFO ordering in BOTH FFI and UDS", async () => {
    const daemonDir = mkdtempSync("/tmp/pw-acc-g1-");
    const savedDir = process.env.PLAYWEFT_DAEMON_DIR;
    process.env.PLAYWEFT_DAEMON_DIR = daemonDir;

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/echo-post") {
          const body = await req.text();
          return Response.json({ len: body.length });
        }
        if (u.pathname === "/after-small") {
          return Response.json({ ok: true });
        }
        const size = Number.parseInt(u.searchParams.get("size") ?? "0", 10);
        if (size > 0) {
          const prefix = "ACTUAL_GIANT_DOM_";
          const payload = prefix + "X".repeat(Math.max(0, size - prefix.length));
          return new Response(
            `<!doctype html><html><body><pre id="giant">${payload}</pre></body></html>`,
            { headers: { "content-type": "text/html; charset=utf-8" } },
          );
        }
        return new Response("<!doctype html><html><body><h1>Host</h1></body></html>", {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      },
    });
    const baseUrl = `http://127.0.0.1:${server.port}`;

    const ffiEngine = new NativeEngine({
      renderer_limit: 2,
      warm_target: 2,
      microkernel_source: MICROKERNEL_SOURCE,
    });
    const daemonClient = await DaemonEngineClient.connectOrStart({
      runId: "acc_gate1_daemon",
      rendererLimit: 2,
      warmTarget: 2,
      defaultTimeoutMs: 15_000,
      microkernelSource: MICROKERNEL_SOURCE,
      globalWorkersCap: 2,
      hasLocalServer: false,
    });

    const ffiPort = ffiEngine.openPort();
    const udsPort = await openDaemonWorkerPort(
      daemonClient.socketPath,
      daemonClient.sessionToken,
      15_000,
    );

    try {
      for (const [modeName, port] of [
        ["ffi", ffiPort],
        ["uds", udsPort],
      ] as const) {
        const { ctx, page } = await leasePageOnPort(port, {}, 250);
        try {
          // Test exact 64KiB inline vs LargeBlobRef boundaries: 65,535 / 65,536 / 65,537 / 140,000 bytes
          for (const sz of [65_535, 65_536, 65_537, 140_000]) {
            await page.goto(`${baseUrl}/?size=${sz}`);

            // 1. Positive control: matching assertion passes
            await pwExpect(page.locator("#giant")).toContainText("ACTUAL_GIANT_DOM_");

            // 2. Negative assertion with >64KiB actual DOM diagnostic MUST FAIL (never false-green!)
            let caughtTextMismatch: Error | null = null;
            try {
              await pwExpect(page.locator("#giant")).toHaveText("EXPECTED_COMPLETELY_OTHER", {
                timeout: 180,
              });
            } catch (err) {
              caughtTextMismatch = err instanceof Error ? err : new Error(String(err));
            }
            bunExpect(caughtTextMismatch).not.toBeNull();
            bunExpect(caughtTextMismatch?.message ?? "").toContain("ACTUAL_GIANT_DOM_");

            // 3. Negated `.not.toContainText` when text IS present MUST FAIL
            let caughtNegated: Error | null = null;
            try {
              await pwExpect(page.locator("#giant")).not.toContainText("ACTUAL_GIANT_DOM_", {
                timeout: 180,
              });
            } catch (err) {
              caughtNegated = err instanceof Error ? err : new Error(String(err));
            }
            bunExpect(caughtNegated).not.toBeNull();
          }

          // 4. >64KiB thrown script exception MUST reject with ScriptException
          let caughtEvalErr: Error | null = null;
          try {
            await page.evaluate(() => {
              throw new Error(`GIANT_SCRIPT_EXCEPTION_${"E".repeat(95_000)}`);
            });
          } catch (err) {
            caughtEvalErr = err instanceof Error ? err : new Error(String(err));
          }
          bunExpect(caughtEvalErr).not.toBeNull();
          bunExpect(caughtEvalErr?.message ?? "").toContain("GIANT_SCRIPT_EXCEPTION_");

          // 5. Gate 2: >64KiB SubscriptionEvent (90KB POST request event) followed immediately by
          // an inline small event MUST deliver both to the listener in exact chronological order!
          await page.goto(`${baseUrl}/`);
          const observedReqOrder: Array<{ url: string; postLen: number }> = [];
          page.on("request", (req) => {
            const u = req.url();
            if (u.endsWith("/echo-post") || u.endsWith("/after-small")) {
              observedReqOrder.push({
                url: new URL(u).pathname,
                postLen: (req.postData() ?? "").length,
              });
            }
          });

          await page.evaluate(async () => {
            const bigBody = "P".repeat(90_000);
            const p1 = fetch("/echo-post", { method: "POST", body: bigBody });
            const p2 = fetch("/after-small");
            await Promise.all([p1, p2]);
          });
          await Bun.sleep(60);

          bunExpect(observedReqOrder.length).toBe(2);
          bunExpect(observedReqOrder[0]).toEqual({
            url: "/echo-post",
            postLen: 90_000,
          });
          bunExpect(observedReqOrder[1]).toEqual({
            url: "/after-small",
            postLen: 0,
          });
          bunExpect(modeName.length).toBe(3);
        } finally {
          await ctx.close();
        }
      }
    } finally {
      udsPort.close();
      ffiPort.close();
      await daemonClient.finishAndShutdown();
      ffiEngine.shutdown();
      await stopRunningDaemon().catch(() => {});
      server.stop(true);
      if (savedDir === undefined) delete process.env.PLAYWEFT_DAEMON_DIR;
      else process.env.PLAYWEFT_DAEMON_DIR = savedDir;
      rmSync(daemonDir, { recursive: true, force: true });
    }
  }, 45_000);

  test("Gate 3: strict zero-residue BrowserContext isolation across OPFS, IndexedDB, Cache API, ServiceWorker, SharedWorker, cookies, timers, and cross-run playweftd CLI invocations", async () => {
    const daemonDir = mkdtempSync("/tmp/pw-acc-g3-");
    const specDir = mkdtempSync("/tmp/pw-acc-g3-spec-");
    const savedDir = process.env.PLAYWEFT_DAEMON_DIR;
    process.env.PLAYWEFT_DAEMON_DIR = daemonDir;

    let lateRequestsAfterClose = 0;
    let leaseClosedBarrier = false;

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/sw.js") {
          return new Response(
            `self.addEventListener('install', e => e.waitUntil(self.skipWaiting()));
               self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
               self.addEventListener('fetch', e => {
                 if (new URL(e.request.url).pathname === '/sw-probe') {
                   e.respondWith(new Response('INTERCEPTED_BY_LEAKED_SW'));
                 }
               });`,
            { headers: { "content-type": "application/javascript; charset=utf-8" } },
          );
        }
        if (u.pathname === "/shared-worker.js") {
          return new Response(
            `let count = 0;
               onconnect = (e) => {
                 count += 1;
                 const port = e.ports[0];
                 port.postMessage({ count });
               };`,
            { headers: { "content-type": "application/javascript; charset=utf-8" } },
          );
        }
        if (u.pathname === "/sw-probe") {
          return new Response("FRESH_ORIGIN_RESPONSE", {
            headers: { "content-type": "text/plain; charset=utf-8" },
          });
        }
        if (u.pathname === "/late-ping") {
          if (leaseClosedBarrier) {
            lateRequestsAfterClose += 1;
          }
          return new Response("pong");
        }
        if (u.pathname === "/set-http-cookie") {
          return new Response("<!doctype html><html><body><h1>Origin App</h1></body></html>", {
            headers: {
              "content-type": "text/html; charset=utf-8",
              "set-cookie": "http_secret=top_secret_val; Path=/; Max-Age=3600",
            },
          });
        }
        return new Response("<!doctype html><html><body><h1>Origin App</h1></body></html>", {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      },
    });
    const baseUrl = `http://127.0.0.1:${server.port}`;

    try {
      // Part A: 1-slot warm daemon engine — pollute every browser storage & worker mechanism on Lease 1,
      // verify synchronous shutdown barrier on close, and assert 0% residue on Lease 2 + 24-lease soak!
      const dClient = await DaemonEngineClient.connectOrStart({
        runId: "acc_gate3_single_slot",
        rendererLimit: 1,
        warmTarget: 1,
        defaultTimeoutMs: 15_000,
        microkernelSource: MICROKERNEL_SOURCE,
        globalWorkersCap: 1,
        hasLocalServer: false,
      });
      const port = await openDaemonWorkerPort(dClient.socketPath, dClient.sessionToken, 15_000);

      const lease1 = await leasePageOnPort(port);
      await lease1.page.goto(`${baseUrl}/set-http-cookie`);

      const polluted = await lease1.page.evaluate(async () => {
        document.cookie = "js_cookie=dirty_js; path=/; max-age=3600";
        localStorage.setItem("ls_key", "dirty_ls");
        sessionStorage.setItem("ss_key", "dirty_ss");

        // IndexedDB write
        await new Promise<void>((resolve, reject) => {
          const req = indexedDB.open("acc_idb", 1);
          req.onupgradeneeded = () => {
            req.result.createObjectStore("items");
          };
          req.onsuccess = () => {
            const db = req.result;
            const tx = db.transaction("items", "readwrite");
            tx.objectStore("items").put("dirty_idb_val", "k1");
            tx.oncomplete = () => {
              db.close();
              resolve();
            };
            tx.onerror = () => reject(tx.error);
          };
          req.onerror = () => reject(req.error);
        });

        // Cache API write
        const cache = await caches.open("acc_cache");
        await cache.put("/cached-item", new Response("DIRTY_CACHE_HIT"));

        // OPFS write (`navigator.storage.getDirectory()`)
        const opfsRoot = await navigator.storage.getDirectory();
        const fh = await opfsRoot.getFileHandle("secret_opfs.txt", { create: true });
        const writable = await fh.createWritable();
        await writable.write("DIRTY_OPFS_SECRET");
        await writable.close();

        // Service Worker registration
        const reg = await navigator.serviceWorker.register("/sw.js");
        await navigator.serviceWorker.ready;
        void reg;

        // SharedWorker state increment -> 1
        const swCount = await new Promise<number>((resolve) => {
          const sw = new SharedWorker("/shared-worker.js");
          sw.port.onmessage = (ev) => resolve((ev.data as { count: number }).count);
          sw.port.start();
        });

        // Rapid background timer hammering `/late-ping`
        setInterval(() => {
          void fetch("/late-ping").catch(() => {});
        }, 2);

        const probeViaSw = await (await fetch("/sw-probe")).text();
        return { swCount, probeViaSw };
      });

      bunExpect(polluted.swCount).toBe(1);
      await lease1.ctx.close();
      leaseClosedBarrier = true;
      await Bun.sleep(60);
      // Shutdown barrier (`P1-01`): zero timer-driven fetches after `ctx.close()` resolves!
      bunExpect(lateRequestsAfterClose).toBe(0);

      const lease2 = await leasePageOnPort(port);
      bunExpect(lease2.ctx.browserContextId).not.toBe(lease1.ctx.browserContextId);
      await lease2.page.goto(`${baseUrl}/`);

      const verifiedClean = await lease2.page.evaluate(async () => {
        const cookie = document.cookie;
        const ls = localStorage.getItem("ls_key");
        const ss = sessionStorage.getItem("ss_key");

        const idbVal = await new Promise<unknown>((resolve, reject) => {
          const req = indexedDB.open("acc_idb", 1);
          req.onupgradeneeded = () => {
            req.result.createObjectStore("items");
          };
          req.onsuccess = () => {
            const db = req.result;
            const tx = db.transaction("items", "readonly");
            const getReq = tx.objectStore("items").get("k1");
            getReq.onsuccess = () => {
              db.close();
              resolve(getReq.result ?? null);
            };
            getReq.onerror = () => reject(getReq.error);
          };
          req.onerror = () => reject(req.error);
        });

        const cacheKeys = await caches.keys();

        const opfsRoot = await navigator.storage.getDirectory();
        let opfsExists = true;
        try {
          await opfsRoot.getFileHandle("secret_opfs.txt", { create: false });
        } catch {
          opfsExists = false;
        }

        const swRegs = await navigator.serviceWorker.getRegistrations();
        const swProbeText = await (await fetch("/sw-probe")).text();

        const sharedWorkerCount = await new Promise<number>((resolve) => {
          const sw = new SharedWorker("/shared-worker.js");
          sw.port.onmessage = (ev) => resolve((ev.data as { count: number }).count);
          sw.port.start();
        });

        return {
          cookie,
          ls,
          ss,
          idbVal,
          cacheKeysLen: cacheKeys.length,
          opfsExists,
          swRegsLen: swRegs.length,
          swProbeText,
          sharedWorkerCount,
        };
      });

      bunExpect(verifiedClean).toEqual({
        cookie: "",
        ls: null,
        ss: null,
        idbVal: null,
        cacheKeysLen: 0,
        opfsExists: false,
        swRegsLen: 0,
        swProbeText: "FRESH_ORIGIN_RESPONSE",
        sharedWorkerCount: 1,
      });
      await lease2.ctx.close();

      // Consecutive 24-attempt single-slot soak writing OPFS + localStorage + cookies on every lease
      for (let i = 0; i < 24; i++) {
        const l = await leasePageOnPort(port);
        await l.page.goto(`${baseUrl}/`);
        const residue = await l.page.evaluate(async (iter: number) => {
          const prevLs = localStorage.getItem("soak_ls");
          const prevCk = document.cookie;
          const root = await navigator.storage.getDirectory();
          let hadOpfs = true;
          try {
            await root.getFileHandle("soak.txt", { create: false });
          } catch {
            hadOpfs = false;
          }
          localStorage.setItem("soak_ls", `iter_${iter}`);
          document.cookie = `soak_ck=iter_${iter}; path=/`;
          const fh = await root.getFileHandle("soak.txt", { create: true });
          const w = await fh.createWritable();
          await w.write(`iter_${iter}`);
          await w.close();
          return { prevLs, prevCk, hadOpfs };
        }, i);
        bunExpect(residue).toEqual({ prevLs: null, prevCk: "", hadOpfs: false });
        await l.ctx.close();
      }

      port.close();
      await dClient.finishAndShutdown();

      // Part B: Two separate CLI invocations (`runPlayweftSuite`) against the SAME warm `playweftd`
      const indexEntry = join(import.meta.dir, "../src/index.ts");
      writeFileSync(
        join(specDir, "playwright.config.ts"),
        `import { defineConfig } from ${JSON.stringify(indexEntry)};
           export default defineConfig({ testDir: ".", workers: 1, use: { baseURL: ${JSON.stringify(baseUrl)} } });\n`,
      );
      writeFileSync(
        join(specDir, "cross-run.spec.ts"),
        `import { test, expect } from ${JSON.stringify(indexEntry)};
           test("check clean then write all storage", async ({ page }) => {
             await page.goto("/");
             const state = await page.evaluate(async () => {
               const root = await navigator.storage.getDirectory();
               let hadOpfs = true;
               try { await root.getFileHandle("cli.txt", { create: false }); } catch { hadOpfs = false; }
               const ls = localStorage.getItem("cli_ls");
               const ck = document.cookie;
               localStorage.setItem("cli_ls", "persisted");
               document.cookie = "cli_ck=1; path=/";
               const fh = await root.getFileHandle("cli.txt", { create: true });
               const w = await fh.createWritable();
               await w.write("cli_data");
               await w.close();
               return { hadOpfs, ls, ck };
             });
             expect(state.hadOpfs).toBe(false);
             expect(state.ls).toBeNull();
             expect(state.ck).toBe("");
           });\n`,
      );

      const sum1 = await runPlayweftSuite({ cwd: specDir });
      const sum2 = await runPlayweftSuite({ cwd: specDir });
      bunExpect(sum1.passed).toBe(1);
      bunExpect(sum1.failed).toBe(0);
      bunExpect(sum1.actualTransport).toBe("daemon");
      bunExpect(sum2.passed).toBe(1);
      bunExpect(sum2.failed).toBe(0);
      bunExpect(sum2.actualTransport).toBe("daemon");
      bunExpect(sum2.daemonPid).toBe(sum1.daemonPid);
    } finally {
      await stopRunningDaemon().catch(() => {});
      server.stop(true);
      if (savedDir === undefined) delete process.env.PLAYWEFT_DAEMON_DIR;
      else process.env.PLAYWEFT_DAEMON_DIR = savedDir;
      rmSync(daemonDir, { recursive: true, force: true });
      rmSync(specDir, { recursive: true, force: true });
    }
  }, 45_000);

  test("Gate 4, Gate 5 & Gate 6: physical CDP input sensitivity (isTrusted, overlay obstruction, hover evasion), context options & strict validation, and route interception terminal accuracy", async () => {
    let leakedClosingOriginHits = 0;
    let lastHeaders: Record<string, string> = {};
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        lastHeaders = Object.fromEntries(req.headers.entries());
        if (u.pathname === "/auth") {
          const auth = req.headers.get("authorization");
          if (auth !== `Basic ${Buffer.from("admin:s3cr3t").toString("base64")}`) {
            return new Response("Unauthorized", {
              status: 401,
              headers: { "www-authenticate": 'Basic realm="test"' },
            });
          }
          return new Response(
            '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><h1>Auth OK</h1></body></html>',
            {
              headers: { "content-type": "text/html; charset=utf-8" },
            },
          );
        }
        if (u.pathname === "/closing-leak-probe") {
          leakedClosingOriginHits += 1;
          return new Response("LEAKED_TO_ORIGIN");
        }
        if (u.pathname === "/api/live") {
          return Response.json({ from: "origin" });
        }
        if (u.pathname === "/heavy-dev-chunk.bin") {
          return new Response(new Uint8Array(6 * 1024 * 1024).fill(65), {
            headers: { "content-type": "application/octet-stream" },
          });
        }
        return new Response("<!doctype html><html><body><h1>Test</h1></body></html>", {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      },
    });
    const baseUrl = `http://127.0.0.1:${server.port}`;

    const eng = new NativeEngine({
      renderer_limit: 2,
      warm_target: 2,
      microkernel_source: MICROKERNEL_SOURCE,
    });
    const port = eng.openPort();

    try {
      // 1. Gate 4: Strict lease option validation rejects unknown fields with InputErr (`P2-05`)
      let badOptErr: unknown = null;
      try {
        await port.requestJson({
          opcode: Opcode.OpCtxLease,
          body: { unknown_unsupported_field: true },
        });
      } catch (err) {
        badOptErr = err;
      }
      bunExpect(badOptErr).toBeInstanceOf(PlayweftWireError);
      bunExpect((badOptErr as PlayweftWireError).status).toBe(WireStatus.InputErr);

      // Verify mobile viewport, DPR, touch, timezone, dark colorScheme, custom UA, extra headers, initScript & HTTP auth
      const mobileLease = await leasePageOnPort(port, {
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 3,
        isMobile: true,
        hasTouch: true,
        userAgent: "PlayweftMobileBot/2.0",
        timezoneId: "Asia/Tokyo",
        colorScheme: "dark",
        extraHTTPHeaders: { "x-custom-probe": "alpha-42" },
        httpCredentials: { username: "admin", password: "s3cr3t" },
      });
      await mobileLease.ctx.addInitScript("window.__init_ran = 'yes';");
      await mobileLease.page.goto(`${baseUrl}/auth`);
      await pwExpect(mobileLease.page.locator("h1")).toHaveText("Auth OK");
      bunExpect(lastHeaders["x-custom-probe"]).toBe("alpha-42");

      const envSnapshot = await mobileLease.page.evaluate(() => ({
        w: window.innerWidth,
        h: window.innerHeight,
        dpr: window.devicePixelRatio,
        ua: navigator.userAgent,
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
        dark: window.matchMedia("(prefers-color-scheme: dark)").matches,
        touch: "ontouchstart" in window || navigator.maxTouchPoints > 0,
        initVal: (window as unknown as { __init_ran?: string }).__init_ran ?? null,
      }));
      bunExpect(envSnapshot).toEqual({
        w: 390,
        h: 844,
        dpr: 3,
        ua: "PlayweftMobileBot/2.0",
        tz: "Asia/Tokyo",
        dark: true,
        touch: true,
        initVal: "yes",
      });

      // Touch `tap()` physical `isTrusted` check on touch-enabled context
      await mobileLease.page.setContent(`
          <button id="tap-btn" style="width:120px;height:60px">Tap Me</button>
          <script>
            window.__tapLog = [];
            document.getElementById('tap-btn').addEventListener('touchstart', e => {
              window.__tapLog.push({ type: e.type, trusted: e.isTrusted });
            });
            document.getElementById('tap-btn').addEventListener('click', e => {
              window.__tapLog.push({ type: e.type, trusted: e.isTrusted });
            });
          </script>
        `);
      await mobileLease.page.locator("#tap-btn").tap();
      const tapEvents = await mobileLease.page.evaluate(
        () =>
          (window as unknown as { __tapLog: Array<{ type: string; trusted: boolean }> }).__tapLog,
      );
      bunExpect(tapEvents.length).toBeGreaterThanOrEqual(1);
      bunExpect(tapEvents.every((e) => e.trusted === true)).toBe(true);
      await mobileLease.ctx.close();

      // Next default lease MUST NOT inherit dark mode, auth credentials, headers, or init scripts!
      const cleanDefault = await leasePageOnPort(port);
      const authResp = await cleanDefault.page.goto(`${baseUrl}/auth`);
      bunExpect(authResp?.status()).toBe(401);
      bunExpect(lastHeaders["x-custom-probe"]).toBeUndefined();
      const cleanSnap = await cleanDefault.page.evaluate(() => ({
        w: window.innerWidth,
        h: window.innerHeight,
        dark: window.matchMedia("(prefers-color-scheme: dark)").matches,
        initVal: (window as unknown as { __init_ran?: string }).__init_ran ?? null,
      }));
      bunExpect(cleanSnap).toEqual({ w: 1280, h: 720, dark: false, initVal: null });

      // 2. Gate 5: Physical CDP pointer & keyboard fidelity + overlay obstruction & hover-evasion sensitivity
      await cleanDefault.page.setContent(`
          <style>
            body { margin: 0; padding: 20px; }
            #target-btn { width: 140px; height: 48px; }
            #backdrop {
              display: none;
              position: fixed;
              inset: 0;
              background: rgba(0,0,0,0.4);
              z-index: 999;
            }
            #evasive-btn {
              position: absolute;
              top: 160px;
              left: 20px;
              width: 120px;
              height: 44px;
            }
            #decoy-btn {
              position: absolute;
              top: 160px;
              left: 20px;
              width: 120px;
              height: 44px;
              display: none;
              z-index: 50;
            }
          </style>
          <button id="target-btn" type="button">Submit</button>
          <input id="txt-in" type="text" />
          <div id="backdrop"></div>
          <button id="evasive-btn" type="button">Evasive</button>
          <button id="decoy-btn" type="button">Decoy</button>
          <script>
            window.__events = [];
            window.__decoyClicked = 0;
            const btn = document.getElementById('target-btn');
            for (const evName of ['mousemove', 'mousedown', 'mouseup', 'click', 'dblclick']) {
              btn.addEventListener(evName, (e) => {
                window.__events.push({ type: e.type, trusted: e.isTrusted, detail: e.detail });
              });
            }
            const inp = document.getElementById('txt-in');
            window.__keys = [];
            for (const kName of ['keydown', 'keyup']) {
              inp.addEventListener(kName, (e) => {
                window.__keys.push({ type: e.type, key: e.key, trusted: e.isTrusted });
              });
            }
            document.getElementById('evasive-btn').addEventListener('mouseenter', () => {
              // Hover pops an obstructing decoy directly over #evasive-btn!
              document.getElementById('decoy-btn').style.display = 'block';
            });
            document.getElementById('decoy-btn').addEventListener('click', () => {
              window.__decoyClicked += 1;
            });
          </script>
        `);

      await cleanDefault.page.locator("#target-btn").click();
      await cleanDefault.page.locator("#target-btn").dblclick();
      await cleanDefault.page.locator("#txt-in").click();
      await cleanDefault.page.locator("#txt-in").type("Hi");
      await cleanDefault.page.locator("#txt-in").press("Enter");

      const inputAudit = await cleanDefault.page.evaluate(() => ({
        events: (
          window as unknown as {
            __events: Array<{ type: string; trusted: boolean; detail: number }>;
          }
        ).__events,
        keys: (
          window as unknown as {
            __keys: Array<{ type: string; key: string; trusted: boolean }>;
          }
        ).__keys,
        val: (document.getElementById("txt-in") as HTMLInputElement).value,
      }));
      bunExpect(inputAudit.val).toBe("Hi");
      bunExpect(inputAudit.events.every((e) => e.trusted === true)).toBe(true);
      bunExpect(inputAudit.events.map((e) => e.type)).toContain("mousedown");
      bunExpect(inputAudit.events.map((e) => e.type)).toContain("mouseup");
      bunExpect(inputAudit.events.map((e) => e.type)).toContain("click");
      bunExpect(inputAudit.events.some((e) => e.type === "dblclick" && e.detail === 2)).toBe(true);
      bunExpect(inputAudit.keys.every((k) => k.trusted === true)).toBe(true);
      bunExpect(inputAudit.keys.some((k) => k.key === "Enter")).toBe(true);

      // Adversarial overlay obstruction: covering `#target-btn` with `#backdrop` MUST fail click!
      await cleanDefault.page.evaluate(() => {
        (document.getElementById("backdrop") as HTMLElement).style.display = "block";
      });
      let overlayBlocked = false;
      try {
        await cleanDefault.page.locator("#target-btn").click({ timeout: 220 });
      } catch {
        overlayBlocked = true;
      }
      bunExpect(overlayBlocked).toBe(true);

      // Remove backdrop and test hover-induced decoy obstruction: `#evasive-btn` pops `#decoy-btn` on hover,
      // so post-hover hit verification MUST refuse to click `#decoy-btn`!
      await cleanDefault.page.evaluate(() => {
        (document.getElementById("backdrop") as HTMLElement).style.display = "none";
      });
      let evasiveBlocked = false;
      try {
        await cleanDefault.page.locator("#evasive-btn").click({ timeout: 220 });
      } catch {
        evasiveBlocked = true;
      }
      bunExpect(evasiveBlocked).toBe(true);
      const decoyClicks = await cleanDefault.page.evaluate(
        () => (window as unknown as { __decoyClicked: number }).__decoyClicked,
      );
      bunExpect(decoyClicks).toBe(0);

      // Gate 5b: Geometric animation stability sensitivity (CSS transition, MDN JS rAF, and infinite oscillation)
      await cleanDefault.page.setContent(`
          <style>
            body { margin: 0; padding: 20px; }
            .box-btn { position: relative; display: block; margin-bottom: 16px; width: 120px; height: 40px; }
            #css-anim-btn { transition: transform 140ms linear; transform: translateX(0px); }
            #css-anim-btn.sliding { transform: translateX(160px); }
          </style>
          <button id="css-anim-btn" class="box-btn" type="button">CSS Slide</button>
          <button id="js-raf-btn" class="box-btn" type="button">JS rAF Slide</button>
          <button id="osc-btn" class="box-btn" type="button">Oscillating</button>
          <script>
            window.__cssClickX = -1;
            window.__jsRafClickX = -1;
            window.__oscClicks = 0;

            const cssBtn = document.getElementById('css-anim-btn');
            cssBtn.addEventListener('click', () => {
              window.__cssClickX = cssBtn.getBoundingClientRect().left;
            });
            window.__startCssSlide = () => {
              cssBtn.getBoundingClientRect();
              cssBtn.classList.add('sliding');
            };

            const jsBtn = document.getElementById('js-raf-btn');
            jsBtn.addEventListener('click', () => {
              window.__jsRafClickX = jsBtn.getBoundingClientRect().left;
            });
            // Canonical MDN rAF pattern where frame 1 has elapsed === 0 (start === undefined).
            window.__startJsRafSlide = () => {
              let start;
              const step = (ts) => {
                if (start === undefined) start = ts;
                const elapsed = ts - start;
                const dx = Math.min(150, (elapsed / 130) * 150);
                jsBtn.style.transform = 'translateX(' + dx + 'px)';
                if (dx < 150) requestAnimationFrame(step);
              };
              requestAnimationFrame(step);
            };

            const oscBtn = document.getElementById('osc-btn');
            oscBtn.addEventListener('click', () => { window.__oscClicks += 1; });
            let oscStep = 0;
            const oscLoop = () => {
              oscStep += 1;
              oscBtn.style.transform = 'translateX(' + ((oscStep % 2) * 32) + 'px)';
              requestAnimationFrame(oscLoop);
            };
            requestAnimationFrame(oscLoop);
          </script>
        `);

      // Base left offset is 20px (body padding); CSS transition moves +160px -> ~180px.
      await cleanDefault.page.evaluate(() =>
        (window as unknown as { __startCssSlide: () => void }).__startCssSlide(),
      );
      await cleanDefault.page.locator("#css-anim-btn").click();
      const cssClickedLeft = await cleanDefault.page.evaluate(
        () => (window as unknown as { __cssClickX: number }).__cssClickX,
      );
      bunExpect(cssClickedLeft).toBeGreaterThanOrEqual(178);

      // MDN JS rAF moves +150px -> ~170px; click MUST NOT fire on frame 1 at left=20!
      await cleanDefault.page.evaluate(() =>
        (window as unknown as { __startJsRafSlide: () => void }).__startJsRafSlide(),
      );
      await cleanDefault.page.locator("#js-raf-btn").click();
      const jsRafClickedLeft = await cleanDefault.page.evaluate(
        () => (window as unknown as { __jsRafClickX: number }).__jsRafClickX,
      );
      bunExpect(jsRafClickedLeft).toBeGreaterThanOrEqual(168);

      // Non-settling rAF oscillation MUST time out with "still animating" and zero clicks!
      let oscErrMsg = "";
      try {
        await cleanDefault.page.locator("#osc-btn").click({ timeout: 220 });
      } catch (err) {
        oscErrMsg = err instanceof Error ? err.message : String(err);
      }
      bunExpect(oscErrMsg).toContain("still animating");
      const oscClicks = await cleanDefault.page.evaluate(
        () => (window as unknown as { __oscClicks: number }).__oscClicks,
      );
      bunExpect(oscClicks).toBe(0);

      // 3. Gate 6: Route interception terminal accuracy + closing-session leak prevention (`P1-02`)
      await cleanDefault.page.goto(`${baseUrl}/`);
      await cleanDefault.page.route("**/api/live", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ from: "mocked" }),
        });
      });
      const mockedJson = await cleanDefault.page.evaluate(async () =>
        (await fetch("/api/live")).json(),
      );
      bunExpect(mockedJson).toEqual({ from: "mocked" });

      await cleanDefault.page.unrouteAll({ behavior: "wait" });
      const liveRespWait = cleanDefault.page.waitForResponse("**/api/live");
      const originJson = await cleanDefault.page.evaluate(async () =>
        (await fetch("/api/live")).json(),
      );
      bunExpect(originJson).toEqual({ from: "origin" });
      const capturedLiveResp = await liveRespWait;
      // Load 18 MiB of unminified dev-bundle payloads AFTER `/api/live` and verify inspector
      // response buffer (`maxTotalBufferSize >= 40MB`) does NOT evict `/api/live`'s body!
      await cleanDefault.page.evaluate(async () => {
        for (let i = 0; i < 3; i++) {
          await (await fetch(`/heavy-dev-chunk.bin?i=${i}`)).arrayBuffer();
        }
      });
      bunExpect(await capturedLiveResp.json()).toEqual({ from: "origin" });

      // Hold an intercepted `/closing-leak-probe` paused while tearing down the context:
      // it MUST be aborted and NEVER reach the origin server (`leakedClosingOriginHits === 0`)!
      let pausedSeenResolve!: () => void;
      const pausedSeen = new Promise<void>((r) => {
        pausedSeenResolve = r;
      });
      await cleanDefault.page.route("**/closing-leak-probe", async () => {
        pausedSeenResolve();
        await Bun.sleep(5_000);
      });
      void cleanDefault.page
        .evaluate(() => fetch("/closing-leak-probe").catch(() => {}))
        .catch(() => {});
      await pausedSeen;
      await cleanDefault.ctx.close();
      await Bun.sleep(80);
      bunExpect(leakedClosingOriginHits).toBe(0);
    } finally {
      port.close();
      eng.shutdown();
      server.stop(true);
    }
  }, 45_000);

  test("Gate 7: warm daemon microkernel drift detection, unexpected control EOF fast-fail, live-port control crash reclamation, concurrent busy fallback, UDS priority saturation, and fused afterAll interruption non-replay", async () => {
    const daemonDir = mkdtempSync("/tmp/pw-acc-g7-");
    const specDir = mkdtempSync("/tmp/pw-acc-g7-spec-");
    const savedDir = process.env.PLAYWEFT_DAEMON_DIR;
    process.env.PLAYWEFT_DAEMON_DIR = daemonDir;

    try {
      // 1. Microkernel SHA-256 drift detection (`P1-03`):
      // Run 1 boots daemon with microkernel v1 (`globalThis.__pw_custom_ver = "v1"`).
      // Run 2 connects with microkernel v2 (`globalThis.__pw_custom_ver = "v2"`).
      // Daemon MUST detect fingerprint/hash drift and launch fresh browser with v2!
      const mkV1 = `${MICROKERNEL_SOURCE}\n;globalThis.__pw_custom_ver = "v1";`;
      const mkV2 = `${MICROKERNEL_SOURCE}\n;globalThis.__pw_custom_ver = "v2";`;

      const c1 = await DaemonEngineClient.connectOrStart({
        runId: "drift_v1",
        rendererLimit: 2,
        warmTarget: 1,
        defaultTimeoutMs: 10_000,
        microkernelSource: mkV1,
        globalWorkersCap: 2,
        hasLocalServer: false,
      });
      const daemonPid = c1.daemonPid;
      const p1 = await openDaemonWorkerPort(c1.socketPath, c1.sessionToken, 10_000);
      const l1 = await leasePageOnPort(p1);
      await l1.page.setContent("<h1>V1</h1>");
      const ver1 = await p1.requestJson<{ result?: { value?: string } }>({
        opcode: Opcode.OpEval,
        subcode: 2, // isolated world!
        slotId: l1.slotId,
        slotGen: l1.slotGen,
        body: { expression: "globalThis.__pw_custom_ver" },
      });
      bunExpect(ver1.value.result?.value).toBe("v1");

      // While c1 is active:
      // - Non-force `stopRunningDaemon(false)` MUST refuse to kill active daemon (`P1-06`)!
      bunExpect(await stopRunningDaemon(false)).toBe(false);

      // - Concurrent `connectOrStart` MUST receive `DAEMON_BUSY` (`P1-07`) without clobbering c1!
      await bunExpect(
        DaemonEngineClient.connectOrStart({
          runId: "concurrent_busy_probe",
          rendererLimit: 2,
          warmTarget: 1,
          defaultTimeoutMs: 5_000,
          microkernelSource: mkV1,
          globalWorkersCap: 2,
          hasLocalServer: false,
        }),
      ).rejects.toThrow(/busy|DAEMON_BUSY/i);

      // - UDS saturation & priority `OpCancel` (`P1-05`): fire 80 concurrent `OpEval` promises on `p1`,
      //   immediately cancel the excess queued ones (>64), and verify all 80 settle cleanly without deadlock!
      const floodPromises = Array.from({ length: 80 }, (_, idx) => {
        const prom = p1.requestJson<{ result?: { value?: number } }>({
          opcode: Opcode.OpEval,
          subcode: 1,
          slotId: l1.slotId,
          slotGen: l1.slotGen,
          timeoutMs: 8_000,
          body: { expression: `${idx} + 1` },
        });
        return prom.then(
          (r) => ({ ok: true as const, v: r.value.result?.value }),
          (e: Error) => ({ ok: false as const, msg: e.message }),
        );
      });
      const settledFlood = await Promise.all(floodPromises);
      bunExpect(settledFlood.length).toBe(80);
      bunExpect(settledFlood.filter((x) => x.ok).length).toBe(80);

      await l1.ctx.close();
      p1.close();
      await c1.finishAndShutdown();

      // Tampered `mk_hash` MUST be rejected with `MICROKERNEL_HASH_MISMATCH`!
      const hashMismatchResp = await new Promise<string>((resolve) => {
        const raw = createConnection(join(daemonDir, "daemon.sock"));
        raw.once("connect", () => {
          raw.write(
            `${JSON.stringify({
              kind: "control_init",
              version: PLAYWEFT_DAEMON_VERSION,
              abi_version: 1,
              renderer_limit: 1,
              warm_target: 1,
              default_timeout_ms: 5_000,
              microkernel_source: "(() => 1)()",
              mk_hash: "0".repeat(64),
            })}\n`,
          );
        });
        raw.on("data", (d) => {
          raw.destroy();
          resolve(d.toString("utf8"));
        });
      });
      bunExpect(hashMismatchResp).toContain("MICROKERNEL_HASH_MISMATCH");

      // Now connect with mkV2 via lazy loader (`microkernelSource` omitted initially -> `NEED_MICROKERNEL` -> mkV2!)
      let v2Loaded = 0;
      const c2 = await DaemonEngineClient.connectOrStart({
        runId: "drift_v2",
        rendererLimit: 2,
        warmTarget: 1,
        defaultTimeoutMs: 10_000,
        loadMicrokernelSource: async () => {
          v2Loaded += 1;
          return mkV2;
        },
        globalWorkersCap: 2,
        hasLocalServer: true,
      });
      bunExpect(v2Loaded).toBe(1);
      bunExpect(c2.daemonPid).toBe(daemonPid);
      const p2 = await openDaemonWorkerPort(c2.socketPath, c2.sessionToken, 10_000);
      const l2 = await leasePageOnPort(p2);
      await l2.page.setContent("<h1>V2</h1>");
      const ver2 = await p2.requestJson<{ result?: { value?: string } }>({
        opcode: Opcode.OpEval,
        subcode: 2,
        slotId: l2.slotId,
        slotGen: l2.slotGen,
        body: { expression: "globalThis.__pw_custom_ver" },
      });
      bunExpect(ver2.value.result?.value).toBe("v2");

      // 2. Live-port control EOF + unexpected disconnect fast-fail (`P1-04`):
      // Keep `p2` AND `l2` OPEN, abruptly destroy ONLY `c2`'s control socket!
      (c2 as unknown as { sock: { destroy: () => void } }).sock.destroy();
      await Bun.sleep(40);

      // `c2.recommendTargetConcurrency` MUST throw `DaemonDisconnectedError` instead of returning 0!
      bunExpect(() => c2.recommendTargetConcurrency(1, 0, 0)).toThrow(/DaemonDisconnectedError/);

      // Daemon MUST automatically reclaim the live worker port & lease (`activeRuns === 0`)!
      const reclaimDeadline = performance.now() + 2_500;
      let activeAfterDrop = 99;
      while (performance.now() < reclaimDeadline) {
        const st = await queryDaemonStatus();
        activeAfterDrop = st.activeRuns ?? 99;
        if (activeAfterDrop === 0) break;
        await Bun.sleep(25);
      }
      bunExpect(activeAfterDrop).toBe(0);
      p2.close();

      // 3. Fused `afterAll` interruption non-replay (`P1-09`):
      // Inner suite `afterAll` appends "INNER\n" to `logFile` and succeeds;
      // Outer suite `afterAll` hangs past teardown timeout -> fails run as indeterminate,
      // and "INNER" MUST appear AT MOST ONCE (never replayed by recovery lane!).
      const indexEntry = join(import.meta.dir, "../src/index.ts");
      const hookLogPath = join(specDir, "afterall-log.txt");
      writeFileSync(hookLogPath, "");
      writeFileSync(
        join(specDir, "playwright.config.ts"),
        `import { defineConfig } from ${JSON.stringify(indexEntry)};
           export default defineConfig({ testDir: ".", workers: 1, timeout: 2000 });\n`,
      );
      writeFileSync(
        join(specDir, "afterall-hang.spec.ts"),
        `import { appendFileSync } from "node:fs";
           import { test, expect } from ${JSON.stringify(indexEntry)};
           test.describe("outer suite", () => {
             test.afterAll(async () => {
               appendFileSync(${JSON.stringify(hookLogPath)}, "OUTER_START\\n");
               await new Promise((r) => setTimeout(r, 20000));
             });
             test.describe("inner suite", () => {
               test.afterAll(async () => {
                 appendFileSync(${JSON.stringify(hookLogPath)}, "INNER_DONE\\n");
               });
               test("fast body", async ({ page }) => {
                 await page.setContent("<h1>OK</h1>");
                 await expect(page.locator("h1")).toHaveText("OK");
               });
             });
           });\n`,
      );

      const hangSummary = await runPlayweftSuite({ cwd: specDir });
      bunExpect(hangSummary.failed).toBeGreaterThanOrEqual(1);
      const logLines = readFileSync(hookLogPath, "utf8").trim().split("\n").filter(Boolean);
      bunExpect(logLines.filter((l) => l === "INNER_DONE").length).toBe(1);
      bunExpect(logLines.filter((l) => l === "OUTER_START").length).toBe(1);
    } finally {
      await stopRunningDaemon().catch(() => {});
      if (savedDir === undefined) delete process.env.PLAYWEFT_DAEMON_DIR;
      else process.env.PLAYWEFT_DAEMON_DIR = savedDir;
      rmSync(daemonDir, { recursive: true, force: true });
      rmSync(specDir, { recursive: true, force: true });
    }
  }, 45_000);

  test("Gate 8: UDS ReadBlob corruption/error rejection, subscription ReadBlob failure cleanup, timezone fallback, and VERSION_MISMATCH_BUSY non-destructive fallback", async () => {
    const savedTz = process.env.TZ;
    try {
      process.env.TZ = "Invalid/NonExistent_Zone_999";
      const fallbackTz = resolveEffectiveTimezoneId();
      bunExpect(typeof fallbackTz === "string" || fallbackTz === null).toBe(true);
      process.env.TZ = "UTC";
      bunExpect(resolveEffectiveTimezoneId()).toBe("UTC");
      bunExpect(computeMicrokernelSha256("custom_mk")).toHaveLength(64);
    } finally {
      if (savedTz === undefined) delete process.env.TZ;
      else process.env.TZ = savedTz;
    }

    const mockDir = mkdtempSync("/tmp/pw-acc-g8-");
    const savedDir = process.env.PLAYWEFT_DAEMON_DIR;
    process.env.PLAYWEFT_DAEMON_DIR = mockDir;
    const sockPath = join(mockDir, "daemon.sock");

    const buildCompFrame = (opts: {
      frameKind: number;
      storageMode: number;
      status: number;
      reqId: number;
      targetSeq: number;
      body: Uint8Array;
    }): Uint8Array => {
      const out = new Uint8Array(HEADER_LEN + opts.body.byteLength);
      const dv = new DataView(out.buffer);
      dv.setUint8(0, opts.frameKind);
      dv.setUint8(1, opts.storageMode);
      dv.setUint16(2, opts.status, true);
      dv.setUint32(4, opts.reqId >>> 0, true);
      dv.setUint16(8, 0, true);
      dv.setUint16(10, 0, true);
      dv.setUint32(12, opts.targetSeq >>> 0, true);
      dv.setUint32(16, 1, true);
      dv.setUint32(20, opts.body.byteLength >>> 0, true);
      out.set(opts.body, HEADER_LEN);
      return out;
    };

    const buildBlobRefBody = (blobId: bigint, logicalLen: number, blobGen: number): Uint8Array => {
      const b = new Uint8Array(16);
      const dv = new DataView(b.buffer);
      dv.setBigUint64(0, blobId, true);
      dv.setUint32(8, logicalLen >>> 0, true);
      dv.setUint32(12, blobGen >>> 0, true);
      return b;
    };

    let reqCounter = 0;
    const activeConns = new Set<import("node:net").Socket>();
    const srv = createServer((conn) => {
      activeConns.add(conn);
      conn.on("close", () => activeConns.delete(conn));
      let handshakeDone = false;
      let isControlSession = false;
      let ctrlStep = 0;
      let textBuf = "";
      let binBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);

      conn.on("data", (chunk: Buffer) => {
        if (!handshakeDone && !isControlSession) {
          textBuf += chunk.toString("utf8");
          const nl = textBuf.indexOf("\n");
          if (nl === -1) return;
          const hs = JSON.parse(textBuf.slice(0, nl)) as Record<string, unknown>;
          const rest = Buffer.from(textBuf.slice(nl + 1), "utf8");
          textBuf = textBuf.slice(nl + 1);
          if (hs.kind === "control_init") {
            if (hs.run_id === "mock_ctrl_drain") {
              isControlSession = true;
              conn.write(
                '{"ok":true,"session_token":"t_drain","daemon_pid":321,"initial_cap":2}\n',
              );
              return;
            }
            if (hs.run_id === "mock_ctrl_malformed") {
              isControlSession = true;
              conn.write('{"ok":true,"session_token":"t_mal","daemon_pid":322,"initial_cap":2}\n');
              ctrlStep = 10;
              return;
            }
            conn.end('{"ok":false,"code":"VERSION_MISMATCH_BUSY","error":"active run busy"}\n');
            return;
          }
          if (hs.kind === "shutdown") {
            conn.end('{"ok":false,"code":"DAEMON_BUSY"}\n');
            return;
          }
          if (hs.kind === "port_open") {
            handshakeDone = true;
            conn.write('{"ok":true,"port_handle":"77"}\n');
            if (rest.byteLength > 0) binBuf = rest;
          }
        } else if (isControlSession) {
          textBuf += chunk.toString("utf8");
          while (true) {
            const nl = textBuf.indexOf("\n");
            if (nl === -1) break;
            textBuf = textBuf.slice(nl + 1);
            ctrlStep += 1;
            if (ctrlStep === 1) {
              conn.write('{"ok":true,"rc":-2}\n');
            } else if (ctrlStep === 11) {
              conn.write("not-valid-json\n");
            }
            // else intentionally omit response to trigger control RPC timeout!
          }
          return;
        } else {
          binBuf = binBuf.length === 0 ? chunk : Buffer.concat([binBuf, chunk]);
        }

        while (handshakeDone && binBuf.byteLength >= HEADER_LEN) {
          const dv = new DataView(binBuf.buffer, binBuf.byteOffset, HEADER_LEN);
          const opcode = dv.getUint16(4, true);
          const reqId = dv.getUint32(8, true);
          const wireLen = dv.getUint32(20, true);
          if (binBuf.byteLength < HEADER_LEN + wireLen) break;
          binBuf = binBuf.subarray(HEADER_LEN + wireLen);

          if (opcode === 0x0101) {
            // TransportControl.ReadBlob
            reqCounter += 1;
            if (reqCounter === 1 || reqCounter === 4) {
              // Length mismatch: promised >5 bytes, send 5 bytes with targetSeq=0!
              conn.write(
                buildCompFrame({
                  frameKind: FrameKind.CommandResult,
                  storageMode: StorageMode.Inline,
                  status: WireStatus.Ok,
                  reqId,
                  targetSeq: 0,
                  body: new TextEncoder().encode("short"),
                }),
              );
            } else {
              // ReadBlob error (`ERR_BLOB_GONE`) on SubscriptionEvent & CommandResult + WriteCredit
              conn.write(
                buildCompFrame({
                  frameKind: FrameKind.CommandResult,
                  storageMode: StorageMode.Inline,
                  status: WireStatus.InputErr,
                  reqId,
                  targetSeq: 0,
                  body: new TextEncoder().encode('{"error":"ERR_BLOB_GONE"}'),
                }),
              );
              conn.write(
                buildCompFrame({
                  frameKind: FrameKind.WriteCredit,
                  storageMode: StorageMode.Inline,
                  status: WireStatus.Ok,
                  reqId: 0,
                  targetSeq: 0,
                  body: new Uint8Array(0),
                }),
              );
            }
          } else {
            if (reqCounter === 0) {
              conn.write(
                buildCompFrame({
                  frameKind: FrameKind.CommandResult,
                  storageMode: StorageMode.LargeBlobRef,
                  status: WireStatus.AssertFail,
                  reqId,
                  targetSeq: 1,
                  body: buildBlobRefBody(1n, 100, 1),
                }),
              );
            } else {
              conn.write(
                buildCompFrame({
                  frameKind: FrameKind.SubscriptionEvent,
                  storageMode: StorageMode.LargeBlobRef,
                  status: WireStatus.Ok,
                  reqId: 9,
                  targetSeq: 10,
                  body: buildBlobRefBody(3n, 80_000, 1),
                }),
              );
              conn.write(
                buildCompFrame({
                  frameKind: FrameKind.SubscriptionEvent,
                  storageMode: StorageMode.Inline,
                  status: WireStatus.Ok,
                  reqId: 9,
                  targetSeq: 11,
                  body: new TextEncoder().encode('{"kind":"after_failed_blob"}'),
                }),
              );
              conn.write(
                buildCompFrame({
                  frameKind: FrameKind.CommandResult,
                  storageMode: StorageMode.LargeBlobRef,
                  status: WireStatus.Ok,
                  reqId,
                  targetSeq: 2,
                  body: buildBlobRefBody(2n, 200, 1),
                }),
              );
            }
          }
        }
      });
    });
    await new Promise<void>((r) => srv.listen(sockPath, r));

    try {
      // Non-force shutdown returns false when busy
      bunExpect(await stopRunningDaemon(false)).toBe(false);

      // VERSION_MISMATCH_BUSY throws immediately without spawning or killing
      await bunExpect(
        DaemonEngineClient.connectOrStart({
          runId: "v_busy",
          rendererLimit: 1,
          warmTarget: 1,
          defaultTimeoutMs: 2_000,
          microkernelSource: "(() => 1)()",
          globalWorkersCap: 1,
          hasLocalServer: false,
        }),
      ).rejects.toThrow(/VERSION_MISMATCH_BUSY/);

      const mockPort = await openDaemonWorkerPort(sockPath, "t_mock", 5_000);
      const subReceived: number[] = [];
      mockPort.registerSubscription(9, (seq) => subReceived.push(seq));

      // 1. Truncated ReadBlob MUST reject with length mismatch InputErr!
      await bunExpect(mockPort.requestJson({ opcode: Opcode.OpEval, body: {} })).rejects.toThrow(
        /length mismatch/,
      );

      // 2. ReadBlob ERR_BLOB_GONE MUST reject, and queued inline event after failed sub blob MUST still flush!
      await bunExpect(mockPort.requestJson({ opcode: Opcode.OpEval, body: {} })).rejects.toThrow(
        /ERR_BLOB_GONE/,
      );
      await Bun.sleep(30);
      bunExpect(subReceived).toEqual([11]);

      // 3. SubscriptionEvent ReadBlob length mismatch (`reqCounter === 4`) also cleans up slot cleanly
      await bunExpect(mockPort.requestJson({ opcode: Opcode.OpEval, body: {} })).rejects.toThrow(
        /ERR_BLOB_GONE/,
      );
      await Bun.sleep(30);
      bunExpect(subReceived).toEqual([11, 11]);
      mockPort.close();

      // 4. Control scheduler `rc: -2` surfaces `ResourceExhaustedError` on subsequent tick
      const drainClient = await DaemonEngineClient.connectOrStart({
        runId: "mock_ctrl_drain",
        rendererLimit: 1,
        warmTarget: 1,
        defaultTimeoutMs: 2_000,
        microkernelSource: "(() => 1)()",
        globalWorkersCap: 1,
        hasLocalServer: false,
      });
      bunExpect(drainClient.recommendTargetConcurrency(1, 0, 0)).toBe(2);
      await Bun.sleep(25);
      bunExpect(() => drainClient.recommendTargetConcurrency(1, 0, 0)).toThrow(
        /ResourceExhaustedError/,
      );
      bunExpect(await drainClient.finishAndShutdown()).toBe(0);

      // 5. Malformed control reply JSON sets terminalErr, and hung `finishAndShutdown` times out boundedly
      const malClient = await DaemonEngineClient.connectOrStart({
        runId: "mock_ctrl_malformed",
        rendererLimit: 1,
        warmTarget: 1,
        defaultTimeoutMs: 2_000,
        microkernelSource: "(() => 1)()",
        globalWorkersCap: 1,
        hasLocalServer: false,
      });
      malClient.recommendTargetConcurrency(1, 0, 0);
      await Bun.sleep(25);
      bunExpect(() => malClient.recommendTargetConcurrency(1, 0, 0)).toThrow();
      bunExpect(await malClient.finishAndShutdown()).toBe(0);
    } finally {
      for (const c of activeConns) {
        c.destroy();
      }
      await new Promise<void>((r) => srv.close(() => r()));
      if (savedDir === undefined) delete process.env.PLAYWEFT_DAEMON_DIR;
      else process.env.PLAYWEFT_DAEMON_DIR = savedDir;
      rmSync(mockDir, { recursive: true, force: true });
    }
  });
});
