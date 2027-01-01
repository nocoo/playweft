import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readRunningDaemonMeta, stopRunningDaemon } from "../packages/playweft/src/daemon-client";

const TRACKS = {
  b1: {
    id: "b1" as const,
    label: "Track B1 (playweftd warm vs PW w=2)",
    defaultWorkers: 2,
    minPeakLeases: 2,
    candidateEnv: {} as Record<string, string>,
    pwTimeMs: 3359.0,
    pwRssMb: 1140.5,
    limitTimeMs: 839.0,
    limitRssMb: 285.0,
    pairedTimeRatio: 0.25,
    pairedRssRatio: 0.25,
  },
  b2: {
    id: "b2" as const,
    label: "Track B2 (playweftd warm locked w=6 vs PW w=6)",
    defaultWorkers: 6,
    minPeakLeases: 6,
    candidateEnv: {} as Record<string, string>,
    pwTimeMs: 1861.0,
    pwRssMb: 2753.5,
    limitTimeMs: 465.0,
    limitRssMb: 688.0,
    pairedTimeRatio: 0.25,
    pairedRssRatio: 0.25,
  },
  ci: {
    id: "ci" as const,
    label: "Track CI (cold constrained-runner paired w=2)",
    defaultWorkers: 2,
    minPeakLeases: 2,
    candidateEnv: { PLAYWEFT_NO_DAEMON: "1" } as Record<string, string>,
    pwTimeMs: 3359.0,
    pwRssMb: 1140.5,
    limitTimeMs: 1200.0,
    limitRssMb: 380.0,
    pairedTimeRatio: 0.5,
    pairedRssRatio: 0.5,
  },
};

type TrackDef = (typeof TRACKS)[keyof typeof TRACKS];

interface RoundSample {
  round: number;
  wallMs: number;
  peakRssMb: number;
  sampleCount: number;
  peakActiveLeases: number;
  jointScore: number;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
    : (sorted[mid] ?? 0);
}

async function sampleSubtreeRssMb(rootPids: number[]): Promise<number> {
  const proc = Bun.spawn(["ps", "-axo", "pid=,ppid=,rss="], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const text = await new Response(proc.stdout).text();
  await proc.exited;

  const children = new Map<number, number[]>();
  const rssKbByPid = new Map<number, number>();
  for (const line of text.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3) continue;
    const pid = Number.parseInt(parts[0]!, 10);
    const ppid = Number.parseInt(parts[1]!, 10);
    const rssKb = Number.parseInt(parts[2]!, 10);
    if (!Number.isFinite(pid) || !Number.isFinite(ppid) || !Number.isFinite(rssKb)) continue;
    rssKbByPid.set(pid, rssKb);
    const list = children.get(ppid) ?? [];
    list.push(pid);
    children.set(ppid, list);
  }

  let totalKb = 0;
  const stack = [...rootPids];
  const visited = new Set<number>();
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    totalKb += rssKbByPid.get(cur) ?? 0;
    for (const child of children.get(cur) ?? []) {
      stack.push(child);
    }
  }
  return totalKb / 1024;
}

/**
 * Generates the authoritative 45-case full browser E2E matrix (`9 spec files x 5 distinct action flows`):
 * 1. Route mock (`page.route` + `fulfill`), ARIA heading, label fill + value check, click, testId assertion
 * 2. Checkbox `check`/`toBeChecked`/`uncheck`, `<select>` `selectOption`, collection `toHaveCount` & `toContainText`
 * 3. Keyboard `press("Enter")`, `hover`, `toHaveAttribute`, `toContainClass`, `waitForResponse`
 * 4. SPA client-side history (`pushState`), `toHaveURL(RegExp)`, `goBack`, `toHaveTitle`
 * 5. Active per-test `BrowserContext` isolation check (verifies empty `localStorage` & `cookies` before mutating!)
 */
