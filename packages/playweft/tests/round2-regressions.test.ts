import { afterAll, beforeAll, describe, expect as bunExpect, test as bunTest } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect as pwExpect } from "../src/expect.ts";
import { NativeEngine, redactSensitiveNative } from "../src/ffi-client.ts";
import { MICROKERNEL_SOURCE } from "../src/injected-microkernel.ts";
import { ElementHandle } from "../src/locator.ts";
import { CookieJar } from "../src/network.ts";
import { BrowserContext, Page } from "../src/page.ts";
import { Opcode } from "../src/protocol.ts";
import { runPlayweftSuite } from "../src/runner.ts";
import { collectTestsFromFile } from "../src/test-api.ts";
import { createWorkerLaneHandler, type LaneResponse } from "../src/worker-lane.ts";

let server: ReturnType<typeof Bun.serve>;
let origin = "";
let cacheEndpointHits = 0;

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/cached-counter") {
        cacheEndpointHits += 1;
        return new Response(JSON.stringify({ hit: cacheEndpointHits }), {
          headers: {
            "content-type": "application/json",
            "cache-control": "public, max-age=3600, immutable",
          },
        });
      }
      if (u.pathname === "/set-cookie-inproc") {
        const headers = new Headers({ "content-type": "text/plain" });
        headers.append("set-cookie", "inproc_a=val1; Path=/; HttpOnly; SameSite=Lax; Max-Age=60");
        headers.append("set-cookie", "inproc_del=gone; Path=/; Max-Age=0");
        return new Response(req.headers.get("cookie") ?? "", { headers });
      }
      if (u.pathname === "/page-cache-host") {
        return new Response("<!doctype html><html><body><h1>Cache Host</h1></body></html>", {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (u.pathname === "/nested-top") {
        return new Response(
          `<!doctype html><html><body>
            <h1>Top Frame</h1>
            <iframe id="outer-if" src="/nested-outer"></iframe>
          </body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      if (u.pathname === "/nested-outer") {
        return new Response(
          `<!doctype html><html><body>
            <h2>Outer Frame</h2>
            <iframe id="inner-if" src="/nested-inner"></iframe>
          </body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      if (u.pathname === "/nested-inner") {
        return new Response(
          `<!doctype html><html><body>
            <button id="deep-btn" data-depth="2">Deep Action</button>
          </body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      if (u.pathname === "/hover-strict") {
        return new Response(
          `<!doctype html><html><body>
            <button type="button" class="act" onmouseenter="if(!document.getElementById('dup2')){const b=document.createElement('button');b.id='dup2';b.className='act';b.textContent='Act 2';document.body.appendChild(b);}">Act 1</button>
          </body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      return new Response("ok");
    },
  });
  origin = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server.stop(true);
});

async function leaseDirectPage(engine: NativeEngine) {
  const port = engine.openPort();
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
      viewport_width: 1280,
      viewport_height: 720,
      device_scale_factor: 1,
      is_mobile: false,
      has_touch: false,
      user_agent: null,
      timezone_id: null,
      offline: false,
      extra_http_headers: null,
      http_credentials: null,
    },
  });
  const ctx = new BrowserContext(port, lease.browserContextId, lease.slotId, lease.slotGen, {
    baseURL: origin,
  });
  const page = new Page({
    port,
    context: ctx,
    slotId: lease.slotId,
    slotGen: lease.slotGen,
    initialEventSeq: lease.eventSeq,
    useOptions: { baseURL: origin },
    defaultTimeoutMs: 5_000,
    expectTimeoutMs: 1_500,
  });
  ctx._attachPrimaryPage(page);
  return { port, ctx, page, lease };
}

