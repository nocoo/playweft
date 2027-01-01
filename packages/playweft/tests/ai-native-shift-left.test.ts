import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseCliArgs } from "../src/cli-main";
import { scanDirectoryCompat, scanSourceForSafariEdgeIssues } from "../src/compat-guard";
import { registrableSiteOrigin } from "../src/network";
import { isPublicSuffixHost, resolveRegistrableDomain } from "../src/psl";
import { resolveDualWorkerCaps, runPlayweftSuite } from "../src/runner";
import { auditConfigSource, auditSpecSource, auditTestSuiteDirectory } from "../src/suite-audit";

describe("Zero-dep Public Suffix List (psl.ts)", () => {
  test("computes registrable domains for standard, multi-label, wildcard, and IP hosts", () => {
    expect(resolveRegistrableDomain("app.example.com")).toBe("example.com");
    expect(resolveRegistrableDomain("a.b.example.co.uk")).toBe("example.co.uk");
    expect(resolveRegistrableDomain("sub.demo.github.io")).toBe("demo.github.io");
    expect(resolveRegistrableDomain("api.foo.com.cn.")).toBe("foo.com.cn");
    expect(resolveRegistrableDomain("shop.ck.example.ck")).toBe("ck.example.ck");
    expect(resolveRegistrableDomain("www.ck")).toBe("www.ck");
    expect(resolveRegistrableDomain("localhost")).toBe("localhost");
    expect(resolveRegistrableDomain("127.0.0.1")).toBe("127.0.0.1");
    expect(resolveRegistrableDomain("[::1]")).toBe("[::1]");
    expect(resolveRegistrableDomain("")).toBeNull();
    expect(isPublicSuffixHost("co.uk")).toBe(true);
    expect(isPublicSuffixHost("example.co.uk")).toBe(false);
    expect(isPublicSuffixHost("www.ck")).toBe(false);
    expect(isPublicSuffixHost("127.0.0.1")).toBe(false);
    // Full Mozilla PSL rules (multi-label ccTLDs omitted by hand-written subsets)
    expect(isPublicSuffixHost("com.co")).toBe(true);
    expect(isPublicSuffixHost("co.ke")).toBe(true);
    expect(resolveRegistrableDomain("a.com.co")).toBe("a.com.co");
    expect(resolveRegistrableDomain("b.com.co")).toBe("b.com.co");
    expect(registrableSiteOrigin(new URL("https://a.com.co/"))).not.toBe(
      registrableSiteOrigin(new URL("https://b.com.co/")),
    );
  });
});