function createBenchmarkSuite(dir: string, pkgImport: string, baseUrl: string, workers: number) {
  writeFileSync(
    join(dir, "playwright.config.ts"),
    `import { defineConfig, devices } from ${JSON.stringify(pkgImport)};
export default defineConfig({
  testDir: ".",
  timeout: 15000,
  expect: { timeout: 3000 },
  workers: ${workers},
  fullyParallel: true,
  use: { baseURL: ${JSON.stringify(baseUrl)} },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chromium"] } }],
});\n`,
  );

  for (let f = 1; f <= 9; f++) {
    const b = (f - 1) * 5;
    writeFileSync(
      join(dir, `suite-${f}.spec.ts`),
      `import { test, expect } from ${JSON.stringify(pkgImport)};

test.describe("Suite ${f}", () => {
  test("case ${b + 1}: route mock, fill, click, and ARIA output", async ({ page }) => {
    await page.route("**/api/stats?case=${b + 1}", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ total: ${(b + 1) * 10} }) }),
    );
    await page.goto("/bench?id=${b + 1}");
    await expect(page.getByRole("heading", { name: "Bench ${b + 1}" })).toBeVisible();
    const input = page.getByLabel("Filter");
    await input.fill("query-${b + 1}");
    await expect(input).toHaveValue("query-${b + 1}");
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(page.getByTestId("metric-val")).toHaveText("${(b + 1) * 10}");
  });

  test("case ${b + 2}: checkbox, selectOption, and ordered collection assertions", async ({ page }) => {
    await page.goto("/bench?id=${b + 2}");
    const cb = page.getByRole("checkbox", { name: "Realtime" });
    await cb.check();
    await expect(cb).toBeChecked();
    await page.locator("#tier").selectOption("pro");
    await expect(page.locator("#tier")).toHaveValue("pro");
    await expect(page.locator("li.step")).toHaveCount(3);
    await expect(page.locator("li.step")).toContainText(["Alpha", "Gamma"]);
  });

  test("case ${b + 3}: keyboard Enter, attribute, class, and waitForResponse", async ({ page }) => {
    await page.goto("/bench?id=${b + 3}");
    const flt = page.getByLabel("Filter");
    await flt.fill("enter-${b + 3}");
    const respPromise = page.waitForResponse("**/api/stats?case=${b + 3}");
    await flt.press("Enter");
    await expect(page.locator("#enter-state")).toHaveAttribute("data-submitted", "enter-${b + 3}");
    await expect(page.locator("#panel")).toContainClass("card active");
    const resp = await respPromise;
    expect(resp.ok()).toBe(true);
  });

  test("case ${b + 4}: SPA pushState navigation, ARIA snapshot, regex URL, goBack, and title", async ({ page }) => {
    await page.goto("/bench?id=${b + 4}");
    await expect(page).toHaveTitle("Bench ${b + 4}");
    await expect(page.locator("main")).toMatchAriaSnapshot("- heading \\"Bench ${b + 4}\\" [level=1]");
    await page.getByRole("button", { name: "Details" }).press("Enter");
    await expect(page).toHaveURL(/\\/bench\\/details\\?id=${b + 4}$/);
    await page.goBack();
    await expect(page).toHaveURL(/\\/bench\\?id=${b + 4}$/);
  });

  test("case ${b + 5}: isolated BrowserContext storage, cookies, and APIRequestContext", async ({ page, context }) => {
    await page.goto("/bench?id=${b + 5}");
    const priorStorage = await page.evaluate(() => localStorage.getItem("leak_probe"));
    expect(priorStorage).toBeNull();
    const priorCookies = await context.cookies();
    expect(priorCookies).toHaveLength(0);
    await page.evaluate((v) => localStorage.setItem("leak_probe", v), "owned-${b + 5}");
    await context.addCookies([{ name: "bench_session", value: "tok-${b + 5}", url: ${JSON.stringify(baseUrl)} }]);
    expect(await page.evaluate(() => localStorage.getItem("leak_probe"))).toBe("owned-${b + 5}");
    expect((await context.cookies()).length).toBe(1);
    const apiResp = await page.request.get("/api/stats?case=${b + 5}");
    await expect(apiResp).toBeOK();
  });
});
`,
    );
  }
}

