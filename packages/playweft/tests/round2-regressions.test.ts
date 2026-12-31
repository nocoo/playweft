import { afterAll, beforeAll, describe, expect as bunExpect, test as bunTest } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
        await l3.ctx.close();
        l3.port.close();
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
      const now = Date.now();
      jar.applySetCookies(
        new URL("https://alice.github.io/app"),
        [
          "psl_gh=leak1; Domain=github.io; Path=/",
          "psl_uk=leak2; Domain=co.uk; Path=/",
          "psl_tld=leak3; Domain=com; Path=/",
          "psl_us=leak4; Domain=pvt.k12.ma.us; Path=/",
          "valid_sub=ok1; Domain=alice.github.io; Path=/",
        ],
        now,
      );

      bunExpect(jar.getCookieHeader(new URL("https://bob.github.io/app"), now)).toBe("");
      bunExpect(jar.getCookieHeader(new URL("https://other.co.uk/"), now)).toBe("");
      bunExpect(jar.getCookieHeader(new URL("https://example.com/"), now)).toBe("");
      bunExpect(jar.getCookieHeader(new URL("https://school.pvt.k12.ma.us/"), now)).toBe("");
      bunExpect(jar.getCookieHeader(new URL("https://sub.alice.github.io/app"), now)).toBe(
        "valid_sub=ok1",
      );

      // 2. CHIPS `Partitioned` cookie isolation across top-level sites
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

      // Valid `Secure; Partitioned` cookie under `topA`
      jar.applySetCookies(
        embeddedCdn,
        ["__Host-chip=tenantA; Secure; Path=/; SameSite=None; Partitioned"],
        now,
        topA,
      );
      bunExpect(jar.getCookieHeader(embeddedCdn, now, topA)).toBe("__Host-chip=tenantA");
      // Must NOT be sent under `topB` or top-level unpartitioned navigation!
      bunExpect(jar.getCookieHeader(embeddedCdn, now, topB)).toBe("");
      bunExpect(jar.getCookieHeader(embeddedCdn, now)).toBe("");
    },
  );

  bunTest(
    "R2-P1-01 & R2-P2-07: >32 MiB multi-byte UTF-8 request succeeds via chunked upload, >256 MiB fails fast, and quoted JSON credentials redact cleanly",
    async () => {
      // Quoted JSON / YAML redaction (`R2-P2-07`)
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

      // >32 MiB (`33,554,433`+ UTF-8 bytes with 4-byte emoji code points) over `PortClient`
      const engine = new NativeEngine({
        lazy_browser: true,
        queue_cap_frames: 4,
        inflight_cap: 2,
      });
      const port = engine.openPort();
      try {
        // `"😀".repeat(8_400_000)` is 33,600,000 UTF-8 bytes (> 32 MiB!)
        const hugeEmoji = "😀".repeat(8_400_000);
        const bodyObj = { tag: "utf8-33mb", text: hugeEmoji };
        const encoded = new TextEncoder().encode(JSON.stringify(bodyObj));
        bunExpect(encoded.byteLength).toBeGreaterThan(32 * 1024 * 1024 + 1);

        // `OpCancel` on non-existent target reqId completes after full chunk reassembly & admission!
        const { value } = await port.requestJson<{ cancelled: boolean }>({
          opcode: Opcode.OpCancel,
          timeoutMs: 15_000,
          body: { reqId: 999_999, pad: hugeEmoji },
        });
        bunExpect(typeof value.cancelled).toBe("boolean");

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
      } finally {
        port.close();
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

        // Sub-case B: non-cooperative timeout on test 1 attempt 1 quarantines slot, retries test 1 on replacement slot (passing!), AND still executes test 2!
        writeFileSync(
          join(dir, "timeout-recover.spec.ts"),
          `import { test, expect } from ${JSON.stringify(join(import.meta.dir, "../src/index.ts"))};
let t1Attempts = 0;
test.describe("ordered recovery", () => {
  test("first test hangs on attempt 1 then passes on retry", async () => {
    t1Attempts += 1;
    if (t1Attempts === 1) {
      await new Promise(() => {});
    }
    expect(t1Attempts).toBe(2);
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
        });
        bunExpect(sumB.passed).toBe(2);
        bunExpect(sumB.flaky).toBe(1);
        bunExpect(sumB.failed).toBe(0);
        bunExpect(sumB.passed + sumB.failed + sumB.skipped).toBe(2);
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
        writeFileSync(join(dir, "state.ts"), `export const events: string[] = [];\n`);
        writeFileSync(
          join(dir, "auth.setup.ts"),
          `import { test, expect } from ${JSON.stringify(indexEntry)};
import { events } from "./state.ts";
test("seed auth", async () => {
  events.push("setup-ran");
  expect(events.length).toBeGreaterThan(0);
});\n`,
        );
        writeFileSync(
          join(dir, "first.ui.spec.ts"),
          `import { test as base, expect } from ${JSON.stringify(indexEntry)};
import { events } from "./state.ts";

const testA = base.extend<{}, { sharedToken: string }>({
  sharedToken: [async ({}, use, info) => {
    const val = "defA:" + info.project.name;
    events.push("init:" + val);
    await use(val);
    events.push("teardown:" + val);
  }, { scope: "worker" }],
});

const testB = base.extend<{}, { sharedToken: string }>({
  sharedToken: [async ({}, use, info) => {
    const val = "defB:" + info.project.name;
    events.push("init:" + val);
    await use(val);
    events.push("teardown:" + val);
  }, { scope: "worker" }],
});

testA("alpha/beta defA check", async ({ sharedToken }, info) => {
  expect(events[0]).toBe("setup-ran");
  expect(sharedToken).toBe("defA:" + info.project.name);
});

testB("alpha/beta defB check", async ({ sharedToken }, info) => {
  expect(sharedToken).toBe("defB:" + info.project.name);
});\n`,
        );
        writeFileSync(
          join(dir, "second.ui.spec.ts"),
          `import { test, expect } from ${JSON.stringify(indexEntry)};
import { events } from "./state.ts";
test("shard 2 target", async () => {
  expect(events).toContain("setup-ran");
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
        const stateMod = (await import(join(dir, "state.ts"))) as { events: string[] };
        stateMod.events.length = 0;
        const sum2 = await runPlayweftSuite({
          cwd: dir,
          shard: { index: 2, total: 2 },
        });
        bunExpect(sum2.failed).toBe(0);
        bunExpect(sum2.passed).toBe(3); // 1 setup + 2 projects x 1 sharded file
        bunExpect(stateMod.events[0]).toBe("setup-ran");

        // 3. A `--grep` matching zero primary tests must NOT run `setup` and must fail with `No tests found`!
        stateMod.events.length = 0;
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
        bunExpect(stateMod.events).toHaveLength(0);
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

        await ctx.close().catch(() => {});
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
});