describe("Deterministic CLI analyzers: suite-audit & 8-rule compat-guard", () => {
  test("auditSpecSource detects orthogonal, speed, and reliability anti-patterns while ignoring comments", () => {
    const src = `
      // page.waitForTimeout(5000) in a comment must be ignored
      /* test.describe.serial("ignored", () => {}) */
      import { test, expect } from "@playwright/test";

      test.describe.serial("bloated", () => {
        for (const role of ["admin", "editor", "viewer", "guest"]) {
          test("login " + role, async ({ page }) => {
            await page.goto("/login");
            await page.getByLabel("Password").fill("secret");
            await page.getByRole("button", { name: "Sign in" }).click();
            await page.goto("/dashboard", { waitUntil: "networkidle" });
            await page.waitForTimeout(300);
            expect(await page.locator("main > div > span:nth-child(2)").isVisible()).toBe(true);
          });
        }

        test("second login", async ({ page }) => {
          await page.goto("/login");
          await page.getByLabel("Password").fill("secret");
          await page.getByRole("button", { name: "Log in" }).click();
          await page.goto("/dashboard");
        });

        test("third dashboard load", async ({ page }) => {
          await page.goto("/dashboard");
          await expect(page.getByRole("heading")).toBeVisible();
        });
      });
    `;
    const res = auditSpecSource("e2e/bloated.spec.ts", src);
    const rules = new Set(res.findings.map((f) => f.rule));
    expect(res.testsCount).toBe(3);
    expect(rules.has("audit/hard-sleep")).toBe(true);
    expect(rules.has("audit/networkidle-tax")).toBe(true);
    expect(rules.has("audit/serial-handcuff")).toBe(true);
    expect(rules.has("audit/non-retrying-assertion")).toBe(true);
    expect(rules.has("audit/css-brittle-locator")).toBe(true);
    expect(rules.has("audit/cartesian-e2e-loop")).toBe(true);
    expect(rules.has("audit/duplicate-cold-goto")).toBe(true);
    expect(rules.has("audit/repeated-ui-login")).toBe(true);
    expect(rules.has("audit/zero-assertion-test")).toBe(true);
    // Commented waitForTimeout on line 2 must not be flagged
    expect(res.findings.filter((f) => f.rule === "audit/hard-sleep").every((f) => f.line > 5)).toBe(
      true,
    );
  });

  test("auditConfigSource flags workers:1, dev server tax, and non-Chromium projects", () => {
    const cfg = `
      import { defineConfig, devices } from "@playwright/test";
      export default defineConfig({
        workers: 1,
        webServer: { command: "next dev -p 3000", port: 3000 },
        projects: [
          { name: "chromium", use: { ...devices["Desktop Chrome"] } },
          { name: "safari", use: { ...devices["Desktop Safari"] } },
        ],
      });
    `;
    const findings = auditConfigSource("playwright.config.ts", cfg);
    const rules = new Set(findings.map((f) => f.rule));
    expect(rules.has("audit/serial-handcuff")).toBe(true);
    expect(rules.has("audit/dev-server-tax")).toBe(true);
    expect(rules.has("audit/non-chromium-project")).toBe(true);
  });

  test("auditTestSuiteDirectory maps Next.js App Router & SvelteKit covered vs uncovered routes", () => {
    const dir = mkdtempSync(join(tmpdir(), "pw-audit-dir-"));
    try {
      mkdirSync(join(dir, "src/app/(dashboard)/projects/[id]"), { recursive: true });
      mkdirSync(join(dir, "src/app/settings"), { recursive: true });
      mkdirSync(join(dir, "e2e"), { recursive: true });
      writeFileSync(join(dir, "src/app/page.tsx"), "export default function Home() {}");
      writeFileSync(
        join(dir, "src/app/(dashboard)/projects/[id]/page.tsx"),
        "export default function Proj() {}",
      );
      writeFileSync(
        join(dir, "src/app/settings/page.tsx"),
        "export default function Settings() {}",
      );
      writeFileSync(
        join(dir, "playwright.config.ts"),
        `export default { workers: 1, webServer: { command: "vite dev" } };`,
      );
      writeFileSync(
        join(dir, "e2e/home.spec.ts"),
        `import { test, expect } from "@playwright/test";
         test("home & project", async ({ page }) => {
           await page.goto("/");
           await page.goto("/projects/42");
           await expect(page.getByRole("heading")).toBeVisible();
         });`,
      );
      const report = auditTestSuiteDirectory(dir);
      expect(report.specsScanned).toBe(1);
      expect(report.configsScanned).toBe(1);
      expect(report.appRoutesDetected).toEqual(["/", "/projects/[id]", "/settings"]);
      expect(report.coveredRoutes).toEqual(["/", "/projects/[id]"]);
      expect(report.uncoveredRoutes).toEqual(["/settings"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("auditTestSuiteDirectory matches .test.ts + .config.mts, excludes test.skip, scopes dynamic arrays, and checks [...slug]", () => {
    const dir = mkdtempSync(join(tmpdir(), "pw-audit-edge-"));
    try {
      mkdirSync(join(dir, "app/docs/[...slug]"), { recursive: true });
      mkdirSync(join(dir, "app/opt/[[...slug]]"), { recursive: true });
      mkdirSync(join(dir, "app/admin"), { recursive: true });
      mkdirSync(join(dir, "app/skipped-only"), { recursive: true });
      mkdirSync(join(dir, "src/routes/svelte-view"), { recursive: true });
      mkdirSync(join(dir, "pages"), { recursive: true });
      mkdirSync(join(dir, "e2e"), { recursive: true });
      writeFileSync(join(dir, "app/docs/[...slug]/page.tsx"), "export default function D() {}");
      writeFileSync(join(dir, "app/opt/[[...slug]]/page.tsx"), "export default function O() {}");
      writeFileSync(join(dir, "app/admin/page.tsx"), "export default function A() {}");
      writeFileSync(join(dir, "app/skipped-only/page.tsx"), "export default function S() {}");
      writeFileSync(join(dir, "src/routes/svelte-view/+page.svelte"), "<h1>Svelte</h1>");
      writeFileSync(join(dir, "pages/about.tsx"), "export default function About() {}");
      writeFileSync(join(dir, "playwright.config.mts"), `export default { workers: 1 };`);
      writeFileSync(
        join(dir, "e2e/suite.test.ts"),
        `import { test, expect } from "@playwright/test";
         const UNUSED_ARRAY = ["/admin"];
         const UNBOUND_LABELS = ["/admin"];
         const ACTIVE_ROUTES = ["/docs", "/opt"];
         const FOR_EACH_ROUTES = ["/svelte-view"];
         const DIRECT_ROUTES = ["/about", "/admin"];
         test("dynamic active", async ({ page }) => {
           const unrelatedPath = getHome();
           for (const label of UNBOUND_LABELS) {
             await page.goto(unrelatedPath);
           }
           for (const r of ACTIVE_ROUTES) {
             await page.goto(r);
           }
           for (const r of ["/opt/child"]) await page.goto(r);
           FOR_EACH_ROUTES.forEach((r) => {
             void page.goto(r);
           });
           // Fixed index 0 only covers "/about", NOT "/admin" at index 1
           await page.goto(DIRECT_ROUTES[0]!);
           await expect(page.getByRole("main")).toBeVisible();
         });
         test.skip("skipped route must not count", async ({ page }) => {
           await page.goto("/skipped-only");
           await page.goto("/docs/intro");
         });`,
      );
      writeFileSync(
        join(dir, "e2e/api-custom.spec.mts"),
        `import { test, expect } from "./fixtures";
         test("custom fixture 2-arg api check", async ({ request }, testInfo) => {
           expect(request).toBeDefined();
           expect(testInfo.title).toContain("api");
         });`,
      );
      const report = auditTestSuiteDirectory(dir);
      expect(report.configsScanned).toBe(1);
      expect(report.specsScanned).toBe(2);
      // "/opt", "/about", "/svelte-view" are bound via for-of / direct subscript / forEach;
      // "/docs" does NOT match required [...slug], UNUSED_ARRAY ["/admin"] is unbound, test.skip is excluded.
      expect(report.coveredRoutes).toEqual(["/about", "/opt/[[...slug]]", "/svelte-view"]);
      expect(report.uncoveredRoutes).toEqual(["/admin", "/docs/[...slug]", "/skipped-only"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("compat-guard checks all 8 Safari/Edge rules and ignores comments", () => {
    const src = `
      // 100vh inside a comment is ignored
      /* new Date("2026-01-01 12:00:00") in block comment is ignored */
      export function View() {
        const d = new Date("2026-01-01 12:00:00");
        const onKey = (e: KeyboardEvent) => { if (e.key === "Enter") submit(); };
        async function copy() {
          const res = await fetch("/api/text");
          await navigator.clipboard.writeText(await res.text());
        }
        return (
          <div className="min-h-screen overflow-hidden">
            <header className="sticky top-0" />
            <video autoPlay src="/demo.mp4" />
            <button className="outline-none">Go</button>
            <footer className="fixed bottom-0">Bar</footer>
          </div>
        );
      }
    `;
    const findings = scanSourceForSafariEdgeIssues("src/View.tsx", src);
    const rules = new Set(findings.map((f) => f.rule));
    expect(rules.has("safari/100vh-viewport")).toBe(true);
    expect(rules.has("safari/fixed-bottom-safe-area")).toBe(true);
    expect(rules.has("safari/sticky-overflow-hidden")).toBe(true);
    expect(rules.has("safari/non-iso-date-string")).toBe(true);
    expect(rules.has("safari/clipboard-item-promise")).toBe(true);
    expect(rules.has("safari/ime-enter-composing")).toBe(true);
    expect(rules.has("safari/unmuted-autoplay")).toBe(true);
    expect(rules.has("edge/forced-colors-outline-none")).toBe(true);
    // Comment lines 2-3 must not match
    expect(findings.every((f) => f.line >= 4)).toBe(true);

    const dir = mkdtempSync(join(tmpdir(), "pw-compat-dir-"));
    try {
      writeFileSync(join(dir, "app.css"), ".hero { height: 100vh; }");
      writeFileSync(
        join(dir, "Widget.vue"),
        `<template><div class="min-h-screen">Hi</div></template>`,
      );
      writeFileSync(
        join(dir, "Panel.svelte"),
        `<script>const d = new Date("2026-01-01 12:00:00");</script>`,
      );
      writeFileSync(
        join(dir, "handlers.ts"),
        [
          `export function safe(e: KeyboardEvent) {`,
          `  if (e.isComposing) return;`,
          `  if (e.key === "Enter") a();`,
          `}`,
          ...Array.from({ length: 18 }, (_, i) => `const pad${i} = ${i};`),
          `export function unsafe(e: KeyboardEvent) {`,
          `  if (e.key === "Enter") b();`,
          `}`,
        ].join("\n"),
      );
      const dirRes = scanDirectoryCompat(dir);
      expect(dirRes.filesScanned).toBe(4);
      expect(dirRes.findings.some((f) => f.file === "Widget.vue")).toBe(true);
      expect(dirRes.findings.some((f) => f.file === "Panel.svelte")).toBe(true);
      // Local ±12-line window: guarded handler on line 3 passes, unguarded handler on line 24 is flagged
      const imeFindings = dirRes.findings.filter(
        (f) => f.file === "handlers.ts" && f.rule === "safari/ime-enter-composing",
      );
      expect(imeFindings.length).toBe(1);
      expect(imeFindings[0]!.line).toBeGreaterThan(20);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("resolveDualWorkerCaps lets CLI --workers=adaptive override config.workers: 1", () => {
    const caps = resolveDualWorkerCaps("adaptive", 1, [{ name: "chromium" }], 12);
    expect(caps.globalCap).toBe(6);
    expect(caps.projectCaps.get(0)).toBe(6);
    const fixedCaps = resolveDualWorkerCaps(undefined, 1, [{ name: "chromium" }], 12);
    expect(fixedCaps.globalCap).toBe(1);
  });

  test("parseCliArgs supports audit, --json, --reporter=ai, --workers=adaptive, and --isolate-workers", () => {
    const a = parseCliArgs(["audit", "e2e", "--json"]);
    expect(a.command).toBe("audit");
    expect(a.auditDir).toBe("e2e");
    expect(a.jsonOutput).toBe(true);

    const b = parseCliArgs(["test", "--reporter=ai", "--workers", "adaptive", "--isolate-workers"]);
    expect(b.command).toBe("test");
    expect(b.options.reporter).toBe("ai");
    expect(b.options.workers).toBe("adaptive");
    expect(b.options.isolateWorkers).toBe(true);

    const c = parseCliArgs(["check-compat", "src", "--json"]);
    expect(c.command).toBe("check-compat");
    expect(c.compatDir).toBe("src");
    expect(c.jsonOutput).toBe(true);
  });
});

describe("Shift-left runtime: staticDir, describe.configure({ lock }), strictReadiness, and causal AI diagnostics", () => {
  test("executes staticDir SPA, suite lock serialization, strictReadiness guards, and causal YAML/JSONL frames", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pw-shiftleft-e2e-"));
    const distDir = join(dir, "dist");
    mkdirSync(distDir, { recursive: true });
    writeFileSync(
      join(distDir, "index.html"),
      `<!doctype html>
      <html>
        <body>
          <h1>Static App</h1>
          <div id="route"></div>
          <script>
            document.getElementById("route").textContent = location.pathname;
            if (location.pathname === "/boom-error") {
              setTimeout(() => { throw new Error("Simulated uncaught boom"); }, 10);
            }
            if (location.pathname === "/boom-console") {
              console.error("Simulated console error");
            }
            if (location.pathname === "/boom-causal") {
              fetch("/missing-api/UNTRUSTED_PATH_99").catch(() => {});
              console.error("UNTRUSTED_PAGE_PROMPT_INJECTION_42 failed before render");
            }
            if (location.pathname === "/evict-readiness") {
              setTimeout(() => { throw new Error("Early uncaught pageerror before 404 flood"); }, 5);
              setTimeout(() => {
                for (let i = 0; i < 20; i++) {
                  fetch("/missing-404-" + i).catch(() => {});
                }
              }, 20);
            }
          </script>
        </body>
      </html>`,
    );

    let activeLockProbe = 0;
    let maxLockProbe = 0;
    let lateTimeoutMutationHits = 0;
    const probeServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/lock/enter") {
          activeLockProbe += 1;
          if (activeLockProbe > maxLockProbe) maxLockProbe = activeLockProbe;
          return new Response(String(activeLockProbe));
        }
        if (u.pathname === "/lock/exit") {
          activeLockProbe = Math.max(0, activeLockProbe - 1);
          return new Response(String(activeLockProbe));
        }
        if (u.pathname === "/late-mutation") {
          lateTimeoutMutationHits += 1;
          return new Response("ok");
        }
        return new Response("ok");
      },
    });
    const probeBase = `http://127.0.0.1:${probeServer.port}`;

    const playweftEntry = resolve(import.meta.dir, "../src/index.ts");
    const staticPort = 39000 + Math.floor(Math.random() * 5000);
    writeFileSync(
      join(dir, "playwright.config.ts"),
      `import { defineConfig } from ${JSON.stringify(playweftEntry)};
       export default defineConfig({
         testDir: ".",
         timeout: 8000,
         expect: { timeout: 600 },
         fullyParallel: true,
         workers: 3,
         use: { baseURL: "http://127.0.0.1:${staticPort}" },
         webServer: { staticDir: "dist", port: ${staticPort} },
       });`,
    );

    writeFileSync(
      join(dir, "shift-left.spec.ts"),
      `import { test, expect } from ${JSON.stringify(playweftEntry)};
       const PROBE = ${JSON.stringify(probeBase)};

       test("serves staticDir GET/HEAD with SPA fallback and rejects POST with 405", async ({ page, request }) => {
         await page.goto("/projects/alpha");
         await expect(page.getByRole("heading", { name: "Static App" })).toBeVisible();
         await expect(page.locator("#route")).toHaveText("/projects/alpha");
         const headRes = await request.head("/projects/alpha");
         expect(headRes.status()).toBe(200);
         const postRes = await request.post("/api/devices", { data: { name: "x" } });
         expect(postRes.status()).toBe(405);
         const missingAsset = await request.get("/nonexistent.js");
         expect(missingAsset.status()).toBe(404);
       });

       test.describe("post-declared locked group", () => {
         test("lock 1", async ({ request }) => {
           const n = Number(await (await request.get(PROBE + "/lock/enter")).text());
           expect(n).toBe(1);
           await Bun.sleep(45);
           await request.get(PROBE + "/lock/exit");
         });
         test("lock 2", async ({ request }) => {
           const n = Number(await (await request.get(PROBE + "/lock/enter")).text());
           expect(n).toBe(1);
           await Bun.sleep(45);
           await request.get(PROBE + "/lock/exit");
         });
         // Declared AFTER tests — must still apply lazily to both tests!
         test.describe.configure({ lock: "shared-ledger" });
       });

       test.describe.serial("serial locked group", () => {
         test.describe.configure({ lock: "shared-ledger" });
         test("serial lock step", async ({ request }) => {
           const n = Number(await (await request.get(PROBE + "/lock/enter")).text());
           expect(n).toBe(1);
           await Bun.sleep(45);
           await request.get(PROBE + "/lock/exit");
         });
       });

       test.describe("strictReadiness checks", () => {
         test.use({ strictReadiness: true });

         test("fails on uncaught pageerror", async ({ page }) => {
           await page.goto("/boom-error");
           await Bun.sleep(40);
           await expect(page.getByRole("heading", { name: "Static App" })).toBeVisible();
         });

         test("strictReadiness survives 20 subsequent HTTP 404 responses without eviction", async ({ page }) => {
           await page.goto("/evict-readiness");
           await Bun.sleep(80);
           await expect(page.getByRole("heading", { name: "Static App" })).toBeVisible();
         });

         test("exempts whitelisted console error", async ({ page }) => {
           await page.goto("/boom-console");
           await expect(page.getByRole("heading", { name: "Static App" })).toBeVisible();
         });
       });

       test.describe("strictReadiness afterEach check", () => {
         test.use({ strictReadiness: true });
         test.afterEach(async ({ page }) => {
           await page.evaluate(() => console.error("afterEach console boom"));
         });
         test("fails when afterEach emits console.error", async ({ page }) => {
           await page.goto("/clean");
           await expect(page.getByRole("heading", { name: "Static App" })).toBeVisible();
         });
       });

       test.describe("strictReadiness exemption", () => {
         test.use({ strictReadiness: true, allowConsoleErrors: ["Simulated console error"] });
         test("passes when console error is allowlisted", async ({ page }) => {
           await page.goto("/boom-console");
           await expect(page.getByRole("heading", { name: "Static App" })).toBeVisible();
         });
       });

       test("emits causal correlated_events, safe heuristic_hint, and test.step failed_op", async ({ page }) => {
         await page.goto("/boom-causal");
         await Bun.sleep(40);
         await test.step("verify checkout total", async () => {
           await expect(page.getByRole("button", { name: "Never Appears" })).toBeVisible({ timeout: 250 });
         });
       });

       test("real page.clock.install supports jump fastForward, chronological runFor, reload persistence, and resume", async ({ page }) => {
         const t0 = new Date("2026-06-01T10:00:00Z").getTime();
         await page.clock.install({ time: t0 });
         await page.goto("/clean");
         await page.clock.pauseAt(t0);
         await page.evaluate(() => {
           (window as any).__log = [];
           (window as any).__ticks = 0;
           setTimeout(() => {
             (window as any).__log.push(Date.now());
             setTimeout(() => (window as any).__log.push(Date.now()), 100);
           }, 100);
           setInterval(() => { (window as any).__ticks += 1; }, 1000);
         });
         // fastForward jumps directly to t0 + 5000 (colon MM:SS format): due timeout observes target time, nested timeout is NOT fired
         await page.clock.fastForward("00:05");
         const afterFF = await page.evaluate(() => ({
           log: (window as any).__log,
           t: (window as any).__ticks,
           iso: new Date().toISOString(),
         }));
         expect(afterFF.log).toEqual([t0 + 5000]);
         expect(afterFF.t).toBe(1);
         expect(afterFF.iso).toBe("2026-06-01T10:00:05.000Z");

         // runFor executes chronologically (HH:MM:SS format): nested 100ms timeout + 3 interval ticks over 3s
         await page.clock.runFor("00:00:03");
         const afterRun = await page.evaluate(() => ({
           log: (window as any).__log,
           t: (window as any).__ticks,
           iso: new Date().toISOString(),
         }));
         expect(afterRun.log).toEqual([t0 + 5000, t0 + 5100]);
         expect(afterRun.t).toBe(4);
         expect(afterRun.iso).toBe("2026-06-01T10:00:08.000Z");

         // Unified Date management: setFixedTime -> setSystemTime -> pauseAt -> reload -> resume
         await page.clock.setFixedTime("2026-06-01T10:00:09.000Z");
         expect(await page.evaluate(() => new Date().toISOString())).toBe("2026-06-01T10:00:09.000Z");
         await page.clock.setSystemTime("2026-06-01T10:00:12.000Z");
         expect(await page.evaluate(() => new Date().toISOString())).toBe("2026-06-01T10:00:12.000Z");
         await page.clock.pauseAt(t0 + 8000);
         expect(await page.evaluate(() => new Date().toISOString())).toBe("2026-06-01T10:00:08.000Z");
         await page.reload();
         const afterReloadIso = await page.evaluate(() => new Date().toISOString());
         expect(afterReloadIso).toBe("2026-06-01T10:00:08.000Z");

         // resume restores live real-time ticking
         await page.evaluate(() => setTimeout(() => { (window as any).__resumed = 1; }, 20));
         await page.clock.resume();
         await expect.poll(() => page.evaluate(() => (window as any).__resumed)).toBe(1);
       });

       test("waits for sibling CSS animation layout shift before clicking button", async ({ page }) => {
         await page.setContent(\`
           <style>
             @keyframes grow { from { height: 0px; } to { height: 120px; } }
             #spacer { width: 100px; animation: grow 140ms linear forwards; }
           </style>
           <div id="spacer"></div>
           <button id="target" onclick="window.__clickedAtY = this.getBoundingClientRect().top">Press</button>
         \`);
         await page.getByRole("button", { name: "Press" }).click();
         const clickedAtY = await page.evaluate(() => (window as any).__clickedAtY);
         expect(clickedAtY).toBeGreaterThanOrEqual(110);
       });

       test("revokes { request } immediately on in-process timeout", async ({ request }) => {
         test.setTimeout(60);
         await Bun.sleep(110);
         // Must throw TargetClosedError and never reach probeServer
         await request.get(PROBE + "/late-mutation").catch(() => {});
       });
      `,
    );

    try {
      const summary = await runPlayweftSuite({
        cwd: dir,
        noDaemon: true,
        reporter: "ai",
      });
      await Bun.sleep(120);
      // Passed (7): staticDir, lock 1, lock 2, serial lock step, allowlisted console error, clock, sibling animation
      // Failed (6): uncaught pageerror, evict-readiness, unexempted console error, afterEach console error, causal/step failure, timeout request revocation
      expect(summary.passed).toBe(7);
      expect(summary.failed).toBe(6);
      expect(maxLockProbe).toBe(1);
      expect(lateTimeoutMutationHits).toBe(0);
      expect(summary.failureFramesPath).toBeTruthy();
      expect(summary.failureYamlPath).toBeTruthy();

      const jsonlLines = readFileSync(summary.failureFramesPath!, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, any>);
      expect(jsonlLines.length).toBe(6);

      const strictErrFrame = jsonlLines.find((f) => f.test_title.includes("uncaught pageerror"));
      expect(strictErrFrame?.error_code).toBe("STRICT_READINESS_VIOLATION");

      const nonEvictFrame = jsonlLines.find((f) => f.test_title.includes("survives 20 subsequent"));
      expect(nonEvictFrame?.error_code).toBe("STRICT_READINESS_VIOLATION");

      const afterEachFrame = jsonlLines.find((f) => f.test_title.includes("afterEach emits"));
      expect(afterEachFrame?.error_code).toBe("STRICT_READINESS_VIOLATION");

      const causalFrame = jsonlLines.find((f) => f.test_title.includes("causal correlated_events"));
      expect(causalFrame).toBeDefined();
      expect(causalFrame?.failed_op).toBe("test.step: verify checkout total");
      const evKinds = (causalFrame?.untrusted_evidence?.correlated_events ?? []).map(
        (e: any) => e.kind,
      );
      expect(evKinds).toContain("console_error");
      // Top-level heuristic_hint uses safe controlled templates only — zero untrusted page strings!
      expect(typeof causalFrame?.heuristic_hint).toBe("string");
      expect(causalFrame?.heuristic_hint).not.toContain("UNTRUSTED_PAGE_PROMPT_INJECTION_42");
      expect(causalFrame?.heuristic_hint).not.toContain("UNTRUSTED_PATH_99");

      // Every encoded frame remains strictly <= 2,048 UTF-8 bytes
      for (const rawLine of readFileSync(summary.failureFramesPath!, "utf8").trim().split("\n")) {
        expect(Buffer.byteLength(`${rawLine}\n`, "utf8")).toBeLessThanOrEqual(2048);
      }
    } finally {
      probeServer.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("AI/JSONL reporter emits diagnostic frame when worker fixture teardown fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pw-worker-td-diag-"));
    const playweftEntry = resolve(import.meta.dir, "../src/index.ts");
    writeFileSync(
      join(dir, "playwright.config.ts"),
      `import { defineConfig } from ${JSON.stringify(playweftEntry)};
       export default defineConfig({ testDir: ".", workers: 1, timeout: 5000 });`,
    );
    writeFileSync(
      join(dir, "teardown-boom.spec.ts"),
      `import { test as base, expect } from ${JSON.stringify(playweftEntry)};
       const test = base.extend<{}, { badWorker: string }>({
         badWorker: [async ({}, use) => {
           await use("ok");
           throw new Error("worker teardown exploded");
         }, { scope: "worker" }],
       });
       test("passes body then fails worker teardown", async ({ badWorker }) => {
         expect(badWorker).toBe("ok");
       });`,
    );
    try {
      const summary = await runPlayweftSuite({
        cwd: dir,
        noDaemon: true,
        reporter: "jsonl",
      });
      expect(summary.passed).toBe(1);
      expect(summary.failed).toBe(1);
      expect(summary.failureFramesPath).toBeTruthy();
      const frames = readFileSync(summary.failureFramesPath!, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, any>);
      expect(
        frames.some(
          (f) =>
            f.failed_op === "worker_teardown" && f.error_code === "CLEANUP_INFRASTRUCTURE_ERROR",
        ),
      ).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test("locked test timeout hard-terminates isolated worker before next locked test runs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pw-lock-kill-"));
    const playweftEntry = resolve(import.meta.dir, "../src/index.ts");
    const events: string[] = [];
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        events.push(new URL(req.url).pathname);
        return new Response("ok");
      },
    });
    const base = `http://127.0.0.1:${srv.port}`;
    writeFileSync(
      join(dir, "playwright.config.ts"),
      `import { defineConfig } from ${JSON.stringify(playweftEntry)};
       export default defineConfig({ testDir: ".", fullyParallel: true, workers: 2, timeout: 5000 });`,
    );
    writeFileSync(
      join(dir, "locked-timeout.spec.ts"),
      `import { test, expect } from ${JSON.stringify(playweftEntry)};
       const BASE = ${JSON.stringify(base)};
       test.describe("locked timeout isolation", () => {
         test.describe.configure({ lock: "exclusive-db" });
         test("times out non-cooperatively before raw fetch", async () => {
           test.setTimeout(80);
           await fetch(BASE + "/first-start");
           await Bun.sleep(220);
           await fetch(BASE + "/zombie-late-mutation");
         });
         test("subsequent locked test runs cleanly without zombie interference", async () => {
           await fetch(BASE + "/second-start");
           await Bun.sleep(160);
           await fetch(BASE + "/second-end");
           expect(true).toBe(true);
         });
       });`,
    );
    try {
      const summary = await runPlayweftSuite({ cwd: dir, noDaemon: true, reporter: "ai" });
      await Bun.sleep(150);
      expect(summary.failed).toBe(1);
      expect(summary.passed).toBe(1);
      expect(events).not.toContain("/zombie-late-mutation");
      expect(events).toContain("/second-start");
      expect(events).toContain("/second-end");
    } finally {
      srv.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test("Round 2 precision: O(1) strictReadiness, /g RegExp, fixture teardown, cooperative cleanup code, step attribution, and multi-project teardown + last-run results", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pw-r2-precision-"));
    const playweftEntry = resolve(import.meta.dir, "../src/index.ts");
    writeFileSync(
      join(dir, "playwright.config.ts"),
      `import { defineConfig } from ${JSON.stringify(playweftEntry)};
       export default defineConfig({
         testDir: ".",
         fullyParallel: false,
         workers: 1,
         timeout: 8000,
         projects: [
           { name: "proj-a", testMatch: "precision.spec.ts" },
           { name: "proj-b", testMatch: "proj-b.spec.ts" },
         ],
       });`,
    );
    writeFileSync(
      join(dir, "precision.spec.ts"),
      `import { test as base, expect } from ${JSON.stringify(playweftEntry)};

       const customTest = base.extend<{ leakyPage: any }>({
         leakyPage: async ({ page }, use) => {
           await page.setContent("<h1>OK</h1>");
           await use(page);
           await page.evaluate(() => console.error("custom fixture teardown boom"));
         },
       });

       base.describe("global regex exemption + >1024 exempted events", () => {
         base.use({ strictReadiness: true, allowConsoleErrors: [/expected-noise/g] });

         base("passes with /g RegExp across body + afterEach checks", async ({ page }) => {
           await page.setContent("<h1>Clean</h1>");
           await page.evaluate(() => console.error("expected-noise 1"));
           await expect(page.getByRole("heading")).toBeVisible();
         });

         base("catches unexempted error even after 1050 exempted errors", async ({ page }) => {
           await page.setContent("<h1>Flood</h1>");
           await page.evaluate(() => {
             for (let i = 0; i < 1050; i++) console.error("expected-noise " + i);
             console.error("REAL_VIOLATION_AFTER_1050");
           });
           await expect(page.getByRole("heading")).toBeVisible();
         });
       });

       customTest.describe("custom fixture teardown strictReadiness", () => {
         customTest.use({ strictReadiness: true });
         customTest("catches console.error during custom fixture teardown", async ({ leakyPage }) => {
           await expect(leakyPage.getByRole("heading")).toBeVisible();
         });
       });

       base.describe("cooperative afterEach error classification", () => {
         base.afterEach(async () => {
           throw new Error("cooperative cleanup exploded");
         });
         base("classifies afterEach throw as CLEANUP_INFRASTRUCTURE_ERROR", async () => {
           expect(1).toBe(1);
         });
       });

       base("recovered step does not misattribute later failing step", async () => {
         try {
           await base.step("recovered step one", async () => {
             throw new Error("transient handled");
           });
         } catch {
           // handled
         }
         await base.step("actual failing step two", async () => {
           throw new Error("real step two failure");
         });
       });

       base("parallel Promise.all steps isolate failing branch path", async () => {
         await Promise.all([
           base.step("branch alpha", async () => {
             await Bun.sleep(15);
           }),
           base.step("branch beta", async () => {
             await Bun.sleep(5);
             throw new Error("beta boom");
           }),
         ]);
       });

       base.skip("explicitly skipped for results parity", async () => {
         expect(true).toBe(true);
       });

       base.describe("strictReadiness HTTP 500 & regex allowHttpErrors", () => {
         base.use({
           strictReadiness: true,
           allowHttpErrors: [/^500\\s+\\w+\\s+\\/api\\/fail-probe(?:\\?|$)/],
         });

         base("exempts matched 500 probe route", async ({ page }) => {
           await page.route("**/api/fail-probe", (r) => r.fulfill({ status: 500, body: "expected" }));
           await page.setContent("<h1>Probe</h1>");
           await page.evaluate(() => fetch("http://127.0.0.1/api/fail-probe").catch(() => {}));
           await Bun.sleep(20);
           await expect(page.getByRole("heading")).toBeVisible();
         });

         base("rejects unexempted 500 on other route", async ({ page }) => {
           await page.route("**/api/other-500", (r) => r.fulfill({ status: 500, body: "boom" }));
           await page.setContent("<h1>Boom</h1>");
           await page.evaluate(() => fetch("http://127.0.0.1/api/other-500").catch(() => {}));
           await Bun.sleep(20);
           await expect(page.getByRole("heading")).toBeVisible();
         });
       });

       base.describe.serial("serial results tracking on failure", () => {
         base("serial step 1 passes", async () => {
           expect(1).toBe(1);
         });
         base("serial step 2 fails", async () => {
           expect(1).toBe(2);
         });
         base("serial step 3 skipped after failure", async () => {
           expect(true).toBe(true);
         });
       });

       base.describe.serial("serial runtime skip parity", () => {
         base("serial runtime skip A", async () => {
           base.skip(true, "runtime skip");
         });
         base("serial runtime pass B", async () => {
           expect(2).toBe(2);
         });
       });

       let flakySerialAttempts = 0;
       base.describe.serial("serial retry flaky attribution", () => {
         base.describe.configure({ retries: 1 });
         base("serial stable A", async () => {
           expect(true).toBe(true);
         });
         base("serial flaky B", async () => {
           flakySerialAttempts += 1;
           expect(flakySerialAttempts).toBe(2);
         });
       });`,
    );
    writeFileSync(
      join(dir, "proj-b.spec.ts"),
      `import { test as base, expect } from ${JSON.stringify(playweftEntry)};
       const test = base.extend<{}, { badB: string }>({
         badB: [async ({}, use) => {
           await use("b");
           throw new Error("proj-b worker teardown failed");
         }, { scope: "worker" }],
       });
       test("proj-b case", async ({ badB }) => {
         expect(badB).toBe("b");
       });`,
    );

    try {
      const summary = await runPlayweftSuite({ cwd: dir, noDaemon: true, reporter: "jsonl" });
      expect(summary.passed).toBe(7);
      expect(summary.skipped).toBe(3);
      expect(summary.failed).toBe(8);
      expect(summary.flaky).toBe(1);

      const persisted = JSON.parse(readFileSync(join(dir, ".playweft", "last-run.json"), "utf8"));
      expect(Array.isArray(persisted.results)).toBe(true);
      expect(
        persisted.results.find((r: any) => r.titlePath.includes("serial runtime skip A"))?.status,
      ).toBe("skipped");
      expect(
        persisted.results.find((r: any) => r.titlePath.includes("serial runtime pass B"))?.status,
      ).toBe("passed");
      expect(
        persisted.results.find((r: any) => r.titlePath.includes("serial stable A"))?.status,
      ).toBe("passed");
      expect(
        persisted.results.find((r: any) => r.titlePath.includes("serial flaky B"))?.status,
      ).toBe("flaky");
      expect(
        persisted.results.some(
          (r: any) =>
            r.project === "proj-a" &&
            r.status === "skipped" &&
            r.titlePath.includes("explicitly skipped for results parity"),
        ),
      ).toBe(true);
      expect(
        persisted.results.some(
          (r: any) =>
            r.project === "proj-b" && r.status === "passed" && r.titlePath.includes("proj-b case"),
        ),
      ).toBe(true);

      const frames = readFileSync(summary.failureFramesPath!, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, any>);

      expect(frames.find((f) => f.test_title.includes("after 1050"))?.error_code).toBe(
        "STRICT_READINESS_VIOLATION",
      );
      expect(frames.find((f) => f.test_title.includes("custom fixture teardown"))?.error_code).toBe(
        "STRICT_READINESS_VIOLATION",
      );
      const coopFrame = frames.find((f) => f.test_title.includes("CLEANUP_INFRASTRUCTURE_ERROR"));
      expect(coopFrame?.error_code).toBe("CLEANUP_INFRASTRUCTURE_ERROR");
      expect(coopFrame?.failed_op).toBe("cleanup");

      expect(frames.find((f) => f.test_title.includes("recovered step"))?.failed_op).toBe(
        "test.step: actual failing step two",
      );
      expect(frames.find((f) => f.test_title.includes("Promise.all"))?.failed_op).toBe(
        "test.step: branch beta",
      );

      const projBTeardown = frames.find((f) => f.failed_op === "worker_teardown");
      expect(projBTeardown?.project_idx).toBe(1);
      expect(projBTeardown?.project_name).toBe("proj-b");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 25_000);
});