async function runSampledCommand(
  cmd: string[],
  cwd: string,
  extraEnv: Record<string, string> = {},
): Promise<{
  code: number;
  wallMs: number;
  peakRssMb: number;
  sampleCount: number;
  out: string;
  err: string;
}> {
  const t0 = performance.now();
  const child = Bun.spawn(cmd, {
    cwd,
    env: { ...process.env, ...extraEnv },
    stdout: "pipe",
    stderr: "pipe",
  });

  let peakRssMb = 0;
  let sampleCount = 0;
  let running = true;
  let nextDeadline = performance.now();

  // Fixed 20ms (50Hz) deadline sampler (`docs/01` §3.1-3.2 & `P2-07`/`P2-09`):
  // includes `playweftd` + warm Chromium process tree ONLY for daemon-mode candidate runs!
  const daemonDirForSample =
    extraEnv.PLAYWEFT_NO_DAEMON === "1" ? null : (extraEnv.PLAYWEFT_DAEMON_DIR ?? null);
  const sampler = (async () => {
    while (running) {
      const roots = [child.pid];
      if (daemonDirForSample) {
        const meta = readRunningDaemonMeta(daemonDirForSample);
        if (meta && meta.pid > 0) {
          roots.push(meta.pid);
        }
      }
      const rss = await sampleSubtreeRssMb(roots);
      if (rss > 0) {
        sampleCount += 1;
        if (rss > peakRssMb) peakRssMb = rss;
      }
      nextDeadline += 20;
      const waitMs = nextDeadline - performance.now();
      if (waitMs > 0 && running) {
        await Bun.sleep(waitMs);
      }
    }
  })();

  const code = await child.exited;
  // Stop wall-clock timer IMMEDIATELY upon child process exit, BEFORE joining sampler (`P2-09`)!
  const wallMs = performance.now() - t0;
  running = false;
  await sampler;

  const out = await new Response(child.stdout).text();
  const err = await new Response(child.stderr).text();
  return { code, wallMs, peakRssMb, sampleCount, out, err };
}