describe("Round 2 Review Regressions (R2-P0-01..R2-P3-02)", () => {
  bunTest(
    "R2-P0-01: 1-slot sequential setContent-only tests destroy old document, globals, timers, delayed storage, and HTTP cache",
    async () => {
      cacheEndpointHits = 0;
      const engine = new NativeEngine({
        renderer_limit: 1,
        warm_target: 1,
        microkernel_source: MICROKERNEL_SOURCE,
      });
      try {
        // Attempt 1: setContent ONLY (no navigation!), mutate DOM, globals, listeners, and active timers
        const l1 = await leaseDirectPage(engine);
        await l1.page.setContent("<main id='dirty-dom'><button id='old-btn'>Dirty</button></main>");
        await l1.page.evaluate(() => {
          (window as any).__leakGlobal = "from-test-1";
          window.addEventListener("click", () => {
            (window as any).__clickListenerLeak = true;
          });
          setInterval(() => {
            (window as any).__timerLeak = ((window as any).__timerLeak || 0) + 1;
          }, 5);
        });
        await Bun.sleep(25);
        await l1.ctx.close();
        l1.port.close();

        // Attempt 2 on the ONLY physical slot: must observe a virgin about:blank document!
        const l2 = await leaseDirectPage(engine);
        const blankProbe = await l2.page.evaluate(() => ({
          href: window.location.href,
          html: document.body ? document.body.innerHTML : "",
          leakGlobal: (window as any).__leakGlobal ?? null,
          timerLeak: (window as any).__timerLeak ?? null,
        }));
        bunExpect(blankProbe.href).toBe("about:blank");
        bunExpect(blankProbe.html).toBe("");
        bunExpect(blankProbe.leakGlobal).toBeNull();
        bunExpect(blankProbe.timerLeak).toBeNull();

        // Also verify delayed timer storage writes & immutable HTTP cache on an HTTP origin are scrubbed
        await l2.page.goto(`${origin}/page-cache-host`);
        const firstHit = await l2.page.evaluate(async () => {
          localStorage.setItem("delayed_key", "initial");
          setInterval(() => {
            try {
              localStorage.setItem("delayed_key", "recreated_by_timer");
            } catch {
              // ignore
            }
          }, 2);
          const res = await fetch("/cached-counter");
          return (await res.json()) as { hit: number };
        });
        bunExpect(firstHit.hit).toBe(1);
        await Bun.sleep(15);
        await l2.ctx.close();
        l2.port.close();

        // Attempt 3 on the same single slot: zero localStorage and fresh network hit (`hit === 2`, not cached `1`)!
        const l3 = await leaseDirectPage(engine);
        await l3.page.goto(`${origin}/page-cache-host`);
        const thirdProbe = await l3.page.evaluate(async () => {
          const stored = localStorage.getItem("delayed_key");
          const res = await fetch("/cached-counter");
          const data = (await res.json()) as { hit: number };
          return { stored, hit: data.hit };
        });
        bunExpect(thirdProbe.stored).toBeNull();
        bunExpect(thirdProbe.hit).toBe(2);
        // Also verify secondary popup page with continuing timer-driven storage writes is completely destroyed (`R3-P0-01`)!
        await l3.page.evaluate(() => {
          const pop = window.open("/page-cache-host", "_blank");
          if (pop) {
            pop.addEventListener("load", () => {
              pop.localStorage.setItem("popup_leak", "from_popup");
              pop.setInterval(() => {
                try {
                  pop.localStorage.setItem("popup_leak", "from_popup_timer");
                } catch {
                  // ignore
                }
              }, 2);
            });
          }
        });
        await Bun.sleep(40);
        await l3.ctx.close();
        l3.port.close();

        const l4 = await leaseDirectPage(engine);
        await l4.page.goto(`${origin}/page-cache-host`);
        const popupStored = await l4.page.evaluate(() => localStorage.getItem("popup_leak"));
        bunExpect(popupStored).toBeNull();
        await l4.ctx.close();
        l4.port.close();
      } finally {
        engine.shutdown();
      }
    },
  );

  bunTest(
    "R2-P0-02 & R2-P3-02: pending locator action on closed lease is cancelled before recycle and dispatches 0 clicks to next lease",
    async () => {
      const engine = new NativeEngine({
        renderer_limit: 1,
        warm_target: 1,
        microkernel_source: MICROKERNEL_SOURCE,
      });
      try {
        const a = await leaseDirectPage(engine);
        await a.page.setContent("<main><p>No target button yet</p></main>");

        // Start a 3-second polling click on `#race-target`, then close Test A's context while it is mid-flight!
        const clickErrPromise = a.page
          .locator("#race-target")
          .click({ timeout: 3_000 })
          .then(
            () => null,
            (err: Error) => err,
          );
        await Bun.sleep(80);
        await a.ctx.close();

        const clickErr = await clickErrPromise;
        bunExpect(clickErr).not.toBeNull();
        a.port.close();

        // Immediately lease the single slot for Test B and mount `#race-target`
        const b = await leaseDirectPage(engine);
        await b.page.setContent(
          "<main><button id='race-target' type='button' onclick='window.__strayClicks=(window.__strayClicks||0)+1'>Target</button></main>",
        );
        await Bun.sleep(250);
        const strayClicks = await b.page.evaluate(() => (window as any).__strayClicks ?? 0);
        bunExpect(strayClicks).toBe(0);
        await b.ctx.close();
        b.port.close();
      } finally {
        engine.shutdown();
      }
    },
  );

  bunTest(
    "R2-P0-03: public-suffix Domain cookies and CHIPS Partitioned cookies never cross registrable-domain or top-level partition boundaries",
    () => {
      const jar = new CookieJar();

      // 1. Public suffixes (`com`, `co.uk`, `github.io`, `pvt.k12.ma.us`)
      // Setting `Domain=github.io` from `https://alice.github.io/app` is a cross-registrable PSL suffix:
      // RFC 6265 §5.3 step 5 rejects non-identical PSL `Domain`, and even if `Domain` equals the host
      // itself it becomes host-only — never readable by `https://bob.github.io/`!
      // 1. Full PSL enforcement (`tldts` ICANN + Private): each suffix MUST originate from a hostname
      //    beneath that exact suffix (`R3-P0-02`)!
      const now = Date.now();
      jar.applySetCookies(
        new URL("https://alice.github.io/app"),
        ["psl_gh=leak1; Domain=github.io; Path=/", "valid_sub=ok1; Domain=alice.github.io; Path=/"],
        now,
      );
      jar.applySetCookies(
        new URL("https://shop.co.id/app"),
        ["psl_id=leak2; Domain=co.id; Path=/"],
        now,
      );
      jar.applySetCookies(
        new URL("https://site.co.uk/app"),
        ["psl_uk=leak3; Domain=co.uk; Path=/"],
        now,
      );
      jar.applySetCookies(
        new URL("https://site.com/app"),
        ["psl_tld=leak4; Domain=com; Path=/"],
        now,
      );
      jar.applySetCookies(
        new URL("https://school.pvt.k12.ma.us/app"),
        ["psl_us=leak5; Domain=pvt.k12.ma.us; Path=/"],
        now,
      );

      bunExpect(jar.getCookieHeader(new URL("https://bob.github.io/app"), now)).toBe("");
      bunExpect(jar.getCookieHeader(new URL("https://other.co.id/app"), now)).toBe("");
      bunExpect(jar.getCookieHeader(new URL("https://other.co.uk/app"), now)).toBe("");
      bunExpect(jar.getCookieHeader(new URL("https://example.com/app"), now)).toBe("");
      bunExpect(jar.getCookieHeader(new URL("https://other.pvt.k12.ma.us/app"), now)).toBe("");
      bunExpect(jar.getCookieHeader(new URL("https://sub.alice.github.io/app"), now)).toBe(
        "valid_sub=ok1",
      );

      // 2. CHIPS `Partitioned` cookie isolation AND partition-scoped deletion (`R3-P2-05`)
      const topA = new URL("https://shop-a.example/checkout");
      const topB = new URL("https://shop-b.example/checkout");
      const embeddedCdn = new URL("https://embed.cdn-provider.example/widget");

      // Insecure `Partitioned` cookie must be rejected per CHIPS spec
      jar.applySetCookies(
        new URL("http://embed.cdn-provider.example/widget"),
        ["bad_part=1; Path=/; Partitioned"],
        now,
        topA,
      );
      bunExpect(jar.getCookieHeader(embeddedCdn, now, topA)).toBe("");

      // Set identically named cookies in `topA`, `topB`, and unpartitioned
      jar.applySetCookies(
        embeddedCdn,
        ["__Host-chip=tenantA; Secure; Path=/; SameSite=None; Partitioned"],
        now,
        topA,
      );
      jar.applySetCookies(
        embeddedCdn,
        ["__Host-chip=tenantB; Secure; Path=/; SameSite=None; Partitioned"],
        now,
        topB,
      );
      jar.applySetCookies(embeddedCdn, ["__Host-chip=unpart; Secure; Path=/; SameSite=None"], now);
      bunExpect(jar.getCookieHeader(embeddedCdn, now, topA)).toContain("__Host-chip=tenantA");
      bunExpect(jar.getCookieHeader(embeddedCdn, now, topB)).toContain("__Host-chip=tenantB");
      bunExpect(jar.getCookieHeader(embeddedCdn, now, topB)).not.toContain("__Host-chip=tenantA");
      bunExpect(jar.getCookieHeader(embeddedCdn, now)).toBe("__Host-chip=unpart");

      // Expiring `__Host-chip` in `topA` MUST NOT delete `topB` or the unpartitioned cookie (`R3-P2-05`)!
      jar.applySetCookies(
        embeddedCdn,
        ["__Host-chip=; Secure; Path=/; SameSite=None; Partitioned; Max-Age=0"],
        now,
        topA,
      );
      bunExpect(jar.getCookieHeader(embeddedCdn, now, topA)).not.toContain("__Host-chip=tenantA");
      bunExpect(jar.getCookieHeader(embeddedCdn, now, topB)).toContain("__Host-chip=tenantB");
      bunExpect(jar.getCookieHeader(embeddedCdn, now)).toBe("__Host-chip=unpart");
    },
  );

  bunTest(
    "R2-P1-01 & R2-P2-07: >32 MiB multi-byte UTF-8 request succeeds via chunked upload, >256 MiB fails fast, and quoted JSON credentials redact cleanly",
    async () => {
      // Quoted JSON AND YAML unquoted-key + quoted-value redaction (`R2-P2-07` & `R3-P2-06`)
      const dirtyJson = JSON.stringify({
        headers: {
          Authorization: "Bearer super_secret_jwt_123",
          Cookie: "sid=abc123; csrf=xyz789",
          "X-Api-Key": "ak_live_9999",
        },
        nested: {
          secret: 'val_with_"escaped"_quotes',
          safeField: "keep-me",
        },
      });
      const redacted = redactSensitiveNative(dirtyJson);
      bunExpect(redacted).not.toContain("super_secret_jwt_123");
      bunExpect(redacted).not.toContain("sid=abc123");
      bunExpect(redacted).not.toContain("ak_live_9999");
      bunExpect(redacted).not.toContain("escaped");
      bunExpect(redacted).toContain("keep-me");
      bunExpect(redacted).toContain("[REDACTED]");

      const dirtyYaml = "Cookie: \"sid=yaml_private_val\"\nAuthorization: 'Bearer yaml_tok_888'\n";
      const redactedYaml = redactSensitiveNative(dirtyYaml);
      bunExpect(redactedYaml).not.toContain("yaml_private_val");
      bunExpect(redactedYaml).not.toContain("yaml_tok_888");
      bunExpect(redactedYaml).toContain("[REDACTED]");

      // Real >32 MiB (`33,554,433`+ UTF-8 bytes) `OpEval` returning length & sentinels (`R3-P1-01`),
      // PLUS oversized `OpCancel` rejected with `ERR_PROTOCOL`!
      const engine = new NativeEngine({
        renderer_limit: 1,
        warm_target: 1,
        microkernel_source: MICROKERNEL_SOURCE,
      });
      try {
        const { port, ctx, page } = await leaseDirectPage(engine);
        const hugeEmoji = `A${"😀".repeat(8_400_000)}Z`;
        bunExpect(new TextEncoder().encode(hugeEmoji).byteLength).toBeGreaterThan(
          32 * 1024 * 1024 + 1,
        );

        const evalRes = await page.evaluate(
          (s: string) => ({
            len: s.length,
            head: s.slice(0, 3),
            tail: s.slice(-3),
          }),
          hugeEmoji,
        );
        bunExpect(evalRes.len).toBe(hugeEmoji.length);
        bunExpect(evalRes.head).toBe("A😀");
        bunExpect(evalRes.tail).toBe("😀Z");

        // Oversized chunked `OpCancel` (>16 MiB control limit) must be rejected (`R3-P1-01`)!
        let cancelBigErr: Error | null = null;
        try {
          await port.requestJson({
            opcode: Opcode.OpCancel,
            timeoutMs: 5_000,
            body: { targetReqId: 999_999, pad: "x".repeat(17 * 1024 * 1024) },
          });
        } catch (err) {
          cancelBigErr = err as Error;
        }
        bunExpect(cancelBigErr).not.toBeNull();

        // `> 256 MiB` (`268,435,457` B) must reject immediately without hanging in backpressure
        const tooLarge = new Uint8Array(256 * 1024 * 1024 + 1);
        let oversizeErr: Error | null = null;
        try {
          await port.requestRaw({
            opcode: Opcode.OpCancel,
            payload: tooLarge,
            timeoutMs: 2_000,
          });
        } catch (err) {
          oversizeErr = err as Error;
        }
        bunExpect(oversizeErr).not.toBeNull();
        bunExpect(oversizeErr!.message).toMatch(/256 MiB|Oversize|exceeds/i);
        await ctx.close();
        port.close();
      } finally {
        engine.shutdown();
      }
    },
  );

  bunTest(
    "R2-P1-04: startup hard cap 0 throws InsufficientResourceError, runtime DRAIN returns 0 admission, and 30s DRAIN throws ResourceExhaustedError",
    async () => {
      // 1. Startup `total_mem_mb: 128` -> `c_hard === 0` -> `InsufficientResourceError`
      let startupErr: Error | null = null;
      try {
        const bad = new NativeEngine({
          lazy_browser: true,
          cpu_cores: 4,
          total_mem_mb: 128,
          global_workers_cap: 2,
        });
        bad.shutdown();
      } catch (err) {
        startupErr = err as Error;
      }
      bunExpect(startupErr).not.toBeNull();
      bunExpect(startupErr!.message).toContain("InsufficientResourceError");

      // 2. Runtime `DRAIN` (`m_ratio >= 0.85`) preserves `0` admission and escalates to `ResourceExhaustedError` after 30s
      // Spawned subprocess ensures POSIX `environ` is visible to Rust FFI `std::env::var`.
      const ffiClientPath = join(import.meta.dir, "../src/ffi-client.ts");
      const probeScript = `
        import { NativeEngine } from ${JSON.stringify(ffiClientPath)};
        const eng = new NativeEngine({ lazy_browser: true, cpu_cores: 8, total_mem_mb: 16384, global_workers_cap: 4 });
        try {
          const cap1 = eng.recommendTargetConcurrency(2, 0, 0);
          let err2 = "";
          try {
            eng.recommendTargetConcurrency(0, 0, 0);
          } catch (e) {
            err2 = e instanceof Error ? e.message : String(e);
          }
          console.log(JSON.stringify({ cap1, err2 }));
        } finally {
          eng.shutdown();
        }
      `;
      const proc = Bun.spawn(["bun", "-e", probeScript], {
        env: {
          ...process.env,
          PLAYWEFT_FORCE_M_RATIO: "0.95",
          PLAYWEFT_SCHED_TICK_STEP_MS: "31000",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const code = await proc.exited;
      const out = await new Response(proc.stdout).text();
      const err = await new Response(proc.stderr).text();
      bunExpect(code).toBe(0);
      bunExpect(err.trim()).toBe("");
      const parsed = JSON.parse(out.trim()) as { cap1: number; err2: string };
      bunExpect(parsed.cap1).toBe(0);
      bunExpect(parsed.err2).toContain("ResourceExhaustedError");
    },
  );

  bunTest(
    "R2-P1-06 & R2-P1-07: failed beforeAll never false-passes on retry, timed-out test replaces quarantined slot and runs retries + remaining tests, and hanging teardown is bounded",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "pw-r2-lifecycle-"));
      try {
        // Sub-case A: permanently failing `beforeAll` with `retries: 1` MUST fail (never skip `beforeAll` on retry!)
        writeFileSync(
          join(dir, "playwright.config.ts"),
          `export default { testDir: ".", retries: 1, workers: 1, timeout: 400 };\n`,
        );
        writeFileSync(
          join(dir, "beforeall-fail.spec.ts"),
          `import { test, expect } from ${JSON.stringify(join(import.meta.dir, "../src/index.ts"))};
let hookCalls = 0;
test.describe("broken setup", () => {
  test.beforeAll(async () => {
    hookCalls += 1;
    throw new Error("beforeAll boom #" + hookCalls);
  });
  test("must not pass on retry", async () => {
    expect(1).toBe(1);
  });
});\n`,
        );
        const sumA = await runPlayweftSuite({ cwd: dir, fileFilters: ["beforeall-fail.spec.ts"] });
        bunExpect(sumA.passed).toBe(0);
        bunExpect(sumA.failed).toBe(1);

        // Sub-case B (`R3-P1-07`): non-cooperative timeout on attempt 1 schedules a post-timeout disk
        // corruption write at 260ms; real `worker.terminate()` MUST kill attempt 1's Bun Worker isolate
        // BEFORE 260ms so retry attempt 2 sees ZERO corruption, passes, AND test 2 still runs!
        const poisonFile = join(dir, "poison.flag");
        writeFileSync(
          join(dir, "timeout-recover.spec.ts"),
          `import { existsSync, writeFileSync } from "node:fs";
import { test, expect } from ${JSON.stringify(join(import.meta.dir, "../src/index.ts"))};
test.describe("ordered recovery", () => {
  test("first test hangs on attempt 1 then passes on retry without abandoned-timer corruption", async ({}, testInfo) => {
    if (testInfo.retry === 0) {
      setTimeout(() => {
        writeFileSync(${JSON.stringify(poisonFile)}, "CORRUPTED_BY_ATTEMPT_1");
      }, 260);
      await new Promise(() => {});
    }
    await Bun.sleep(150);
    expect(existsSync(${JSON.stringify(poisonFile)})).toBe(false);
    expect(testInfo.retry).toBe(1);
  });
  test("second test still runs and passes", async ({ page }) => {
    await page.setContent("<h1>Still Alive</h1>");
    await expect(page.locator("h1")).toHaveText("Still Alive");
  });
});\n`,
        );
        const sumB = await runPlayweftSuite({
          cwd: dir,
          fileFilters: ["timeout-recover.spec.ts"],
          timeout: 180,
          retries: 1,
          workers: 1,
          isolateWorkers: true,
        });
        bunExpect(sumB.passed).toBe(2);
        bunExpect(sumB.flaky).toBe(1);
        bunExpect(sumB.failed).toBe(0);
        bunExpect(sumB.passed + sumB.failed + sumB.skipped).toBe(2);
        bunExpect(existsSync(poisonFile)).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  bunTest(
    "R2-P1-08 & R2-P1-11: same worker fixture name is isolated across projects & test.extend definitions, and primary filters/shards preserve setup dependencies",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "pw-r2-projects-"));
      try {
        const indexEntry = join(import.meta.dir, "../src/index.ts");
        writeFileSync(
          join(dir, "playwright.config.ts"),
          `export default {
  testDir: ".",
  workers: 1,
  projects: [
    { name: "setup", testMatch: "auth.setup.ts", use: { tenant: "setup" } },
    { name: "tenant-alpha", dependencies: ["setup"], testMatch: "*.ui.spec.ts", use: { extraHTTPHeaders: { "x-proj": "alpha" } } },
    { name: "tenant-beta", dependencies: ["setup"], testMatch: "*.ui.spec.ts", use: { extraHTTPHeaders: { "x-proj": "beta" } } },
  ],
};\n`,
        );
        const eventsFile = join(dir, "events.log");
        writeFileSync(
          join(dir, "auth.setup.ts"),
          `import { appendFileSync } from "node:fs";
import { test, expect } from ${JSON.stringify(indexEntry)};
test("seed auth", async () => {
  appendFileSync(${JSON.stringify(eventsFile)}, "setup-ran\\n");
  expect(true).toBe(true);
});\n`,
        );
        writeFileSync(
          join(dir, "first.ui.spec.ts"),
          `import { appendFileSync, readFileSync } from "node:fs";
import { test as base, expect } from ${JSON.stringify(indexEntry)};

const testA = base.extend<{}, { sharedToken: string }>({
  sharedToken: [async ({}, use, info) => {
    const val = "defA:" + info.project.name;
    appendFileSync(${JSON.stringify(eventsFile)}, "init:" + val + "\\n");
    await use(val);
    appendFileSync(${JSON.stringify(eventsFile)}, "teardown:" + val + "\\n");
  }, { scope: "worker" }],
});

const testB = base.extend<{}, { sharedToken: string }>({
  sharedToken: [async ({}, use, info) => {
    const val = "defB:" + info.project.name;
    appendFileSync(${JSON.stringify(eventsFile)}, "init:" + val + "\\n");
    await use(val);
    appendFileSync(${JSON.stringify(eventsFile)}, "teardown:" + val + "\\n");
  }, { scope: "worker" }],
});

testA("alpha/beta defA check", async ({ sharedToken }, info) => {
  const lines = readFileSync(${JSON.stringify(eventsFile)}, "utf8").trim().split("\\n");
  expect(lines[0]).toBe("setup-ran");
  expect(sharedToken).toBe("defA:" + info.project.name);
});

testB("alpha/beta defB check", async ({ sharedToken }, info) => {
  expect(sharedToken).toBe("defB:" + info.project.name);
});\n`,
        );
        writeFileSync(
          join(dir, "second.ui.spec.ts"),
          `import { readFileSync } from "node:fs";
import { test, expect } from ${JSON.stringify(indexEntry)};
test("shard 2 target", async () => {
  const lines = readFileSync(${JSON.stringify(eventsFile)}, "utf8").trim().split("\\n");
  expect(lines).toContain("setup-ran");
});\n`,
        );

        // 1. Filtering to `first.ui.spec.ts` + `--grep def` MUST still run `auth.setup.ts` first AND isolate `sharedToken` across `tenant-alpha`, `tenant-beta`, `testA`, and `testB`!
        const sum1 = await runPlayweftSuite({
          cwd: dir,
          fileFilters: ["first.ui.spec.ts"],
          grep: /def[AB] check/,
        });
        bunExpect(sum1.failed).toBe(0);
        bunExpect(sum1.passed).toBe(5); // 1 setup + 2 projects x 2 tests

        // 2. Sharding `--shard=2/2` where `auth.setup.ts` alone would fall in shard 1 MUST still run `setup` before `second.ui.spec.ts`!
        rmSync(eventsFile, { force: true });
        const sum2 = await runPlayweftSuite({
          cwd: dir,
          shard: { index: 2, total: 2 },
        });
        bunExpect(sum2.failed).toBe(0);
        bunExpect(sum2.passed).toBe(3); // 1 setup + 2 projects x 1 sharded file
        bunExpect(readFileSync(eventsFile, "utf8").trim().split("\n")[0]).toBe("setup-ran");

        // 3. A `--grep` matching zero primary tests must NOT run `setup` and must fail with `No tests found`!
        rmSync(eventsFile, { force: true });
        let emptyErr: Error | null = null;
        try {
          await runPlayweftSuite({
            cwd: dir,
            grep: /completely_nonexistent_test_xyz/,
          });
        } catch (err) {
          emptyErr = err as Error;
        }
        bunExpect(emptyErr).not.toBeNull();
        bunExpect(emptyErr!.message).toContain("No tests found");
        bunExpect(existsSync(eventsFile)).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  bunTest(
    "R2-P1-10 & R2-P1-12 & R2-P2-08: negative ARIA snapshots fail on hierarchy/order/multiplicity, async route error drains before close, and post-hover strict violation fails fast",
    async () => {
      const engine = new NativeEngine({
        renderer_limit: 1,
        warm_target: 1,
        microkernel_source: MICROKERNEL_SOURCE,
      });
      try {
        const { port, ctx, page } = await leaseDirectPage(engine);
        await page.setContent(`
          <main>
            <h1>First Heading</h1>
            <h2>Second Heading</h2>
            <ul>
              <li>Only One</li>
            </ul>
            <button type="button">Save</button>
          </main>
          <nav aria-label="Primary"></nav>
        `);

        // Positive structured ARIA tree match passes
        await pwExpect(page.locator("main")).toMatchAriaSnapshot(`
          - heading "First Heading" [level=1]
          - heading "Second Heading" [level=2]
          - list:
            - listitem: Only One
          - button "Save"
        `);

        // Negative 1: wrong parent hierarchy (`button "Save"` is inside `main`, NOT `navigation`!)
        let hierErr: Error | null = null;
        try {
          await pwExpect(page.locator("body")).toMatchAriaSnapshot(
            `- navigation "Primary":\n  - button "Save"`,
            { timeout: 250 },
          );
        } catch (err) {
          hierErr = err as Error;
        }
        bunExpect(hierErr).not.toBeNull();

        // Negative 2: reversed sibling order (`Second Heading` before `First Heading`)
        let orderErr: Error | null = null;
        try {
          await pwExpect(page.locator("main")).toMatchAriaSnapshot(
            `- heading "Second Heading" [level=2]\n- heading "First Heading" [level=1]`,
            { timeout: 250 },
          );
        } catch (err) {
          orderErr = err as Error;
        }
        bunExpect(orderErr).not.toBeNull();

        // Negative 3: duplicate multiplicity (`2` identical listitems required when only `1` exists)
        let multErr: Error | null = null;
        try {
          await pwExpect(page.locator("main")).toMatchAriaSnapshot(
            `- list:\n  - listitem: Only One\n  - listitem: Only One`,
            { timeout: 250 },
          );
        } catch (err) {
          multErr = err as Error;
        }
        bunExpect(multErr).not.toBeNull();

        // Negative 4: malformed odd indentation throws `AriaSnapshotParseError`
        let syntaxErr: Error | null = null;
        try {
          await pwExpect(page.locator("main")).toMatchAriaSnapshot(
            `- list:\n   - listitem: Only One`,
            { timeout: 250 },
          );
        } catch (err) {
          syntaxErr = err as Error;
        }
        bunExpect(syntaxErr).not.toBeNull();
        bunExpect(syntaxErr!.message).toContain("AriaSnapshotParseError");

        // Post-hover strict-mode violation (`R2-P2-08`): hovering `.act` creates a second `.act` before physical click!
        await page.goto(`${origin}/hover-strict`);
        let strictErr: Error | null = null;
        try {
          await page.locator("button.act").click({ timeout: 1_500 });
        } catch (err) {
          strictErr = err as Error;
        }
        bunExpect(strictErr).not.toBeNull();
        bunExpect(strictErr!.message).toContain("StrictModeViolationError");

        // Async route handler failure after `route.fulfill()` is captured by `_drainActiveRoutes` (`R2-P1-10`)
        await page.route("**/async-route-err", async (route) => {
          await route.fulfill({ status: 200, body: "ok" });
          await Bun.sleep(40);
          throw new Error("delayed_route_handler_boom");
        });
        await page.evaluate(() => fetch("/async-route-err"));
        const drainedRouteErr = await page._drainActiveRoutes(1_000);
        bunExpect(drainedRouteErr).not.toBeNull();
        bunExpect(drainedRouteErr!.message).toContain("delayed_route_handler_boom");

        await ctx.close();
        port.close();
      } finally {
        engine.shutdown();
      }
    },
  );

  bunTest(
    "R2-P2-05 & R2-P2-06: nested iframe ElementHandle resolves true ownerFrame/contentFrame/evaluate/dispose, and browser-side target close rejects waitForResponse(timeout:0)",
    async () => {
      const engine = new NativeEngine({
        renderer_limit: 1,
        warm_target: 1,
        microkernel_source: MICROKERNEL_SOURCE,
      });
      try {
        const { port, ctx, page } = await leaseDirectPage(engine);
        await page.goto(`${origin}/nested-top`);

        const allFrames = await page.frames();
        bunExpect(allFrames.length).toBe(3);

        const outerFrame = allFrames.find((f) => f.parentFrame() === page.mainFrame())!;
        bunExpect(outerFrame).toBeDefined();
        const innerFrame = allFrames.find((f) => f.parentFrame() === outerFrame)!;
        bunExpect(innerFrame).toBeDefined();

        // Handle to `<iframe id="inner-if">` inside `outerFrame` (`depth 1 -> depth 2`)!
        const innerIframeHandle = await outerFrame.evaluateHandle(() =>
          document.querySelector("#inner-if"),
        );
        const innerIframeEl = innerIframeHandle.asElement();
        bunExpect(innerIframeEl).toBeInstanceOf(ElementHandle);
        bunExpect(await innerIframeEl!.ownerFrame()).toBe(outerFrame);
        bunExpect(await innerIframeEl!.contentFrame()).toBe(innerFrame);

        // Handle to `<button id="deep-btn">` inside `innerFrame` (`depth 2`)!
        const deepBtnHandle = await innerFrame.evaluateHandle(() =>
          document.querySelector("#deep-btn"),
        );
        const deepBtnEl = deepBtnHandle.asElement();
        bunExpect(deepBtnEl).toBeInstanceOf(ElementHandle);
        bunExpect(await deepBtnEl!.ownerFrame()).toBe(innerFrame);
        bunExpect(await deepBtnEl!.contentFrame()).toBeNull();
        const depthAttr = await deepBtnEl!.evaluate((el: Element) => el.getAttribute("data-depth"));
        bunExpect(depthAttr).toBe("2");

        await innerIframeEl!.dispose();
        await deepBtnEl!.dispose();

        // Browser-originated crash (`Page.crash`) must immediately reject `waitForResponse(..., { timeout: 0 })` (`R2-P2-05`)!
        const waitErrPromise = page.waitForResponse("**/never-arrives", { timeout: 0 }).then(
          () => null,
          (err: Error) => err,
        );
        await Bun.sleep(40);
        void port
          .requestJson({
            opcode: Opcode.OpCdpPassthrough,
            slotId: page.slotId,
            slotGen: page.slotGen,
            timeoutMs: 500,
            body: { method: "Page.crash", params: {}, usePageSession: true },
          })
          .catch(() => {});

        const waitErr = await waitErrPromise;
        bunExpect(waitErr).not.toBeNull();
        bunExpect(waitErr!.message).toContain("TargetCrashedError");

        // `R3-P1-02`: After browser-side crash, `ctx.close()` MUST still release the native lease on the
        // SAME still-open `port` so a subsequent `OpCtxLease` on the 1-slot engine succeeds immediately!
        await ctx.close();
        const { value: nextLease } = await port.requestJson<{
          slotId: number;
          slotGen: number;
          browserContextId: string;
        }>({
          opcode: Opcode.OpCtxLease,
          timeoutMs: 5_000,
          body: {
            viewport_width: 1280,
            viewport_height: 720,
            device_scale_factor: 1,
            is_mobile: false,
            has_touch: false,
            user_agent: null,
            timezone_id: null,
            offline: false,
            extra_http_headers: null,
            http_credentials: null,
          },
        });
        bunExpect(nextLease.browserContextId.length).toBeGreaterThan(0);
        await port.requestJson({
          opcode: Opcode.OpCtxRelease,
          slotId: nextLease.slotId,
          slotGen: nextLease.slotGen,
        });
        port.close();
      } finally {
        engine.shutdown();
      }
    },
  );

  bunTest(
    "R2-P2-02 & R2-P1-11: notify socket close falls back cleanly, browser-bound page.request filters cookies, and empty dependency setup fails explicitly",
    async () => {
      // 1. Empty dependency setup project throws explicitly (`R2-P1-11`)
      const emptyDir = mkdtempSync(join(tmpdir(), "pw-r2-empty-dep-"));
      try {
        const indexEntry = join(import.meta.dir, "../src/index.ts");
        writeFileSync(
          join(emptyDir, "playwright.config.ts"),
          `export default {
  testDir: ".",
  projects: [
    { name: "empty-setup", testMatch: "nonexistent.setup.ts" },
    { name: "ui", dependencies: ["empty-setup"], testMatch: "*.spec.ts" },
  ],
};\n`,
        );
        writeFileSync(
          join(emptyDir, "app.spec.ts"),
          `import { test, expect } from ${JSON.stringify(indexEntry)};
test("needs setup", async () => { expect(1).toBe(1); });\n`,
        );
        let depErr: Error | null = null;
        try {
          await runPlayweftSuite({ cwd: emptyDir });
        } catch (err) {
          depErr = err as Error;
        }
        bunExpect(depErr).not.toBeNull();
        bunExpect(depErr!.message).toContain("empty-setup");
        const emptyPass = await runPlayweftSuite({
          cwd: emptyDir,
          grep: /no_match_anywhere/,
          passWithNoTests: true,
        });
        bunExpect(emptyPass.passed).toBe(0);
        bunExpect(emptyPass.failed).toBe(0);

        // Also verify `test.only` filtering & `forbidOnly` enforcement (`runner.ts` lines 766-781)
        const onlyDir = mkdtempSync(join(tmpdir(), "pw-r2-only-"));
        try {
          writeFileSync(
            join(onlyDir, "only.spec.ts"),
            `import { test, expect } from ${JSON.stringify(indexEntry)};
test.only("focused test", async () => { expect(1).toBe(1); });
test("ignored sibling", async () => { expect(1).toBe(2); });\n`,
          );
          writeFileSync(
            join(onlyDir, "playwright.config.ts"),
            `export default { testDir: ".", projects: [{ name: "ui", testMatch: "only.spec.ts" }] };\n`,
          );
          let forbidErr: Error | null = null;
          try {
            await runPlayweftSuite({ cwd: onlyDir, forbidOnly: true });
          } catch (err) {
            forbidErr = err as Error;
          }
          bunExpect(forbidErr).not.toBeNull();
          const prevCi = process.env.CI;
          delete process.env.CI;
          try {
            const onlySum = await runPlayweftSuite({ cwd: onlyDir });
            bunExpect(onlySum.passed).toBe(1);
            bunExpect(onlySum.failed).toBe(0);
          } finally {
            if (prevCi !== undefined) process.env.CI = prevCi;
          }
        } finally {
          rmSync(onlyDir, { recursive: true, force: true });
        }
      } finally {
        rmSync(emptyDir, { recursive: true, force: true });
      }

      // 2. Notify socket failure falls back cleanly (`R2-P2-02`) + browser-bound `page.request` + frame hierarchy + unrouteAll
      const engine = new NativeEngine({
        renderer_limit: 1,
        warm_target: 1,
        microkernel_source: MICROKERNEL_SOURCE,
      });
      try {
        const { port, ctx, page } = await leaseDirectPage(engine);
        await page.goto(`${origin}/nested-top`);
        await page.frames();
        bunExpect(page.mainFrame().childFrames().length).toBe(1);
        bunExpect(page.mainFrame().childFrames()[0]!.childFrames().length).toBe(1);

        // Browser-bound `page.request` with `context.addCookies` + `unrouteAll` + expect/input/clock coverage
        await ctx.addCookies([{ name: "ctx_tok", value: "v1", url: origin }]);
        const apiRes = await page.request.get("/cached-counter");
        await pwExpect(apiRes).toBeOK();
        const notFoundRes = await page.request.get("/definitely-404");
        bunExpect(notFoundRes.ok()).toBe(true);
        await pwExpect(page).toHaveURL(/\/nested-top$/);
        await pwExpect(page).toHaveURL("/nested-top");
        await pwExpect(page).toHaveTitle(/.*/);
        let urlFail: Error | null = null;
        try {
          await pwExpect(page).toHaveURL(/\/never-matches-url$/, { timeout: 60 });
        } catch (err) {
          urlFail = err as Error;
        }
        bunExpect(urlFail).not.toBeNull();

        let seenResp = 0;
        const onResp = () => {
          seenResp += 1;
        };
        page.once("response", onResp);
        page.off("response", onResp);
        await page.mouse.move(10, 10);
        await page.mouse.click(10, 10);
        await page.keyboard.press("Escape");
        await page.clock.setFixedTime(Date.now());
        await page.clock.fastForward(100);
        await page.waitForFunction(() => document.readyState === "complete");
        const h1Handles = await page.locator("h1").elementHandles();
        bunExpect(h1Handles.length).toBe(1);
        bunExpect(await h1Handles[0]!.isVisible()).toBe(true);
        await h1Handles[0]!.dispose();
        const png = await page.screenshot();
        bunExpect(png.byteLength).toBeGreaterThan(100);
        bunExpect(seenResp).toBe(0);

        await page.route("**/temp-route", (r) => r.fulfill({ status: 200, body: "mocked" }));
        await page.unrouteAll({ behavior: "wait" });
        await page.waitForLoadState("networkidle");
        await page.waitForURL(/\/nested-top$/, { timeout: 500 });
        await page.waitForEvent("console", { timeout: 40 }).catch(() => {});
        await page.reload();
        await page.setViewportSize({ width: 1024, height: 768 });
        bunExpect(page.viewportSize()).toEqual({ width: 1024, height: 768 });
        await page.emulateMedia({ colorScheme: "dark" });
        await page.goto(`${origin}/page-cache-host`);
        await page.goBack();
        await page.goForward();
        bunExpect(Array.isArray(await page.consoleMessages())).toBe(true);
        bunExpect(Array.isArray(await page.pageErrors())).toBe(true);
        bunExpect((await ctx.cookies()).length).toBeGreaterThanOrEqual(1);
        await ctx.clearCookies();
        bunExpect((await ctx.cookies()).length).toBe(0);

        // Trigger notify socket close and verify port seamlessly falls back to polling for subsequent requests!
        (port as any).notifySocket?.destroy();
        await Bun.sleep(20);
        const titleAfterFallback = await page.title();
        bunExpect(typeof titleAfterFallback).toBe("string");

        await ctx.close();
        port.close();
      } finally {
        engine.shutdown();
      }
    },
  );

  bunTest(
    "R3-P1-07/09/10: in-process worker-lane protocol, stale ElementHandle rejection across navigation, and RouteDrainTimeoutError",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "pw-r3-lane-inproc-"));
      const playweftEntry = join(import.meta.dir, "../src/index.ts");
      const engine = new NativeEngine({
        renderer_limit: 1,
        warm_target: 1,
        microkernel_source: MICROKERNEL_SOURCE,
      });
      try {
        // 1. Exercise `createWorkerLaneHandler` end-to-end on the main isolate
        const specPath = join(dir, "inproc-matrix.spec.ts");
        writeFileSync(
          specPath,
          `import { test as base, expect } from ${JSON.stringify(playweftEntry)};
           const test = base.extend<{ wTag: string; badTd: string; noUse: string; badWorkerTd: string }, { wTag: string; badWorkerTd: string }>({
             wTag: [async ({}, use) => { await use("lane-worker"); }, { scope: "worker" }],
             badWorkerTd: [async ({}, use) => { await use("bw"); throw new Error("worker-td-boom"); }, { scope: "worker" }],
             badTd: async ({}, use) => { await use("x"); throw new Error("td-boom"); },
             noUse: async () => {},
           });
           test.describe("lane suite", () => {
             let hookCount = 0;
             test.beforeAll(() => { hookCount += 1; });
             test.afterAll(() => { hookCount += 1; });
             test.beforeEach(() => { hookCount += 1; });
             test.afterEach(() => { hookCount += 1; });
             test("covers locator, page, and expect matrix", async ({ page, context, wTag }) => {
               expect(wTag).toBe("lane-worker");
               expect(hookCount).toBeGreaterThanOrEqual(2);
               await page.setContent(\`
                 <main>
                   <h1>Title</h1>
                   <label for="n">Name</label>
                   <input id="n" placeholder="Enter name" title="NameInput" data-testid="name-box" />
                   <input id="c" type="checkbox" />
                   <select id="s"><option value="a">Alpha</option><option value="b">Beta</option></select>
                   <button type="button" id="b" class="btn primary">Go</button>
                   <img alt="Hero" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" />
                   <ul id="list"><li>One</li><li>Two</li></ul>
                 </main>
               \`);
               await expect(page.getByRole("heading", { name: "Title" })).toBeVisible();
               await expect(page.getByText("Title")).toHaveText("Title");
               await expect(page.getByText("Tit")).toContainText("Tit");
               await expect(page.getByLabel("Name")).toBeEnabled();
               await expect(page.getByPlaceholder("Enter name")).toBeEditable();
               await expect(page.getByTitle("NameInput")).toHaveAttribute("id", "n");
               await expect(page.getByTestId("name-box")).toBeInViewport();
               await expect(page.getByAltText("Hero")).toBeVisible();
               await page.getByTestId("name-box").fill("Alice");
               await expect(page.getByTestId("name-box")).toHaveValue("Alice");
               await page.getByTestId("name-box").clear();
               await page.getByTestId("name-box").type("Bob");
               await page.getByTestId("name-box").press("End");
               await page.getByTestId("name-box").focus();
               await expect(page.getByTestId("name-box")).toBeFocused();
               await page.getByTestId("name-box").blur();
               await page.locator("#c").check();
               await expect(page.locator("#c")).toBeChecked();
               await page.locator("#c").uncheck();
               await expect(page.locator("#c")).toBeChecked({ checked: false });
               await page.locator("#c").setChecked(true);
               await page.locator("#c").setChecked(false);
               await expect(page.locator("#c")).toBeChecked({ indeterminate: false });
               await expect(page.locator("#c")).toBeChecked({ checked: true, indeterminate: true }).catch(() => {});
               await page.locator("#s").selectOption("b");
               await expect(page.locator("#s")).toHaveValue("b");
               await page.locator("#s").selectOption({ value: "a", label: "Alpha", index: 0 });
               const optHandles = await page.locator("#s option").elementHandles();
               await page.locator("#s").selectOption(optHandles[1]!);
               for (const h of optHandles) await h.dispose();
               await page.locator("#s").selectOption(null);
               await page.locator("#s").selectOption("b");
               await page.locator("#n").fill(123 as any).catch(() => {});
               await page.locator("#s").selectOption([null as any]).catch(() => {});
               await page.locator("#s").selectOption(12 as any).catch(() => {});
               await page.locator("#s").selectOption({ value: 12 as any }).catch(() => {});
               await page.locator("#s").selectOption({ label: 12 as any }).catch(() => {});
               await page.locator("#s").selectOption({ index: "1" as any }).catch(() => {});
               expect(await page.locator("#b").isHidden()).toBe(false);
               expect(await page.locator("#b").innerHTML()).toBe("Go");
               const locEh = await page.locator("#b").evaluateHandle((el) => el);
               expect(locEh.asElement()).not.toBeNull();
               await locEh.dispose();
               const locJh = await page.locator("#b").evaluateHandle((el) => ({ tag: el.tagName }));
               expect(await locJh.jsonValue()).toEqual({ tag: "BUTTON" });
               await locJh.dispose();
               await expect(page).toMatchAriaSnapshot("- heading \\"Title\\"");
               await expect(page.locator("#b")).toBeVisible({ visible: true });
               await expect(page.locator("#nope")).toBeVisible({ visible: false });
               await expect(page.locator("#b")).toBeEnabled({ enabled: true });
               await expect(page.locator("#n")).toBeEditable({ editable: true });
               await expect(page.locator("#n")).not.toBeEmpty();
               const mf0 = page.mainFrame();
               expect(await mf0.getByRole("heading", { name: "Title" }).count()).toBe(1);
               expect(await mf0.getByText("Title").count()).toBe(1);
               expect(await mf0.getByLabel("Name").count()).toBe(1);
               expect(await mf0.getByPlaceholder("Enter name").count()).toBe(1);
               expect(await mf0.getByTestId("name-box").count()).toBe(1);
               expect(await mf0.getByAltText("Hero").count()).toBe(1);
               expect(await mf0.getByTitle("NameInput").count()).toBe(1);
               await context.addCookies([{ name: "ck_sub", value: "v1", domain: ".foo.com", path: "/api", sameSite: "Lax", secure: true }]);
               expect((await context.cookies("https://sub.foo.com/api/x")).length).toBe(1);
               expect((await context.cookies([])).length).toBe(0);
               await page.route(/inproc-rx-tmp/, (r) => r.continue());
               await page.unroute(/inproc-rx-tmp/);
               await context.route(/inproc-ctx-rx/, (r) => r.continue());
               await context.unroute(/inproc-ctx-rx/);
               await page.locator("#b").hover();
               await page.locator("#b").click();
               await page.locator("#b").dblclick();
               await page.locator("#list li").first().scrollIntoViewIfNeeded();
               await expect(page.locator("#list li")).toHaveCount(2);
               await expect(page.locator("#list li")).toHaveText(["One", "Two"]);
               await expect(page.locator("#list li")).toContainText(["On", "Tw"]);
               expect(await page.locator("#list li").last().textContent()).toBe("Two");
               expect(await page.locator("#list li").nth(0).innerText()).toBe("One");
               expect(await page.locator("#list li").allTextContents()).toEqual(["One", "Two"]);
               expect(await page.locator("#list li").allInnerTexts()).toEqual(["One", "Two"]);
               expect((await page.locator("#list li").all()).length).toBe(2);
               expect(await page.locator("#b").getAttribute("id")).toBe("b");
               expect(await page.locator("#n").inputValue()).toBe("Bob");
               expect(await page.locator("#b").isVisible()).toBe(true);
               expect(await page.locator("#b").isEnabled()).toBe(true);
               expect(await page.locator("#b").isDisabled()).toBe(false);
               expect(await page.locator("#c").isChecked()).toBe(false);
               expect(await page.locator("#n").isEditable()).toBe(true);
               expect(await page.locator("#b").boundingBox()).not.toBeNull();
               await page.locator("#b").tap();
               await page.locator("#b").dispatchEvent("click");
               await page.locator("#b").waitFor({ state: "visible" });
               await page.locator("#nope").waitFor({ state: "detached" });
               await expect(page.locator("main")).toMatchAriaSnapshot("- heading \\"Title\\"");
               expect(await page.locator("#list li").filter({ hasText: "One" }).count()).toBe(1);
               expect(await page.locator("#b").and(page.locator("button")).count()).toBe(1);
               expect(await page.locator("#nope").or(page.locator("#b")).count()).toBe(1);
               await expect(page.locator("#b")).toHaveClass(/btn/);
               await expect(page.locator("#b")).toHaveClass(["btn primary"]);
               await expect(page.locator("#b")).toContainClass("btn");
               await expect(page.locator("#b")).toContainClass(["btn primary"]);
               await expect(page.locator("#b")).toHaveAttribute("id");
               await expect(page.locator("#b")).toHaveCSS("display", /.+/);
               await expect(page.locator("#nope")).toBeHidden();
               await expect(page.locator("#b")).not.toBeDisabled();
               await page.evaluate(() => {
                 const dis = document.createElement("button");
                 dis.id = "dis";
                 dis.disabled = true;
                 document.body.appendChild(dis);
               });
               await expect(page.locator("#dis")).toBeDisabled();
               expect(() => expect(page.locator("#b")).toContainClass(/bad/ as any)).toThrow(TypeError);
               let badUrl = false;
               try { await (expect(page.locator("#b")) as any).toHaveURL(/x/); } catch { badUrl = true; }
               expect(badUrl).toBe(true);
               let badTitle = false;
               try { await (expect(page.locator("#b")) as any).toHaveTitle(/x/); } catch { badTitle = true; }
               expect(badTitle).toBe(true);
               let badOk = false;
               try { await (expect(page) as any).toBeOK(); } catch { badOk = true; }
               expect(badOk).toBe(true);
               await expect(page.locator("#b")).toHaveText(/Go/);
               await expect(page.locator("#b")).toContainText(/G/);
               expect(await page.content()).toContain("Title");
               expect(await page.locator("#b").evaluate((el) => el.id)).toBe("b");
               expect(await page.locator("#list li").evaluateAll((els) => els.length)).toBe(2);
               const jh = await page.evaluateHandle(() => ({ ok: 42 }));
               expect(jh.asElement()).toBeNull();
               expect(await jh.jsonValue()).toEqual({ ok: 42 });
               await jh.dispose();
               await page.mouse.move(5, 5);
               await page.mouse.click(5, 5);
               await page.keyboard.type("a");
               await page.keyboard.press("Escape");
               await page.clock.runFor(50);
               await page.waitForTimeout(5);
               await context.addInitScript(() => { (window as any).__inprocInit = 1; });
               await page.route("**/inproc-mock", (r) => r.fulfill({ status: 200, body: "mock" }));
               await page.goto(${JSON.stringify(`${origin}/nested-top`)});
               const respP = page.waitForResponse("**/inproc-mock");
               const reqP = page.waitForRequest("**/inproc-mock");
               await page.evaluate(() => fetch("/inproc-mock").then((r) => r.text()));
               const [mockResp, mockReq] = await Promise.all([respP, reqP]);
               expect(mockResp.status()).toBe(200);
               expect(mockReq.url()).toContain("/inproc-mock");
               await page.unroute("**/inproc-mock");
               await context.route("**/inproc-abort", (r) => r.abort("failed"));
               await page.evaluate(() => fetch("/inproc-abort").catch(() => "aborted"));
               await context.unroute("**/inproc-abort");
               const realRespP = page.waitForResponse((r) => r.url().includes("/cached-counter"));
               const realReqP = page.waitForRequest(new RegExp("/cached-counter$"));
               await page.evaluate(() => fetch("/cached-counter").then((r) => r.text()));
               const [realResp, realReq] = await Promise.all([realRespP, realReqP]);
               expect(realReq.method()).toBe("GET");
               expect(await realResp.text()).toContain("hit");
               const mf = page.mainFrame();
               expect(mf.page()).toBe(page);
               expect(await mf.url()).toContain("/nested-top");
               expect(typeof (await mf.title())).toBe("string");
               expect(await mf.content()).toContain("html");
               expect(await mf.locator("h1").count()).toBe(1);
               const fh = await mf.evaluateHandle(() => ({ f: 1 }));
               await fh.dispose();
               const childFrames = (await page.frames()).filter((f) => f !== mf);
               expect(childFrames.length).toBeGreaterThanOrEqual(1);
               expect(await childFrames[0]!.url()).toContain("/nested-outer");
               for (const fn of ["getByRole", "getByText", "getByLabel", "getByPlaceholder", "getByTestId", "getByAltText", "getByTitle"] as const) {
                 let threwChild = false;
                 try { (childFrames[0] as any)[fn]("x"); } catch { threwChild = true; }
                 expect(threwChild).toBe(true);
               }
               await page.evaluate(() => history.pushState({}, "", "/nested-top#step2"));
               await page.goBack();
               await page.goForward();
               await page.goBack();
               await page.evaluate(() => console.log("inproc-console"));
               await page.evaluate(() => { setTimeout(() => { throw new Error("inproc-pageerr"); }, 0); });
               await page.waitForTimeout(20);
               const sc1 = await page.request.get(${JSON.stringify(`${origin}/set-cookie-inproc`)});
               expect(sc1.status()).toBe(200);
               const sc2 = await page.request.get(${JSON.stringify(`${origin}/set-cookie-inproc`)});
               expect(await sc2.text()).toContain("inproc_a=val1");
               await page.waitForURL(/nested-top/);
               await page.waitForLoadState("domcontentloaded");
               await page.waitForFunction(() => document.readyState === "complete");
               await page.waitForRequest("**/never-fires", { timeout: 25 }).catch(() => {});
               await page.waitForResponse("**/never-fires", { timeout: 25 }).catch(() => {});
               await page.waitForEvent("console", { timeout: 25 }).catch(() => {});
               await page.waitForURL(/never-matches-url/, { timeout: 25 }).catch(() => {});
               expect(await page.goto("about:blank")).toBeNull();
               expect(context.pages().length).toBeGreaterThanOrEqual(1);
             });
             test("worker td hook", async ({ badWorkerTd }) => {
               expect(badWorkerTd).toBe("bw");
             });
             test("route error and close", async ({ page }) => {
               await page.route("**/throw-route", () => { throw new Error("route-err-inproc"); });
               await page.goto(${JSON.stringify(`${origin}/nested-top`)});
               await page.evaluate(() => fetch("/throw-route").catch(() => {}));
               await page.close();
             });
             test("runtime skip branch", async () => {
               test.skip(true, "skip-reason");
             });
             test("slow branch", async () => {
               test.slow();
               expect(1).toBe(1);
             });
             test("bad teardown branch", async ({ badTd }) => {
               expect(badTd).toBe("x");
             });
             test("missing use branch", async ({ noUse }) => {
               expect(noUse).toBeUndefined();
             });
             test("timeout branch", async () => {
               test.setTimeout(30);
               await new Promise((r) => setTimeout(r, 150));
             });
             test.fixme("static fixme branch", async () => {
               expect(1).toBe(2);
             });
             test("intentional failure produces diagnostic", async ({ page }) => {
               await page.setContent("<div>only</div>");
               await expect(page.locator("#missing-inproc")).toBeVisible({ timeout: 50 });
             });
           });
           test.describe("outer unwind suite", () => {
             test.beforeAll(() => {});
             test.afterAll(() => {});
             test.describe("failing hooks suite", () => {
               test.beforeAll(() => { throw new Error("beforeall-inproc-boom"); });
               test.afterAll(() => { throw new Error("afterall-inproc-boom"); });
               test("blocked by beforeAll", async () => { expect(1).toBe(1); });
             });
           });
           test.describe("clean-lane request afterEach", () => {
             test.afterEach(async ({ request }, info) => {
               info.setTimeout(2_000);
               await request.get(${JSON.stringify(`${origin}/page-cache-host`)});
             });
             test("clean request hook target", async () => { expect(1).toBe(1); });
           });
           test.describe("poisoned page afterEach", () => {
             test.afterEach(async ({ page }) => {
               await page.title();
             });
             test("poisoned page hook target", async () => { expect(1).toBe(1); });
           });\n`,
        );

        const collected = await collectTestsFromFile(specPath);
        const responses: LaneResponse[] = [];
        const handler = createWorkerLaneHandler((r) => responses.push(r));

        // Uninitialized run_case returns error response cleanly
        await handler({
          type: "run_case",
          reqId: 1,
          unit: {
            projectIdx: 0,
            projectName: "chromium",
            projectTimeout: 5_000,
            projectUse: {},
            projectRetries: 0,
            serialGroup: false,
          },
          file: specPath,
          testId: collected.tests[0]!.id,
          attempt: 0,
          isFinalAttempt: true,
          expectTimeout: 1_000,
          cwd: dir,
          runId: "r3-inproc",
          shardStr: "1/1",
          suiteScopeKey: "0:0",
        });
        bunExpect(responses.at(-1)?.type).toBe("error");

        await handler({
          type: "init",
          engineId: engine.engineId.toString(),
          defaultTimeoutMs: 5_000,
          projectIdx: 0,
        });
        bunExpect(responses.at(-1)?.type).toBe("ready");

        for (let i = 0; i < collected.tests.length; i++) {
          const t = collected.tests[i]!;
          await handler({
            type: "run_case",
            reqId: 10 + i,
            unit: {
              projectIdx: 0,
              projectName: "chromium",
              projectTimeout: 5_000,
              projectUse: { hasTouch: true },
              projectRetries: 0,
              serialGroup: false,
            },
            file: specPath,
            testId: t.id,
            attempt: 0,
            isFinalAttempt: true,
            expectTimeout: 1_000,
            cwd: dir,
            runId: "r3-inproc",
            shardStr: "1/1",
            suiteScopeKey: "0:0",
          });
        }
        const passResp = responses.find((r) => r.type === "case_done" && r.reqId === 10);
        const blockedIdx = collected.tests.findIndex((t) => t.title === "blocked by beforeAll");
        const failResp = responses.find(
          (r) => r.type === "case_done" && r.reqId === 10 + blockedIdx,
        );
        bunExpect(passResp?.type === "case_done" && passResp.outcome).toBe("passed");
        bunExpect(failResp?.type === "case_done" && failResp.outcome).toBe("failed");

        // Unknown testId returns error response cleanly
        await handler({
          type: "run_case",
          reqId: 19,
          unit: {
            projectIdx: 0,
            projectName: "chromium",
            projectTimeout: 5_000,
            projectUse: {},
            projectRetries: 0,
            serialGroup: false,
          },
          file: specPath,
          testId: "does-not-exist",
          attempt: 0,
          isFinalAttempt: true,
          expectTimeout: 1_000,
          cwd: dir,
          runId: "r3-inproc",
          shardStr: "1/1",
          suiteScopeKey: "0:0",
        });
        bunExpect(responses.at(-1)?.type).toBe("error");

        const reqHookTest = collected.tests.find((t) => t.title === "clean request hook target")!;
        await handler({
          type: "run_after_each",
          reqId: 195,
          unit: {
            projectIdx: 0,
            projectName: "chromium",
            projectTimeout: 5_000,
            projectUse: {},
            projectRetries: 0,
            serialGroup: false,
          },
          file: specPath,
          testId: reqHookTest.id,
          attempt: 1,
          expectTimeout: 1_000,
        });
        const reqAeResp = responses.at(-1);
        bunExpect(reqAeResp?.type).toBe("after_each_done");
        bunExpect(reqAeResp?.type === "after_each_done" && reqAeResp.error).toBeNull();

        const poisonedHookTest = collected.tests.find(
          (t) => t.title === "poisoned page hook target",
        )!;
        await handler({
          type: "run_after_each",
          reqId: 1955,
          unit: {
            projectIdx: 0,
            projectName: "chromium",
            projectTimeout: 5_000,
            projectUse: {},
            projectRetries: 0,
            serialGroup: false,
          },
          file: specPath,
          testId: poisonedHookTest.id,
          attempt: 1,
          expectTimeout: 1_000,
        });
        const poisonedAeResp = responses.at(-1);
        bunExpect(poisonedAeResp?.type).toBe("after_each_done");
        bunExpect(poisonedAeResp?.type === "after_each_done" && poisonedAeResp.error).toContain(
          "cannot reconstruct poisoned fixture 'page'",
        );

        await handler({
          type: "run_after_each",
          reqId: 1956,
          unit: {
            projectIdx: 0,
            projectName: "chromium",
            projectTimeout: 5_000,
            projectUse: {},
            projectRetries: 0,
            serialGroup: false,
          },
          file: specPath,
          testId: reqHookTest.id,
          attempt: 1,
          expectTimeout: 1_000,
          hookKeys: ["999:0"],
        });
        const filteredAeResp = responses.at(-1);
        bunExpect(filteredAeResp?.type).toBe("after_each_done");
        bunExpect(filteredAeResp?.type === "after_each_done" && filteredAeResp.error).toBeNull();

        await handler({
          type: "run_after_all_for_suites",
          reqId: 196,
          file: specPath,
          suiteIds: [0, ...collected.tests.flatMap((t) => t.suiteChain.map((s) => s.suiteId))],
          projectName: "chromium",
          projectTimeout: 5_000,
        });
        bunExpect(responses.at(-1)?.type).toBe("scope_done");

        await handler({
          type: "finish_suite_scope",
          reqId: 20,
          suiteScopeKey: "0:0",
          projectName: "chromium",
          projectTimeout: 5_000,
        });
        bunExpect(responses.at(-1)?.type).toBe("scope_done");

        await handler({ type: "teardown_worker_fixtures", reqId: 21, nextProjectIdx: null });
        const tdResp = responses.at(-1);
        bunExpect(tdResp?.type).toBe("teardown_done");
        bunExpect(tdResp?.type === "teardown_done" && tdResp.errors.length).toBeGreaterThanOrEqual(
          1,
        );

        await handler({ type: "shutdown", reqId: 22 });
        bunExpect(responses.at(-1)?.type).toBe("shutdown_done");

        // 2. R3-P1-10: Stale ElementHandle after navigation must be rejected by Rust
        const { port, ctx, page } = await leaseDirectPage(engine);
        await page.goto(`${origin}/nested-top`);
        const staleHandle = (await page.locator("h1").elementHandles())[0];
        bunExpect(staleHandle).not.toBeNull();
        await page.goto(`${origin}/page-cache-host`);
        let staleErr: Error | null = null;
        try {
          await staleHandle!.evaluate((el: Element) => el.tagName);
        } catch (err) {
          staleErr = err as Error;
        }
        bunExpect(staleErr).not.toBeNull();
        bunExpect(staleErr!.message).toMatch(/stale or foreign remote object handle/i);

        // 3. R3-P1-09: `_drainActiveRoutes` timeout returns `RouteDrainTimeoutError`
        let releaseHungRoute!: () => void;
        const hungRoutePromise = new Promise<void>((resolve) => {
          releaseHungRoute = resolve;
        });
        (page as unknown as { activeRouteTasks: Set<Promise<void>> }).activeRouteTasks.add(
          hungRoutePromise,
        );
        const drainErr = await page._drainActiveRoutes(40);
        releaseHungRoute();
        bunExpect(drainErr).toBeInstanceOf(Error);
        bunExpect(drainErr?.message).toContain("RouteDrainTimeoutError");

        // R4-P2-02: Late `route_paused` event arriving while `drainingRoutes` is true must be aborted, not admitted!
        (page as any).handleBackendEvent({
          seq: 999_000,
          kind: "route_paused",
          data: { networkId: "late-net", pauseId: 999, url: origin, method: "GET" },
        });

        // 4. Exercise event_overrun, requestfailed, and crash backend event handlers
        let crashSeen = false;
        page.on("crash", () => {
          crashSeen = true;
        });
        const overrunWaiter = page.waitForEvent("console", { timeout: 1_000 }).catch((e) => e);
        (page as any).handleBackendEvent({
          seq: 999_001,
          kind: "event_overrun",
          data: { droppedFromSeq: 1, droppedToSeq: 2 },
        });
        const overrunErr = await overrunWaiter;
        bunExpect(overrunErr instanceof Error && overrunErr.message).toContain(
          "EventRingOverrunError",
        );
        (page as any).handleBackendEvent({
          seq: 999_002,
          kind: "requestfailed",
          data: { networkId: "synthetic-fail", errorText: "net::ERR_FAILED" },
        });
        (page as any).handleBackendEvent({
          seq: 999_003,
          kind: "response",
          data: { networkId: "synthetic-resp-only", url: origin, status: 200, headers: {} },
        });
        const crashWaiter = page.waitForEvent("console", { timeout: 1_000 }).catch((e) => e);
        (page as any).handleBackendEvent({ seq: 999_004, kind: "crash", data: {} });
        const crashErr = await crashWaiter;
        bunExpect(crashSeen).toBe(true);
        bunExpect(crashErr instanceof Error && crashErr.message).toContain("TargetCrashedError");

        await ctx.close();
        port.close();
      } finally {
        engine.shutdown();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  bunTest(
    "R4-P0-01/P1-02/P1-05/P1-06: self-closing cross-origin popup forbids recycle below cap, duplicate project names isolate cleanly, dynamic setTimeout extends coordinator watchdog, and abandoned body cannot write during slow teardown",
    async () => {
      // 1. R4-P0-01: Fresh 1-slot engine (lease #1 -> #2, strictly below recycle_count cap=2!)
      // Popup opens on a SECOND origin (`originB`), writes `localStorage`, and closes ITSELF
      // BEFORE primary teardown; lease #2 at `originB` MUST observe `null`!
      let popupSelfWrote = false;
      const serverB = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
          const u = new URL(req.url);
          if (u.pathname === "/self-write") {
            return new Response(
              `<!doctype html><html><body><script>
                localStorage.setItem("r4_popup_secret", "leaked_from_closed_popup");
                fetch("/ack-write").then(() => window.close());
              </script><h1>Origin B Writer</h1></body></html>`,
              { headers: { "content-type": "text/html; charset=utf-8" } },
            );
          }
          if (u.pathname === "/ack-write") {
            popupSelfWrote = true;
            return new Response("ok");
          }
          return new Response("<!doctype html><html><body><h1>Origin B</h1></body></html>", {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        },
      });
      const originB = `http://127.0.0.1:${serverB.port}`;
      const eng = new NativeEngine({
        renderer_limit: 1,
        warm_target: 1,
        microkernel_source: MICROKERNEL_SOURCE,
      });
      try {
        const lease1 = await leaseDirectPage(eng);
        await lease1.page.goto(`${origin}/page-cache-host`);
        // Open popup at originB, let popup write originB localStorage and self-close BEFORE lease1 closes
        const opened = await lease1.page.evaluate((bUrl: string) => {
          const w = window.open(`${bUrl}/self-write`, "_blank");
          return Boolean(w);
        }, originB);
        bunExpect(opened).toBe(true);
        for (let i = 0; i < 40 && !popupSelfWrote; i++) {
          await Bun.sleep(25);
        }
        bunExpect(popupSelfWrote).toBe(true);
        await Bun.sleep(60); // allow popup's `window.close()` Target.targetDestroyed to arrive before release
        await lease1.ctx.close();
        lease1.port.close();

        const lease2 = await leaseDirectPage(eng);
        await lease2.page.goto(originB);
        const leaked = await lease2.page.evaluate(() => localStorage.getItem("r4_popup_secret"));
        bunExpect(leaked).toBeNull();
        await lease2.ctx.close();
        lease2.port.close();
      } finally {
        eng.shutdown();
        serverB.stop(true);
      }

      // 2. R4-P1-02 + R4-P1-05 + R4-P1-06: Worker coordinator semantics
      const dir = mkdtempSync(join(tmpdir(), "pw-r4-semantics-"));
      const playweftEntry = join(import.meta.dir, "../src/index.ts");
      try {
        const subA = join(dir, "proj-a");
        const subB = join(dir, "proj-b");
        const { mkdirSync } = await import("node:fs");
        mkdirSync(subA, { recursive: true });
        mkdirSync(subB, { recursive: true });
        const traceFile = join(dir, "dup-trace.txt");
        writeFileSync(
          join(subA, "a.spec.ts"),
          `import { appendFileSync } from "node:fs";
           import { test, expect } from ${JSON.stringify(playweftEntry)};
           test("project A test runs", async () => {
             appendFileSync(${JSON.stringify(traceFile)}, "A\\n");
             expect(1).toBe(1);
           });\n`,
        );
        writeFileSync(
          join(subB, "b.spec.ts"),
          `import { appendFileSync } from "node:fs";
           import { test, expect } from ${JSON.stringify(playweftEntry)};
           test("project B test runs", async () => {
             appendFileSync(${JSON.stringify(traceFile)}, "B\\n");
             expect(2).toBe(2);
           });\n`,
        );
        writeFileSync(
          join(dir, "playwright.config.ts"),
          `export default {
             workers: 1,
             projects: [
               { name: "dup", testDir: "./proj-a" },
               { name: "dup", testDir: "./proj-b" },
             ],
           };\n`,
        );
        const dupSummary = await runPlayweftSuite({ cwd: dir });
        bunExpect(dupSummary.passed).toBe(2);
        bunExpect(dupSummary.failed).toBe(0);
        const trace = readFileSync(traceFile, "utf8");
        bunExpect(trace).toContain("A");
        bunExpect(trace).toContain("B");

        // R4-P1-05: Ambiguous dependency project name must throw explicitly
        const ambDir = mkdtempSync(join(tmpdir(), "pw-r4-ambig-"));
        try {
          writeFileSync(
            join(ambDir, "app.spec.ts"),
            `import { test, expect } from ${JSON.stringify(playweftEntry)};
             test("app", async () => { expect(1).toBe(1); });\n`,
          );
          writeFileSync(
            join(ambDir, "playwright.config.ts"),
            `export default {
               testDir: ".",
               projects: [
                 { name: "setup", testMatch: "app.spec.ts" },
                 { name: "setup", testMatch: "app.spec.ts" },
                 { name: "app", testMatch: "app.spec.ts", dependencies: ["setup"] },
               ],
             };\n`,
          );
          let ambErr: Error | null = null;
          try {
            await runPlayweftSuite({ cwd: ambDir, projectsFilter: ["app"] });
          } catch (e) {
            ambErr = e as Error;
          }
          bunExpect(ambErr?.message).toContain("Ambiguous dependency project");
        } finally {
          rmSync(ambDir, { recursive: true, force: true });
        }

        // R4-P1-06 + R5-P1-02 + R5-P1-04 + R5-P2-02:
        // 1. Delayed abandoned test body MUST NOT execute during a slow afterEach!
        // 2. Clean-lane afterEach records per-test marker & resolves `{ request }` cleanly!
        // 3. Serial suite hard kill runs `afterAll` exactly once (for initialized suite only).
        // 4. Non-reconstructible poisoned fixture (`{ page }`) in clean-lane afterEach surfaces an explicit error.
        const poisonDir = mkdtempSync(join(tmpdir(), "pw-r4-slow-td-"));
        try {
          const poisonFlag = join(poisonDir, "abandoned-wrote.flag");
          const nonCoopAfterEachFlag = join(poisonDir, "aftereach-noncoop.flag");
          const serialAfterEachFlag = join(poisonDir, "aftereach-serial.flag");
          const serialAfterAllLog = join(poisonDir, "serial-afterall.log");
          const siblingAfterAllLog = join(poisonDir, "sibling-afterall.log");
          const poisonedFixtureRanFlag = join(poisonDir, "poisoned-fixture-ran.flag");
          writeFileSync(
            join(poisonDir, "playwright.config.ts"),
            `export default { testDir: ".", workers: 1, timeout: 80, retries: 0 };\n`,
          );
          writeFileSync(
            join(poisonDir, "slow-td.spec.ts"),
            `import { appendFileSync, writeFileSync } from "node:fs";
             import { test } from ${JSON.stringify(playweftEntry)};
             test.afterEach(async ({ request }, testInfo) => {
               await new Promise((r) => setTimeout(r, 150));
               const res = await request.get(${JSON.stringify(`${origin}/page-cache-host`)});
               if (testInfo.title.includes("non-cooperative")) {
                 writeFileSync(${JSON.stringify(nonCoopAfterEachFlag)}, String(res.status()));
               } else if (testInfo.title.includes("serial timeout")) {
                 writeFileSync(${JSON.stringify(serialAfterEachFlag)}, String(res.status()));
               }
             });
             test("dynamic setTimeout extends short project timeout via deadline_update", async () => {
               test.setTimeout(600);
               await new Promise((r) => setTimeout(r, 120));
             });
             test("non-cooperative body cannot write during slow afterEach", async () => {
               setTimeout(() => {
                 writeFileSync(${JSON.stringify(poisonFlag)}, "POISONED");
               }, 120);
               await new Promise(() => {});
             });
             test.describe("sibling A beforeAll/afterAll", () => {
               test.beforeAll(() => {});
               test.afterAll(() => {
                 appendFileSync(${JSON.stringify(siblingAfterAllLog)}, "sibling-a\\n");
               });
               test("sibling A passes", async () => {});
             });
             test.describe("sibling B timeout after A", () => {
               test("sibling B non-cooperative timeout still runs sibling A afterAll", async () => {
                 await new Promise(() => {});
               });
             });
             test.describe("serial quarantine cleanup", () => {
               test.describe.configure({ mode: "serial" });
               test.beforeAll(() => {});
               test.afterAll(() => {
                 appendFileSync(${JSON.stringify(serialAfterAllLog)}, "ran\\n");
               });
               test("serial timeout triggers clean-lane afterEach and afterAll", async () => {
                 await new Promise(() => {});
               });
             });
             test.describe("poisoned fixture afterEach", () => {
               test.describe.configure({ retries: 1 });
               test.afterEach(async ({ page }, info) => {
                 await page.title();
                 if (info.retry === 0) {
                   writeFileSync(${JSON.stringify(poisonedFixtureRanFlag)}, "SHOULD_NOT_RUN");
                 }
               });
               test("hard kill refuses poisoned page fixture even if retry passes", async ({}, info) => {
                 if (info.retry === 0) {
                   await new Promise(() => {});
                 }
               });
               test("hard kill refuses poisoned page fixture even if retry skips", async ({}, info) => {
                 if (info.retry === 0) {
                   await new Promise(() => {});
                 }
                 test.skip(true, "skip on retry must not erase cleanup failure");
               });
             });\n`,
          );
          const pSum = await runPlayweftSuite({ cwd: poisonDir, isolateWorkers: true });
          bunExpect(pSum.passed).toBe(2);
          bunExpect(pSum.failed).toBe(5);
          bunExpect(pSum.skipped).toBe(0);
          bunExpect(readFileSync(nonCoopAfterEachFlag, "utf8")).toBe("200");
          bunExpect(readFileSync(serialAfterEachFlag, "utf8")).toBe("200");
          bunExpect(readFileSync(serialAfterAllLog, "utf8").trim().split("\n")).toEqual(["ran"]);
          bunExpect(readFileSync(siblingAfterAllLog, "utf8").trim().split("\n")).toEqual([
            "sibling-a",
          ]);
          bunExpect(existsSync(poisonFlag)).toBe(false);
          bunExpect(existsSync(poisonedFixtureRanFlag)).toBe(false);
          // R6-P1-04: Coordinator MUST surface CLEANUP_INFRASTRUCTURE_ERROR into failures.jsonl!
          bunExpect(pSum.failureFramesPath).not.toBeNull();
          const diagText = readFileSync(pSum.failureFramesPath!, "utf8");
          bunExpect(diagText).toContain("CLEANUP_INFRASTRUCTURE_ERROR");
          bunExpect(diagText).toContain("cannot reconstruct poisoned fixture 'page'");
        } finally {
          rmSync(poisonDir, { recursive: true, force: true });
        }

        // R5-P1-01 & R6-P1-05 & R6-P3-01: Cancellation barrier (fatal cross-project teardown error during sibling active unit)
        // sets `runCancelled`, confirms sibling Worker exit BEFORE `engine.shutdown()`, and prevents delayed post-cancel side effects.
        const cancelDir = mkdtempSync(join(tmpdir(), "pw-r5-cancel-"));
        try {
          const postCancelLeakFlag = join(cancelDir, "post-cancel-leak.flag");
          writeFileSync(
            join(cancelDir, "playwright.config.ts"),
            `export default {
               testDir: ".",
               workers: 2,
               timeout: 10_000,
               projects: [
                 { name: "pa", testMatch: "a.spec.ts" },
                 { name: "pb", testMatch: "b*.spec.ts" },
               ],
             };\n`,
          );
          writeFileSync(
            join(cancelDir, "a.spec.ts"),
            `import { test as base } from ${JSON.stringify(playweftEntry)};
             const test = base.extend<{}, { boom: string }>({
               boom: [async ({}, use) => {
                 await use("ok");
                 throw new Error("fatal_worker_teardown_cancel");
               }, { scope: "worker" }],
             });
             test("fast unit with throwing worker teardown", async ({ boom }) => {
               if (!boom) throw new Error("missing");
               await new Promise((r) => setTimeout(r, 40));
             });\n`,
          );
          writeFileSync(
            join(cancelDir, "b1.spec.ts"),
            `import { writeFileSync } from "node:fs";
             import { test } from ${JSON.stringify(playweftEntry)};
             test("slow sibling unit cancelled by fatal wave error", async () => {
               setTimeout(() => {
                 writeFileSync(${JSON.stringify(postCancelLeakFlag)}, "LEAKED_AFTER_CANCEL");
               }, 350);
               await new Promise((r) => setTimeout(r, 5_000));
             });\n`,
          );
          writeFileSync(
            join(cancelDir, "b2.spec.ts"),
            `import { test } from ${JSON.stringify(playweftEntry)};
             test("queued unit triggers cross-project lane retirement", async () => {
               await new Promise((r) => setTimeout(r, 10));
             });\n`,
          );
          const t0 = performance.now();
          let cancelErr: Error | null = null;
          try {
            await runPlayweftSuite({ cwd: cancelDir, isolateWorkers: true });
          } catch (e) {
            cancelErr = e as Error;
          }
          const elapsed = performance.now() - t0;
          bunExpect(cancelErr).not.toBeNull();
          bunExpect(cancelErr!.message).toContain("fatal_worker_teardown_cancel");
          bunExpect(elapsed).toBeLessThan(3_000);
          // Wait past b1's 350ms timer to prove sibling Worker actually exited and produced zero post-cancel writes!
          await Bun.sleep(450);
          bunExpect(existsSync(postCancelLeakFlag)).toBe(false);
        } finally {
          rmSync(cancelDir, { recursive: true, force: true });
        }

        // R7-P1-01: Synchronous `new Worker(...)` constructor failure MUST settle the wave promptly without stranding!
        const ctorFailDir = mkdtempSync(join(tmpdir(), "pw-r7-ctor-fail-"));
        const OrigWorker = globalThis.Worker;
        try {
          writeFileSync(
            join(ctorFailDir, "playwright.config.ts"),
            `export default { testDir: ".", workers: 1, timeout: 5_000 };\n`,
          );
          writeFileSync(
            join(ctorFailDir, "ctor.spec.ts"),
            `import { test } from ${JSON.stringify(playweftEntry)};
             test("never runs when Worker ctor fails", async () => {});\n`,
          );
          (globalThis as unknown as { Worker: unknown }).Worker = class BrokenWorker {
            constructor() {
              throw new Error("synthetic_worker_ctor_oom");
            }
          };
          const t0 = performance.now();
          let ctorErr: Error | null = null;
          try {
            await runPlayweftSuite({ cwd: ctorFailDir });
          } catch (e) {
            ctorErr = e as Error;
          }
          bunExpect(ctorErr).not.toBeNull();
          bunExpect(ctorErr!.message).toContain("synthetic_worker_ctor_oom");
          bunExpect(performance.now() - t0).toBeLessThan(2_000);
        } finally {
          globalThis.Worker = OrigWorker;
          rmSync(ctorFailDir, { recursive: true, force: true });
        }

        // R7-P2-02 & R7-P3-01: Serial afterAll failure never exceeds collected test count,
        // and ordinary afterAll failure emits structured CLEANUP_INFRASTRUCTURE_ERROR diagnostic.
        const afterAllDiagDir = mkdtempSync(join(tmpdir(), "pw-r7-afterall-diag-"));
        try {
          writeFileSync(
            join(afterAllDiagDir, "playwright.config.ts"),
            `export default { testDir: ".", workers: 1, timeout: 5_000, retries: 0 };\n`,
          );
          writeFileSync(
            join(afterAllDiagDir, "serial-aa.spec.ts"),
            `import { test } from ${JSON.stringify(playweftEntry)};
             test.describe("serial aa", () => {
               test.describe.configure({ mode: "serial" });
               test.afterAll(() => { throw new Error("serial-afterall-boom"); });
               test("s1", async () => {});
               test("s2", async () => {});
             });\n`,
          );
          writeFileSync(
            join(afterAllDiagDir, "serial-poison-ae.spec.ts"),
            `import { test } from ${JSON.stringify(playweftEntry)};
             test.describe("serial poison ae", () => {
               test.describe.configure({ mode: "serial", timeout: 80 });
               test.beforeAll(() => {});
               test.afterAll(() => { throw new Error("serial-clean-afterall-boom"); });
               test.afterEach(async ({ page }) => { await page.title(); });
               test("sp1", async () => { await new Promise(() => {}); });
             });\n`,
          );
          writeFileSync(
            join(afterAllDiagDir, "ordinary-aa.spec.ts"),
            `import { test } from ${JSON.stringify(playweftEntry)};
             test.describe("ordinary aa", () => {
               test.afterAll(() => { throw new Error("ordinary-afterall-boom"); });
               test("o1", async () => {});
             });\n`,
          );
          const aaSum = await runPlayweftSuite({ cwd: afterAllDiagDir });
          bunExpect(aaSum.passed + aaSum.failed + aaSum.skipped).toBeLessThanOrEqual(5);
          bunExpect(aaSum.failed).toBe(3);
          bunExpect(aaSum.failureFramesPath).not.toBeNull();
          const aaDiag = readFileSync(aaSum.failureFramesPath!, "utf8");
          bunExpect(aaDiag).toContain("serial-afterall-boom");
          bunExpect(aaDiag).toContain("serial-clean-afterall-boom");
          bunExpect(aaDiag).toContain("ordinary-afterall-boom");
        } finally {
          rmSync(afterAllDiagDir, { recursive: true, force: true });
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    15_000,
  );

  bunTest(
    "R7-P1-03: timed-out afterEach marks indeterminate, stops poisoned isolate, runs only unstarted hooks on clean lane, and is never erased by passing retry",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "pw-r7-indet-ae-"));
      const playweftEntry = join(import.meta.dir, "../src/index.ts");
      try {
        const hook1CallsLog = join(dir, "hook1-calls.log");
        const hook1PoisonFlag = join(dir, "hook1-poison.flag");
        const hook2RanLog = join(dir, "hook2-ran.log");
        writeFileSync(
          join(dir, "playwright.config.ts"),
          `export default { testDir: ".", workers: 1, timeout: 2_000, retries: 1 };\n`,
        );
        writeFileSync(
          join(dir, "indet-ae.spec.ts"),
          `import { appendFileSync, writeFileSync } from "node:fs";
           import { test } from ${JSON.stringify(playweftEntry)};
           test.afterEach(async ({}, info) => {
             appendFileSync(${JSON.stringify(hook1CallsLog)}, "h1:" + info.retry + "\\n");
             if (info.retry === 0) {
               // Schedule delayed side effect past the 5000ms teardown budget; coordinator MUST kill Worker before it fires!
               setTimeout(() => {
                 writeFileSync(${JSON.stringify(hook1PoisonFlag)}, "POISONED");
               }, 5_250);
               await new Promise(() => {});
             }
           });
           test.afterEach(async ({}, info) => {
             await new Promise((r) => setTimeout(r, 150));
             appendFileSync(${JSON.stringify(hook2RanLog)}, "h2:" + info.retry + "\\n");
           });
           test("first attempt hangs in hook1, second attempt passes cleanly", async () => {});\n`,
        );
        const sum = await runPlayweftSuite({ cwd: dir, isolateWorkers: true });
        // Retry passed, but attempt 1's indeterminate hook1 timeout MUST keep the test failed!
        bunExpect(sum.failed).toBe(1);
        bunExpect(sum.passed).toBe(0);
        // Hook 1 ran once on retry=0 (timed out -> NOT replayed on clean lane!) and once on retry=1
        bunExpect(readFileSync(hook1CallsLog, "utf8").trim().split("\n")).toEqual(["h1:0", "h1:1"]);
        // Hook 2 ran on clean lane for retry=0 AND normally for retry=1
        bunExpect(readFileSync(hook2RanLog, "utf8").trim().split("\n")).toEqual(["h2:0", "h2:1"]);
        // Wait past 5250ms to confirm poisoned Worker was killed and never wrote hook1PoisonFlag
        await Bun.sleep(350);
        bunExpect(existsSync(hook1PoisonFlag)).toBe(false);
        bunExpect(sum.failureFramesPath).not.toBeNull();
        const diag = readFileSync(sum.failureFramesPath!, "utf8");
        bunExpect(diag).toContain("CLEANUP_INFRASTRUCTURE_ERROR");
        bunExpect(diag).toContain("Indeterminate afterEach hook");

        // R8-P1-03: Timed-out fixture teardown on attempt 1 MUST NOT be hidden by a passing retry!
        const fixDir = mkdtempSync(join(tmpdir(), "pw-r8-fix-td-"));
        try {
          writeFileSync(
            join(fixDir, "playwright.config.ts"),
            `export default { testDir: ".", workers: 1, timeout: 2_000, retries: 1 };\n`,
          );
          writeFileSync(
            join(fixDir, "fix-td.spec.ts"),
            `import { test as base } from ${JSON.stringify(playweftEntry)};
             const test = base.extend<{ slowFix: string }>({
               slowFix: async ({}, use, info) => {
                 await use("ok");
                 if (info.retry === 0) {
                   await new Promise(() => {});
                 }
               },
             });
             test("timed-out fixture teardown cannot be erased by passing retry", async ({ slowFix }) => {
               if (!slowFix) throw new Error("missing");
             });\n`,
          );
          const fSum = await runPlayweftSuite({ cwd: fixDir });
          bunExpect(fSum.failed).toBe(1);
          bunExpect(fSum.passed).toBe(0);
          bunExpect(fSum.failureFramesPath).not.toBeNull();
          bunExpect(readFileSync(fSum.failureFramesPath!, "utf8")).toContain(
            "Indeterminate fixture teardown",
          );
        } finally {
          rmSync(fixDir, { recursive: true, force: true });
        }

        // R8-P1-02 & R9-P1-02 & R9-P3-02: Timeout inside clean-lane emergency afterEach quarantines that
        // replacement Worker (preventing delayed poison write) and dispatches remaining hooks individually.
        const cleanTimeoutDir = mkdtempSync(join(tmpdir(), "pw-r8-clean-ae-"));
        try {
          const cleanHook1Poison = join(cleanTimeoutDir, "clean-hook1-poison.flag");
          const cleanHook2Flag = join(cleanTimeoutDir, "clean-hook2.flag");
          writeFileSync(
            join(cleanTimeoutDir, "playwright.config.ts"),
            `export default { testDir: ".", testMatch: [/clean-ae\\.spec\\.ts$/], workers: "1%", timeout: 80, retries: 0 };\n`,
          );
          let missingCfgErr: Error | null = null;
          try {
            await runPlayweftSuite({ cwd: cleanTimeoutDir, configPath: "does-not-exist.ts" });
          } catch (e) {
            missingCfgErr = e as Error;
          }
          bunExpect(missingCfgErr?.message).toContain("Config file not found");
          const emptyPass = await runPlayweftSuite({
            cwd: cleanTimeoutDir,
            passWithNoTests: true,
            grep: /does_not_match_anything/,
          });
          bunExpect(emptyPass.passed).toBe(0);
          bunExpect(emptyPass.failed).toBe(0);
          let badProjErr: Error | null = null;
          try {
            await runPlayweftSuite({ cwd: cleanTimeoutDir, projectsFilter: ["no-such-proj"] });
          } catch (e) {
            badProjErr = e as Error;
          }
          bunExpect(badProjErr?.message).toContain("not found");
          const nonChromeDir = mkdtempSync(join(tmpdir(), "pw-r9-nonchrome-"));
          try {
            writeFileSync(
              join(nonChromeDir, "playwright.config.ts"),
              `export default { testDir: ".", projects: [{ name: "safari", use: { browserName: "webkit" } }] };\n`,
            );
            let nonChromeErr: Error | null = null;
            try {
              await runPlayweftSuite({ cwd: nonChromeDir, projectsFilter: ["safari"] });
            } catch (e) {
              nonChromeErr = e as Error;
            }
            bunExpect(nonChromeErr?.message).toContain("non-Chromium");
          } finally {
            rmSync(nonChromeDir, { recursive: true, force: true });
          }
          writeFileSync(
            join(cleanTimeoutDir, "clean-ae.spec.ts"),
            `import { writeFileSync } from "node:fs";
             import { test } from ${JSON.stringify(playweftEntry)};
             test.afterEach(async () => {
               setTimeout(() => {
                 writeFileSync(${JSON.stringify(cleanHook1Poison)}, "POISONED");
               }, 5_250);
               await new Promise(() => {});
             });
             test.afterEach(async () => {
               writeFileSync(${JSON.stringify(cleanHook2Flag)}, "ran-on-second-clean-lane");
             });
             test("non-coop body timeout then clean-lane hook1 timeout still runs hook2", async () => {
               await new Promise(() => {});
             });\n`,
          );
          const cSum = await runPlayweftSuite({ cwd: cleanTimeoutDir, isolateWorkers: true });
          bunExpect(cSum.failed).toBe(1);
          bunExpect(readFileSync(cleanHook2Flag, "utf8")).toBe("ran-on-second-clean-lane");
          await Bun.sleep(350);
          bunExpect(existsSync(cleanHook1Poison)).toBe(false);
        } finally {
          rmSync(cleanTimeoutDir, { recursive: true, force: true });
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
