import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  executeBrowserInstall,
  findCachedHeadlessShell,
  normalizeInstallTargets,
  PLAYWRIGHT_BROWSER_VERSION,
  planBrowserInstall,
  resolveBrowsersCacheDir,
  resolvePlaywrightBrowserVersion,
} from "../src/browser-install";
import { parseCliArgs } from "../src/cli-main";
import { resolvePlatformPackageName } from "../src/ffi-client";
import { runPlayweftSuite } from "../src/runner";

describe("Decoupled browser install & standard cache alignment", () => {
  test("resolves Playwright browser version and standard PLAYWRIGHT_BROWSERS_PATH cache directories", () => {
    expect(resolvePlaywrightBrowserVersion({})).toBe(PLAYWRIGHT_BROWSER_VERSION);
    expect(resolvePlaywrightBrowserVersion({ PLAYWEFT_PLAYWRIGHT_VERSION: "1.67.0" })).toBe(
      "1.67.0",
    );

    expect(resolveBrowsersCacheDir({}, "darwin", "/Users/alice")).toBe(
      "/Users/alice/Library/Caches/ms-playwright",
    );
    expect(resolveBrowsersCacheDir({}, "linux", "/home/alice")).toBe(
      "/home/alice/.cache/ms-playwright",
    );
    expect(
      resolveBrowsersCacheDir(
        { PLAYWRIGHT_BROWSERS_PATH: "/opt/pw-cache" },
        "linux",
        "/home/alice",
      ),
    ).toBe("/opt/pw-cache");
    expect(resolveBrowsersCacheDir({ PLAYWRIGHT_BROWSERS_PATH: "0" }, "linux", "/home/alice")).toBe(
      "/home/alice/.cache/ms-playwright",
    );
  });

  test("normalizes browser targets to chromium-headless-shell and reports skipped non-Chromium browsers", () => {
    expect(normalizeInstallTargets([])).toEqual({
      targets: ["chromium-headless-shell"],
      skippedNonChromium: [],
    });
    expect(normalizeInstallTargets(["chromium", "webkit", "firefox", "webkit"])).toEqual({
      targets: ["chromium-headless-shell"],
      skippedNonChromium: ["webkit", "firefox"],
    });
  });

  test("scans cached headless shell by highest revision and short-circuits install on cache hit", () => {
    const dir = mkdtempSync(join(tmpdir(), "pw-cache-scan-"));
    try {
      expect(findCachedHeadlessShell(join(dir, "missing"))).toBeNull();
      expect(findCachedHeadlessShell(dir)).toBeNull();

      const revOld = join(dir, "chromium_headless_shell-1255", "chrome-linux");
      const revNew = join(dir, "chromium_headless_shell-1260", "chrome-headless-shell-linux64");
      mkdirSync(revOld, { recursive: true });
      mkdirSync(revNew, { recursive: true });
      mkdirSync(join(dir, "chromium_headless_shell-notanumber"), { recursive: true });
      writeFileSync(join(revOld, "headless_shell"), "old");
      const expectedNew = join(revNew, "chrome-headless-shell");
      writeFileSync(expectedNew, "new");

      const found = findCachedHeadlessShell(dir);
      expect(found).toEqual({ revision: 1260, executablePath: expectedNew });

      const cachedPlan = planBrowserInstall({
        mode: "install",
        browsers: ["chromium"],
        env: { PLAYWRIGHT_BROWSERS_PATH: dir },
        platform: "linux",
      });
      expect(cachedPlan.action).toBe("cached");
      expect(cachedPlan.command).toBeNull();
      expect(cachedPlan.cached?.executablePath).toBe(expectedNew);

      const cachedWithDepsLinux = planBrowserInstall({
        mode: "install",
        browsers: ["chromium"],
        withDeps: true,
        env: { PLAYWRIGHT_BROWSERS_PATH: dir },
        platform: "linux",
      });
      expect(cachedWithDepsLinux.action).toBe("install-deps");
      expect(cachedWithDepsLinux.command).toEqual([
        "bunx",
        `playwright@${PLAYWRIGHT_BROWSER_VERSION}`,
        "install-deps",
        "chromium-headless-shell",
      ]);

      const forcePlan = planBrowserInstall({
        mode: "install",
        browsers: ["chromium"],
        withDeps: true,
        force: true,
        env: { PLAYWRIGHT_BROWSERS_PATH: dir },
        platform: "linux",
      });
      expect(forcePlan.action).toBe("install");
      expect(forcePlan.command).toEqual([
        "bunx",
        `playwright@${PLAYWRIGHT_BROWSER_VERSION}`,
        "install",
        "--with-deps",
        "chromium-headless-shell",
      ]);

      const macDepsPlan = planBrowserInstall({
        mode: "install-deps",
        browsers: ["chromium"],
        env: { PLAYWRIGHT_BROWSERS_PATH: dir },
        platform: "darwin",
      });
      expect(macDepsPlan.action).toBe("noop");
      expect(macDepsPlan.command).toBeNull();

      const explicitBin = join(dir, "custom-headless");
      writeFileSync(explicitBin, "custom");
      const explicitPlan = planBrowserInstall({
        mode: "install",
        env: { PLAYWEFT_CHROMIUM_EXECUTABLE: explicitBin },
        platform: "darwin",
      });
      expect(explicitPlan.action).toBe("cached");
      expect(explicitPlan.cached?.executablePath).toBe(explicitBin);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("executes browser install via runner callback and respects dry-run", () => {
    const dir = mkdtempSync(join(tmpdir(), "pw-exec-install-"));
    try {
      const dry = executeBrowserInstall({
        mode: "install",
        browsers: ["chromium"],
        dryRun: true,
        env: { PLAYWRIGHT_BROWSERS_PATH: dir },
        platform: "linux",
      });
      expect(dry.action).toBe("install");
      expect(dry.exitCode).toBe(0);
      expect(dry.executablePath).toBeNull();

      const invokedCmds: string[][] = [];
      const installed = executeBrowserInstall(
        {
          mode: "install",
          browsers: ["chromium"],
          env: { PLAYWRIGHT_BROWSERS_PATH: dir },
          platform: "linux",
        },
        (cmd, env) => {
          invokedCmds.push(cmd);
          const targetDir = join(
            env.PLAYWRIGHT_BROWSERS_PATH!,
            "chromium_headless_shell-1260",
            "chrome-headless-shell-linux64",
          );
          mkdirSync(targetDir, { recursive: true });
          writeFileSync(join(targetDir, "chrome-headless-shell"), "bin");
          return 0;
        },
      );
      expect(invokedCmds).toEqual([
        ["bunx", `playwright@${PLAYWRIGHT_BROWSER_VERSION}`, "install", "chromium-headless-shell"],
      ]);
      expect(installed.exitCode).toBe(0);
      expect(installed.executablePath).toBe(
        join(
          dir,
          "chromium_headless_shell-1260",
          "chrome-headless-shell-linux64",
          "chrome-headless-shell",
        ),
      );

      const failed = executeBrowserInstall(
        {
          mode: "install-deps",
          env: { PLAYWRIGHT_BROWSERS_PATH: dir },
          platform: "linux",
        },
        () => 2,
      );
      expect(failed.exitCode).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parses install and install-deps CLI subcommands and compatibility flags", () => {
    const p1 = parseCliArgs([
      "install",
      "--with-deps",
      "--force",
      "--dry-run",
      "--only-shell",
      "chromium",
      "webkit",
    ]);
    expect(p1.command).toBe("install");
    expect(p1.installWithDeps).toBe(true);
    expect(p1.installForce).toBe(true);
    expect(p1.installDryRun).toBe(true);
    expect(p1.installBrowsers).toEqual(["chromium", "webkit"]);

    const p2 = parseCliArgs(["install-deps", "chromium", "--json", "--print-path"]);
    expect(p2.command).toBe("install-deps");
    expect(p2.jsonOutput).toBe(true);
    expect(p2.installPrintPath).toBe(true);

    expect(parseCliArgs(["install", "--help"]).command).toBe("help");
    expect(() => parseCliArgs(["install", "--unknown-flag"])).toThrow("Unknown CLI option");
  });

  test("maps host platform/arch to optionalDependencies native package names", () => {
    expect(resolvePlatformPackageName("darwin", "arm64")).toBe("@nocoo/playweft-darwin-arm64");
    expect(resolvePlatformPackageName("darwin", "x64")).toBe("@nocoo/playweft-darwin-x64");
    expect(resolvePlatformPackageName("linux", "x64")).toBe("@nocoo/playweft-linux-x64");
    expect(resolvePlatformPackageName("linux", "arm64")).toBe("@nocoo/playweft-linux-arm64");
    expect(resolvePlatformPackageName("win32", "x64")).toBeNull();
  });
});

describe("DOM microkernel non-geometric animation fast path & staticDir memory cache", () => {
  test("skips 2-frame rAF tax on pure paint animations while still blocking on geometric layout shifts and caching staticDir", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pw-perf-opt-"));
    const distDir = join(dir, "dist");
    mkdirSync(distDir, { recursive: true });
    const playweftEntry = resolve(import.meta.dir, "../src/index.ts");
    const port = 43900 + Math.floor(Math.random() * 500);

    writeFileSync(
      join(distDir, "index.html"),
      `<!doctype html><html><head><title>Perf App</title>
        <style>
          @keyframes pulseOpacity { 0%, 100% { opacity: 0.4; } 50% { opacity: 1; } }
          @keyframes growSpacer { from { height: 0px; } to { height: 110px; } }
          #badge { animation: pulseOpacity 2s infinite; }
          #paint-btn {
            transition: color 800ms linear, background-color 800ms linear, border-color 800ms linear;
            color: #111; background: #eee; border: 1px solid #333;
          }
          #paint-btn.lit { color: #fff; background: #000; border-color: #09f; }
          #spacer.growing { animation: growSpacer 140ms linear forwards; }
        </style>
      </head><body>
        <div id="badge">Live</div>
        <button id="paint-btn" type="button" onclick="window.__paintClicks = (window.__paintClicks || 0) + 1">Paint Btn</button>
        <div id="spacer" style="width: 100px; height: 0px;"></div>
        <button id="shifted-btn" type="button" onclick="window.__shiftedTop = this.getBoundingClientRect().top">Shifted Btn</button>
      </body></html>`,
    );
    writeFileSync(join(distDir, "data.txt"), "v1");

    writeFileSync(
      join(dir, "playwright.config.ts"),
      `import { defineConfig } from ${JSON.stringify(playweftEntry)};
export default defineConfig({
  testDir: ".",
  timeout: 15000,
  workers: 1,
  use: { baseURL: "http://127.0.0.1:${port}" },
  webServer: { staticDir: "dist", port: ${port} },
});`,
    );

    writeFileSync(
      join(dir, "perf.spec.ts"),
      `import { writeFileSync } from "node:fs";
import { expect, test } from ${JSON.stringify(playweftEntry)};

test("clicks rapidly during non-geometric paint animations and refreshes staticDir cache on mtime change", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => {
    document.getElementById("paint-btn")!.classList.add("lit");
  });
  const t0 = performance.now();
  await page.locator("#paint-btn").click();
  const elapsed = performance.now() - t0;
  expect(await page.evaluate(() => (window as any).__paintClicks)).toBe(1);
  // Paint-only transitions + infinite opacity pulse must NOT stall for the 800ms transition duration
  expect(elapsed).toBeLessThan(350);

  // Geometric sibling layout shift must still wait until settled
  await page.evaluate(() => {
    document.getElementById("spacer")!.classList.add("growing");
  });
  await page.locator("#shifted-btn").click();
  expect(await page.evaluate(() => (window as any).__shiftedTop)).toBeGreaterThanOrEqual(105);

  // staticDir memory cache hit + HEAD + malformed URI 400 + mtime invalidation
  const r1 = await page.request.get("/data.txt");
  expect(await r1.text()).toBe("v1");
  const r2 = await page.request.get("/data.txt");
  expect(await r2.text()).toBe("v1");
  const headRes = await page.request.head("/data.txt");
  expect(headRes.status()).toBe(200);
  const badRes = await page.request.get("/%E0%A4%A");
  expect(badRes.status()).toBe(400);

  await Bun.sleep(15);
  writeFileSync(${JSON.stringify(join(distDir, "data.txt"))}, "v2-updated");
  const r3 = await page.request.get("/data.txt");
  expect(await r3.text()).toBe("v2-updated");

  // Fast waitForFunction backoff resolves promptly
  await page.evaluate(() => setTimeout(() => { (window as any).__flag = 42; }, 5));
  await page.waitForFunction(() => (window as any).__flag === 42);
});
`,
    );

    try {
      const summary = await runPlayweftSuite({ cwd: dir, noDaemon: true, reporter: "ai" });
      expect(summary.passed).toBe(1);
      expect(summary.failed).toBe(0);

      // Zero discovered files with --pass-with-no-tests skips browser startup cleanly
      const emptyDir = mkdtempSync(join(tmpdir(), "pw-zero-files-"));
      try {
        const emptySummary = await runPlayweftSuite({
          cwd: emptyDir,
          passWithNoTests: true,
          noDaemon: true,
          reporter: "ai",
        });
        expect(emptySummary.passed).toBe(0);
        expect(emptySummary.failed).toBe(0);
      } finally {
        rmSync(emptyDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