async function runTrack(
  track: TrackDef,
  rounds: number,
  workersOverride: number | null,
  baseUrl: string,
  pairedPwDir: string | null,
): Promise<boolean> {
  const workers = workersOverride ?? track.defaultWorkers;
  const playweftEntry = resolve(import.meta.dir, "../packages/playweft/src/index.ts");
  const cliEntry = resolve(import.meta.dir, "../packages/playweft/cli.js");

  let limitTimeMs = track.limitTimeMs;
  let limitRssMb = track.limitRssMb;
  let refPwTimeMs = track.pwTimeMs;
  let refPwRssMb = track.pwRssMb;
  const gateModeLabel = pairedPwDir
    ? "Relative Paired Hardware Gate (non-reference CI host)"
    : "Authoritative Fixed M0 Reference Gate (docs/01 §3.3 & docs/07 §2.1)";

  if (pairedPwDir) {
    createBenchmarkSuite(pairedPwDir, "@playwright/test", baseUrl, workers);
    const pwEnv = { PLAYWEFT_NO_DAEMON: "1" };
    const pwWarm = await runSampledCommand(["bunx", "playwright", "test"], pairedPwDir, pwEnv);
    if (pwWarm.code !== 0) {
      throw new Error(`Paired Playwright warmup failed:\n${pwWarm.out}\n${pwWarm.err}`);
    }
    const pwTimes: number[] = [];
    const pwRsses: number[] = [];
    const pwRounds = Math.min(rounds, 5);
    for (let i = 1; i <= pwRounds; i++) {
      const s = await runSampledCommand(["bunx", "playwright", "test"], pairedPwDir, pwEnv);
      if (s.code !== 0 || s.sampleCount === 0) {
        throw new Error(`Paired Playwright baseline round ${i} failed:\n${s.out}\n${s.err}`);
      }
      pwTimes.push(s.wallMs);
      pwRsses.push(s.peakRssMb);
    }
    refPwTimeMs = median(pwTimes);
    refPwRssMb = median(pwRsses);
    limitTimeMs = refPwTimeMs * track.pairedTimeRatio;
    limitRssMb = refPwRssMb * track.pairedRssRatio;
  }

  const benchDir = mkdtempSync(join(tmpdir(), `playweft-${track.id}-`));
  const gateDaemonDir = mkdtempSync("/tmp/pw-gate-");
  const candidateEnv: Record<string, string> = {
    ...track.candidateEnv,
    PLAYWEFT_DAEMON_DIR: gateDaemonDir,
  };
  const expectDaemon = candidateEnv.PLAYWEFT_NO_DAEMON !== "1";
  const summaryJsonPath = join(benchDir, ".playweft", "last-run.json");
  const requiredPeakLeases = Math.min(workers, track.minPeakLeases);
  let expectedWarmDaemonPid: number | null = null;
  try {
    createBenchmarkSuite(benchDir, playweftEntry, baseUrl, workers);
    const warm = await runSampledCommand(
      ["bun", "--smol", cliEntry, "test"],
      benchDir,
      candidateEnv,
    );
    if (warm.code !== 0) {
      throw new Error(`Playweft warmup failed:\n${warm.out}\n${warm.err}`);
    }
    if (expectDaemon && existsSync(summaryJsonPath)) {
      const warmSummary = JSON.parse(readFileSync(summaryJsonPath, "utf8")) as {
        actualTransport?: string;
        daemonPid?: number | null;
        daemonFallbackReason?: string | null;
      };
      if (warmSummary.actualTransport !== "daemon" || !warmSummary.daemonPid) {
        throw new Error(
          `${track.label} warmup fell back from daemon transport (${warmSummary.daemonFallbackReason ?? "unknown"})`,
        );
      }
      expectedWarmDaemonPid = warmSummary.daemonPid;
    }

    const samples: RoundSample[] = [];
    for (let r = 1; r <= rounds; r++) {
      rmSync(summaryJsonPath, { force: true });
      const res = await runSampledCommand(
        ["bun", "--smol", cliEntry, "test"],
        benchDir,
        candidateEnv,
      );
      if (res.code !== 0 || !res.out.includes("45 passed")) {
        throw new Error(
          `${track.label} round ${r} failed verification (exit=${res.code}):\nSTDOUT:\n${res.out}\nSTDERR:\n${res.err}`,
        );
      }
      if (res.sampleCount === 0 || res.peakRssMb <= 0) {
        throw new Error(`${track.label} round ${r} captured zero non-empty RSS samples`);
      }
      if (!existsSync(summaryJsonPath)) {
        throw new Error(`${track.label} round ${r} did not emit .playweft/last-run.json`);
      }
      const runSummary = JSON.parse(readFileSync(summaryJsonPath, "utf8")) as {
        peakActiveLeases?: number;
        actualTransport?: string;
        daemonPid?: number | null;
        daemonFallbackReason?: string | null;
      };
      if (expectDaemon) {
        if (runSummary.actualTransport !== "daemon" || !runSummary.daemonPid) {
          throw new Error(
            `${track.label} round ${r} did not execute on daemon (${runSummary.daemonFallbackReason ?? "unknown"})`,
          );
        }
        if (expectedWarmDaemonPid !== null && runSummary.daemonPid !== expectedWarmDaemonPid) {
          throw new Error(
            `${track.label} round ${r} changed daemonPid from ${expectedWarmDaemonPid} to ${runSummary.daemonPid}`,
          );
        }
      } else if (runSummary.actualTransport !== "ffi") {
        throw new Error(
          `${track.label} round ${r} expected FFI transport, got '${runSummary.actualTransport ?? "unknown"}'`,
        );
      }
      const peakActiveLeases = runSummary.peakActiveLeases ?? 0;
      if (peakActiveLeases < requiredPeakLeases) {
        throw new Error(
          `${track.label} round ${r} observed peakActiveLeases=${peakActiveLeases}, expected >= ${requiredPeakLeases} simultaneous BrowserContext leases`,
        );
      }

      const jointScore = Math.max(res.wallMs / limitTimeMs, res.peakRssMb / limitRssMb);
      samples.push({
        round: r,
        wallMs: res.wallMs,
        peakRssMb: res.peakRssMb,
        sampleCount: res.sampleCount,
        peakActiveLeases,
        jointScore,
      });
      console.log(
        `[${track.id.toUpperCase()} ${r}/${rounds}] wall=${res.wallMs.toFixed(1)}ms (${(refPwTimeMs / res.wallMs).toFixed(2)}x vs PW) | ` +
          `peakRSS=${res.peakRssMb.toFixed(1)}MB (${((res.peakRssMb / refPwRssMb) * 100).toFixed(1)}% of PW, ${res.sampleCount} ticks) | ` +
          `peakLeases=${peakActiveLeases} | s_${r}=${jointScore.toFixed(3)}`,
      );
    }

    const medWall = median(samples.map((s) => s.wallMs));
    const medRss = median(samples.map((s) => s.peakRssMb));
    const medScore = median(samples.map((s) => s.jointScore));
    const minObservedLeases = Math.min(...samples.map((s) => s.peakActiveLeases));
    const maxObservedLeases = Math.max(...samples.map((s) => s.peakActiveLeases));
    const passRate = samples.filter((s) => s.jointScore <= 1.0).length / samples.length;

    console.log(
      `\n${track.label} Summary [${gateModeLabel}] (45 isolated browser E2E cases, N=${rounds}, workers=${workers}):\n` +
        `  Peak Leases      : min=${minObservedLeases}, max=${maxObservedLeases} (required >= ${requiredPeakLeases})\n` +
        `  Median Wall Time : ${medWall.toFixed(1)} ms (limit <= ${limitTimeMs.toFixed(1)} ms, speedup ${(refPwTimeMs / medWall).toFixed(2)}x vs PW ${refPwTimeMs.toFixed(1)} ms)\n` +
        `  Median Peak RSS  : ${medRss.toFixed(1)} MB (limit <= ${limitRssMb.toFixed(1)} MB, ${((medRss / refPwRssMb) * 100).toFixed(1)}% of PW ${refPwRssMb.toFixed(1)} MB)\n` +
        `  Median Score s_i : ${medScore.toFixed(3)} (limit <= 1.000, pass rate ${(passRate * 100).toFixed(0)}%)`,
    );

    return medScore <= 1.0 && passRate >= 0.8 && minObservedLeases >= requiredPeakLeases;
  } finally {
    const stopChild = Bun.spawn(["bun", cliEntry, "daemon", "stop"], {
      cwd: benchDir,
      env: { ...process.env, PLAYWEFT_DAEMON_DIR: gateDaemonDir },
      stdout: "ignore",
      stderr: "ignore",
    });
    await stopChild.exited.catch(() => {});
    rmSync(gateDaemonDir, { recursive: true, force: true });
    rmSync(benchDir, { recursive: true, force: true });
  }
}

