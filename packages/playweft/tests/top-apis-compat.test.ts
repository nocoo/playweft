import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { devices, runPlayweftSuite } from "../src/index";

describe("High-leverage Playwright drop-in APIs", () => {
  test("supports extended mobile device presets", () => {
    expect(devices["iPhone 13"]?.viewport).toEqual({ width: 390, height: 844 });
    expect(devices["iPhone 14"]?.isMobile).toBe(true);
    expect(devices["iPhone 12"]?.hasTouch).toBe(true);
    expect(devices["Pixel 5"]?.defaultBrowserType).toBe("chromium");
    expect(devices["iPad (gen 7)"]?.viewport).toEqual({ width: 810, height: 1080 });
  });

  test("verifies browser fixture, CDPSession, screenshots, permissions, dialogs, downloads, file uploads, storageState, testInfo.attach, and globalSetup/globalTeardown", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pw-top-apis-"));
    const playweftEntry = resolve(import.meta.dir, "../src/index.ts");
    const hookLogPath = join(dir, "global-hooks.log");
    const stateFile = join(dir, "auth-state.json");
    const savedDownload = join(dir, "saved", "report.txt");
    const pageShotPng = join(dir, "shots", "full.png");
    const pageShotJpg = join(dir, "shots", "clip.jpg");
    const locatorShotPng = join(dir, "shots", "card.png");
    const uploadDiskFile = join(dir, "disk-upload.txt");
    writeFileSync(uploadDiskFile, "hello-from-disk", "utf8");

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/download") {
          return new Response("playweft-download-payload-42", {
            headers: {
              "content-type": "text/plain; charset=utf-8",
              "content-disposition": 'attachment; filename="report.txt"',
            },
          });
        }
        if (u.pathname === "/popup-dest") {
          return new Response(
            `<!doctype html><html><head><title>Popup Dest</title></head><body><main><h1>Popup Destination</h1><button id="self-close" type="button" onclick="window.close()">Close Me</button></main></body></html>`,
            { headers: { "content-type": "text/html; charset=utf-8" } },
          );
        }
        return new Response(
          `<!doctype html><html><head><title>Top APIs</title></head><body style="margin:0;background:#fff;height:1400px">
            <main id="card" style="width:240px;height:100px;background:#eef;padding:12px">
              <h1>API Matrix</h1>
              <input id="file-input" type="file" multiple />
              <div id="file-out"></div>
              <button id="btn-alert" type="button" onclick="alert('hello-alert'); window.__alertDone = true;">Alert</button>
              <button id="btn-confirm" type="button" onclick="window.__confirmRes = confirm('confirm?')">Confirm</button>
              <button id="btn-prompt" type="button" onclick="window.__promptRes = prompt('name?', 'guest')">Prompt</button>
              <a id="dl-link" href="/download">Download Report</a>
              <a id="popup-link" href="/popup-dest" target="_blank">Open Popup Link</a>
              <button id="popup-btn" type="button" onclick="window.open('/popup-dest', '_blank')">Open Popup JS</button>
            </main>
            <script>
              document.getElementById('file-input').addEventListener('change', async (ev) => {
                const files = Array.from(ev.target.files || []);
                const texts = [];
                for (const f of files) {
                  texts.push(f.name + ':' + (await f.text()));
                }
                document.getElementById('file-out').textContent = texts.join('|');
              });
            </script>
          </body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
    });
    const baseUrl = `http://127.0.0.1:${server.port}`;

    writeFileSync(
      join(dir, "global-setup.ts"),
      `import { appendFileSync } from "node:fs";
export default async function globalSetup() {
  appendFileSync(${JSON.stringify(hookLogPath)}, "setup\\n");
  return async () => {
    appendFileSync(${JSON.stringify(hookLogPath)}, "setup-teardown\\n");
  };
}\n`,
    );

    writeFileSync(
      join(dir, "global-teardown.ts"),
      `import { appendFileSync } from "node:fs";
export default async function globalTeardown() {
  appendFileSync(${JSON.stringify(hookLogPath)}, "teardown\\n");
}\n`,
    );

    writeFileSync(
      join(dir, "playwright.config.ts"),
      `import { defineConfig } from ${JSON.stringify(playweftEntry)};
export default defineConfig({
  testDir: ".",
  timeout: 20000,
  workers: 1,
  outputDir: "./pw-out",
  globalSetup: "./global-setup.ts",
  globalTeardown: "./global-teardown.ts",
  use: { baseURL: ${JSON.stringify(baseUrl)} },
});\n`,
    );

    writeFileSync(
      join(dir, "compat.spec.ts"),
      `import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { expect, test } from ${JSON.stringify(playweftEntry)};

const workerBrowserTest = test.extend<{ sharedVersion: string }>({
  sharedVersion: [
    async ({ browser }, use) => {
      expect(browser.isConnected()).toBe(true);
      await use(browser.version());
    },
    { scope: "worker" },
  ],
});

workerBrowserTest("browser fixture, storageState save/restore, and testInfo.attach/outputPath", async ({ browser, sharedVersion }, testInfo) => {
  appendFileSync(${JSON.stringify(hookLogPath)}, "test-ran\\n");
  expect(sharedVersion).toBe("chromium-headless-shell");

  const ctx1 = await browser.newContext({ viewport: { width: 800, height: 600 } });
  expect(browser.contexts().length).toBe(1);
  const p1 = await ctx1.newPage();
  await p1.goto("/");
  await ctx1.addCookies([{ name: "pw_tok", value: "abc123", url: ${JSON.stringify(baseUrl)} }]);
  await p1.evaluate(() => localStorage.setItem("theme", "brutalist"));
  const saved = await ctx1.storageState({ path: ${JSON.stringify(stateFile)} });
  expect(saved.cookies.some((c) => c.name === "pw_tok" && c.value === "abc123")).toBe(true);
  expect(saved.origins.some((o) => o.localStorage.some((i) => i.name === "theme" && i.value === "brutalist"))).toBe(true);
  await ctx1.close();
  expect(browser.contexts().length).toBe(0);

  // Restore storageState from file into fresh isolated context via browser.newPage
  const p2 = await browser.newPage({ storageState: ${JSON.stringify(stateFile)} });
  await p2.goto("/");
  expect(await p2.evaluate(() => localStorage.getItem("theme"))).toBe("brutalist");
  expect((await p2.context().cookies()).some((c) => c.name === "pw_tok")).toBe(true);
  await p2.context().close();

  // testInfo.outputPath, snapshotPath, attach (body + path)
  const outPath = testInfo.outputPath("note.txt");
  expect(outPath).toContain("pw-out");
  expect(testInfo.snapshotPath("snap.png")).toContain("-snapshots");
  await testInfo.attach("text-note", { body: "attached-body", contentType: "text/plain" });
  await testInfo.attach("disk-ref", { path: ${JSON.stringify(uploadDiskFile)}, contentType: "text/plain" });
  expect(testInfo.attachments).toHaveLength(2);
  expect(existsSync(testInfo.attachments[0]!.path!)).toBe(true);
  expect(readFileSync(testInfo.attachments[0]!.path!, "utf8")).toBe("attached-body");
});

test("screenshots (fullPage, jpeg, omitBackground, locator), CDPSession, and permissions", async ({ page, context }) => {
  await page.goto("/");

  const pngBuf = await page.screenshot({ path: ${JSON.stringify(pageShotPng)}, fullPage: true, omitBackground: true });
  expect(pngBuf[0]).toBe(0x89);
  expect(pngBuf[1]).toBe(0x50);
  expect(existsSync(${JSON.stringify(pageShotPng)})).toBe(true);

  const jpgBuf = await page.screenshot({ path: ${JSON.stringify(pageShotJpg)}, type: "jpeg", quality: 75, clip: { x: 0, y: 0, width: 200, height: 80 } });
  expect(jpgBuf[0]).toBe(0xff);
  expect(jpgBuf[1]).toBe(0xd8);

  const locBuf = await page.locator("#card").screenshot({ path: ${JSON.stringify(locatorShotPng)} });
  expect(locBuf[0]).toBe(0x89);
  expect(existsSync(${JSON.stringify(locatorShotPng)})).toBe(true);

  // CDPSession send + live event listener + detach
  const cdp = await context.newCDPSession(page);
  const evalRes = await cdp.send("Runtime.evaluate", { expression: "21 * 2", returnByValue: true });
  expect(evalRes.result.value).toBe(42);
  const consoleEvents: any[] = [];
  const onConsole = (params: any) => consoleEvents.push(params);
  cdp.on("Runtime.consoleAPICalled", onConsole);
  let onceSeen = false;
  cdp.once("Runtime.consoleAPICalled", () => { onceSeen = true; });
  await page.evaluate(() => console.log("cdp-ping-1"));
  await expect.poll(() => consoleEvents.length).toBeGreaterThanOrEqual(1);
  expect(onceSeen).toBe(true);
  cdp.off("Runtime.consoleAPICalled", onConsole);
  await cdp.detach();
  let detachedErr = false;
  try {
    await cdp.send("Runtime.evaluate", { expression: "1" });
  } catch {
    detachedErr = true;
  }
  expect(detachedErr).toBe(true);

  // context.grantPermissions & clearPermissions
  await context.grantPermissions(["notifications", "clipboard-read", "clipboard-write"], { origin: ${JSON.stringify(baseUrl)} });
  const permState = await page.evaluate(async () => (await navigator.permissions.query({ name: "notifications" as PermissionName })).state);
  expect(permState).toBe("granted");
  await context.clearPermissions();
});

test("dialogs (alert, confirm, prompt, auto-dismiss), downloads, and file uploads (setInputFiles + filechooser)", async ({ page }) => {
  await page.goto("/");

  // Unhandled alert auto-dismisses without deadlocking
  await page.locator("#btn-alert").click();
  expect(await page.evaluate(() => (window as any).__alertDone)).toBe(true);

  // Handled confirm (dismiss -> false)
  const confirmPromise = page.waitForEvent("dialog");
  const clickConfirm = page.locator("#btn-confirm").click();
  const confirmDialog = await confirmPromise;
  expect(confirmDialog.type()).toBe("confirm");
  expect(confirmDialog.message()).toBe("confirm?");
  await confirmDialog.dismiss();
  await clickConfirm;
  expect(await page.evaluate(() => (window as any).__confirmRes)).toBe(false);

  // Handled prompt (accept with text)
  page.once("dialog", async (d) => {
    expect(d.type()).toBe("prompt");
    expect(d.defaultValue()).toBe("guest");
    await d.accept("playweft-user");
  });
  await page.locator("#btn-prompt").click();
  expect(await page.evaluate(() => (window as any).__promptRes)).toBe("playweft-user");

  // File upload via locator.setInputFiles (disk + in-memory FilePayload) and page.setInputFiles
  await page.locator("#file-input").setInputFiles([
    ${JSON.stringify(uploadDiskFile)},
    { name: "mem.txt", mimeType: "text/plain", buffer: Buffer.from("hello-mem", "utf8") },
  ]);
  await expect(page.locator("#file-out")).toHaveText("disk-upload.txt:hello-from-disk|mem.txt:hello-mem");

  await page.setInputFiles("#file-input", []);
  await expect(page.locator("#file-out")).toHaveText("");

  // FileChooser interception
  const fcPromise = page.waitForEvent("filechooser");
  await page.locator("#file-input").click();
  const chooser = await fcPromise;
  expect(chooser.isMultiple()).toBe(true);
  await chooser.setFiles({ name: "chosen.txt", mimeType: "text/plain", buffer: Buffer.from("via-chooser", "utf8") });
  await expect(page.locator("#file-out")).toHaveText("chosen.txt:via-chooser");

  // Real browser download + saveAs + delete
  const dlPromise = page.waitForEvent("download");
  await page.locator("#dl-link").click();
  const dl = await dlPromise;
  expect(dl.suggestedFilename()).toBe("report.txt");
  expect(dl.url()).toContain("/download");
  expect(await dl.failure()).toBeNull();
  const tempPath = await dl.path();
  expect(tempPath).toBeTruthy();
  await dl.saveAs(${JSON.stringify(savedDownload)});
  expect(readFileSync(${JSON.stringify(savedDownload)}, "utf8")).toBe("playweft-download-payload-42");
  await dl.delete();
  expect(existsSync(tempPath!)).toBe(false);
});

test("popups via target=_blank and window.open, context.waitForEvent('page'), and multi-tab context.newPage()", async ({ page, context }) => {
  await page.goto("/");
  await page.evaluate(() => localStorage.setItem("shared_ctx_key", "from-parent"));

  // 1. target="_blank" link -> page.waitForEvent("popup")
  const [popup1] = await Promise.all([
    page.waitForEvent("popup"),
    page.locator("#popup-link").click(),
  ]);
  await popup1.waitForLoadState("domcontentloaded");
  expect(popup1.opener()).toBe(page);
  expect(popup1.context()).toBe(context);
  expect(context.pages().length).toBe(2);
  await expect(popup1).toHaveURL(/\\/popup-dest$/);
  await expect(popup1.getByRole("heading", { name: "Popup Destination" })).toBeVisible();
  expect(await popup1.evaluate(() => localStorage.getItem("shared_ctx_key"))).toBe("from-parent");
  await popup1.close();
  expect(popup1.isClosed()).toBe(true);
  expect(context.pages().length).toBe(1);
  // Parent page MUST remain alive and interactive after closing secondary popup!
  await expect(page.getByRole("heading", { name: "API Matrix" })).toBeVisible();

  // 2. window.open -> context.waitForEvent("page") + self-close via window.close()
  const [popup2] = await Promise.all([
    context.waitForEvent("page"),
    page.locator("#popup-btn").click(),
  ]);
  await expect(popup2.getByRole("heading", { name: "Popup Destination" })).toBeVisible();
  const closeEventPromise = popup2.waitForEvent("close");
  await popup2.locator("#self-close").click();
  await closeEventPromise;
  expect(popup2.isClosed()).toBe(true);

  // 3. Same-context multi-tab via context.newPage()
  let seenFromOnce: any = null;
  context.once("page", (p) => { seenFromOnce = p; });
  const tab2 = await context.newPage();
  expect(seenFromOnce).toBe(tab2);
  await tab2.goto("/popup-dest");
  await expect(tab2.getByRole("heading", { name: "Popup Destination" })).toBeVisible();
  expect(await tab2.evaluate(() => localStorage.getItem("shared_ctx_key"))).toBe("from-parent");
  await tab2.close();
  await expect(page.getByRole("heading", { name: "API Matrix" })).toBeVisible();
});
`,
    );

    try {
      const summary = await runPlayweftSuite({ cwd: dir, noDaemon: true, reporter: "ai" });
      expect(summary.passed).toBe(4);
      expect(summary.failed).toBe(0);

      const hookOrder = readFileSync(hookLogPath, "utf8").trim().split("\n");
      expect(hookOrder).toEqual(["setup", "test-ran", "setup-teardown", "teardown"]);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 25_000);
});