async function main() {
  const trackArg = process.argv.find((a) => a.startsWith("--track="))?.split("=")[1] ?? "all";
  const roundsArg = process.argv.find((a) => a.startsWith("--rounds="));
  // Default N=20 per `docs/07` §2.1 (`P2-09`)!
  const rounds = roundsArg ? Math.max(1, Number.parseInt(roundsArg.split("=")[1] ?? "20", 10)) : 20;
  const workersArg = process.argv.find((a) => a.startsWith("--workers="));
  const workersOverride = workersArg
    ? Math.max(1, Number.parseInt(workersArg.split("=")[1] ?? "2", 10))
    : null;
  const pairedPwDir =
    process.argv
      .find((a) => a.startsWith("--relative-paired-pw-dir=") || a.startsWith("--paired-pw-dir="))
      ?.split("=")[1] ?? null;

  const selectedTracks: TrackDef[] =
    trackArg === "b1"
      ? [TRACKS.b1]
      : trackArg === "b2"
        ? [TRACKS.b2]
        : trackArg === "ci"
          ? [TRACKS.ci]
          : [TRACKS.b1, TRACKS.b2];

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/bench" || u.pathname === "/bench/details") {
        const id = u.searchParams.get("id") ?? "1";
        return new Response(
          `<!doctype html><html><head><title>Bench ${id}</title></head><body>
            <main id="panel" class="card">
              <h1>Bench ${id}</h1>
              <label for="flt">Filter</label>
              <input id="flt" value="" onkeydown="if(event.key==='Enter'){document.getElementById('enter-state').setAttribute('data-submitted', this.value);document.getElementById('panel').classList.add('active');fetch('/api/stats?case=${id}');}" />
              <div id="enter-state" data-submitted=""></div>
              <label><input type="checkbox" id="rt" /> Realtime</label>
              <select id="tier">
                <option value="free">Free</option>
                <option value="pro">Pro</option>
              </select>
              <ul>
                <li class="step">Alpha</li>
                <li class="step">Beta</li>
                <li class="step">Gamma</li>
              </ul>
              <button type="button" onmouseenter="document.getElementById('panel').classList.add('active')" onclick="fetch('/api/stats?case=${id}').then(r=>r.json()).then(d=>{document.getElementById('mv').textContent=String(d.total);})">Refresh</button>
              <button type="button" onclick="history.pushState({}, '', '/bench/details?id=${id}')">Details</button>
              <output id="mv" data-testid="metric-val">0</output>
            </main>
          </body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      const c = Number.parseInt(u.searchParams.get("case") ?? "0", 10) || 0;
      // Intentionally distinct from route mock (`(b + 1) * 10`) so `case b+1` fails if interception is bypassed (`R2-P1-05`)!
      return Response.json({ total: c * 1000 + 7, source: "origin" });
    },
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  try {
    let allOk = true;
    for (const tr of selectedTracks) {
      const ok = await runTrack(tr, rounds, workersOverride, baseUrl, pairedPwDir);
      if (!ok) allOk = false;
    }
    if (!allOk) {
      process.exit(1);
    }
  } finally {
    await stopRunningDaemon().catch(() => {});
    server.stop(true);
  }
}

await main();
