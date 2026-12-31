import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const TRACKS = {
  b1: {
    label: "Track B1 (w=2)",
    defaultWorkers: 2,
    pwTimeMs: 3359.0,
    pwRssMb: 1140.5,
    limitTimeMs: 839.0,
    limitRssMb: 285.0,
  },
  b2: {
    label: "Track B2 (w=6)",
    defaultWorkers: 6,
    pwTimeMs: 1861.0,
    pwRssMb: 2753.5,
    limitTimeMs: 740.0,
    limitRssMb: 688.0,
  },
} as const;

interface RoundSample {
  round: number;
  wallMs: number;
  peakRssMb: number;
  jointScore: number;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
    : (sorted[mid] ?? 0);
}

async function sampleSubtreeRssMb(rootPid: number): Promise<number> {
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
  const stack = [rootPid];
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

  // 9 spec files x 5 cases = 45 full browser E2E cases covering DOM, ARIA, inputs, route mocking, and SPA history
  for (let f = 1; f <= 9; f++) {
    const cases: string[] = [];
    for (let c = 1; c <= 5; c++) {
      const idx = (f - 1) * 5 + c;
      cases.push(`
  test("case ${idx}: interactive dashboard flow", async ({ page }) => {
    await page.route("**/api/stats?case=${idx}", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ total: ${idx * 10} }) }),
    );
    await page.goto("/bench?id=${idx}");
    await expect(page.getByRole("heading", { name: "Bench ${idx}" })).toBeVisible();
    const input = page.getByLabel("Filter");
    await input.fill("query-${idx}");
    await expect(input).toHaveValue("query-${idx}");
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(page.getByTestId("metric-val")).toHaveText("${idx * 10}");
  });`);
    }
    writeFileSync(
      join(dir, `suite-${f}.spec.ts`),
      `import { test, expect } from ${JSON.stringify(pkgImport)};\n\ntest.describe("Suite ${f}", () => {\n${cases.join("\n")}\n});\n`,
    );
  }
}

async function main() {
  const trackArg = process.argv.find((a) => a.startsWith("--track="))?.split("=")[1] ?? "b1";
  const track = trackArg === "b2" ? TRACKS.b2 : TRACKS.b1;
  const roundsArg = process.argv.find((a) => a.startsWith("--rounds="));
  const rounds = roundsArg ? Math.max(1, Number.parseInt(roundsArg.split("=")[1] ?? "5", 10)) : 5;
  const workersArg = process.argv.find((a) => a.startsWith("--workers="));
  const workers = workersArg
    ? Math.max(1, Number.parseInt(workersArg.split("=")[1] ?? String(track.defaultWorkers), 10))
    : track.defaultWorkers;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/bench") {
        const id = u.searchParams.get("id") ?? "1";
        return new Response(
          `<!doctype html><html><head><title>Bench ${id}</title></head><body>
            <main>
              <h1>Bench ${id}</h1>
              <label for="flt">Filter</label>
              <input id="flt" value="" />
              <button type="button" onclick="fetch('/api/stats?case=${id}').then(r=>r.json()).then(d=>{document.getElementById('mv').textContent=String(d.total);})">Refresh</button>
              <output id="mv" data-testid="metric-val">0</output>
            </main>
          </body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      return Response.json({ total: 0 });
    },
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  const benchDir = mkdtempSync(join(tmpdir(), "playweft-b1-"));
  const playweftEntry = resolve(import.meta.dir, "../packages/playweft/src/index.ts");
  const cliEntry = resolve(import.meta.dir, "../packages/playweft/cli.js");

  try {
    createBenchmarkSuite(benchDir, playweftEntry, baseUrl, workers);
    // Warm Mach-O dyld / filesystem cache once before N timed 50Hz rounds
    const warm = Bun.spawn(["bun", cliEntry, "test"], {
      cwd: benchDir,
      stdout: "ignore",
      stderr: "ignore",
    });
    await warm.exited;
    const samples: RoundSample[] = [];

    for (let r = 1; r <= rounds; r++) {
      const t0 = performance.now();
      const child = Bun.spawn(["bun", cliEntry, "test"], {
        cwd: benchDir,
        stdout: "pipe",
        stderr: "pipe",
      });

      let peakRssMb = 0;
      let running = true;
      const sampler = (async () => {
        while (running) {
          const rss = await sampleSubtreeRssMb(child.pid);
          if (rss > peakRssMb) peakRssMb = rss;
          await Bun.sleep(20); // 50Hz simultaneous process-tree sampling
        }
      })();

      const code = await child.exited;
      running = false;
      await sampler;
      const wallMs = performance.now() - t0;

      const out = await new Response(child.stdout).text();
      const err = await new Response(child.stderr).text();
      if (code !== 0 || !out.includes("45 passed")) {
        throw new Error(
          `Benchmark round ${r} failed verification (exit=${code}):\nSTDOUT:\n${out}\nSTDERR:\n${err}`,
        );
      }

      const jointScore = Math.max(wallMs / track.limitTimeMs, peakRssMb / track.limitRssMb);
      samples.push({ round: r, wallMs, peakRssMb, jointScore });
      console.log(
        `[Round ${r}/${rounds}] wall=${wallMs.toFixed(1)}ms (${(track.pwTimeMs / wallMs).toFixed(2)}x vs PW) | ` +
          `peakRSS=${peakRssMb.toFixed(1)}MB (${((peakRssMb / track.pwRssMb) * 100).toFixed(1)}% of PW) | ` +
          `s_${r}=${jointScore.toFixed(3)}`,
      );
    }

    const medWall = median(samples.map((s) => s.wallMs));
    const medRss = median(samples.map((s) => s.peakRssMb));
    const medScore = median(samples.map((s) => s.jointScore));
    const passRate = samples.filter((s) => s.jointScore <= 1.0).length / samples.length;

    console.log(
      `\n${track.label} Summary (45 browser E2E cases, N=${rounds}, workers=${workers}):\n` +
        `  Median Wall Time : ${medWall.toFixed(1)} ms (limit <= ${track.limitTimeMs} ms, speedup ${(track.pwTimeMs / medWall).toFixed(2)}x vs PW ${track.pwTimeMs} ms)\n` +
        `  Median Peak RSS  : ${medRss.toFixed(1)} MB (limit <= ${track.limitRssMb} MB, ${((medRss / track.pwRssMb) * 100).toFixed(1)}% of PW ${track.pwRssMb} MB)\n` +
        `  Median Score s_i : ${medScore.toFixed(3)} (limit <= 1.000, pass rate ${(passRate * 100).toFixed(0)}%)`,
    );

    if (medScore > 1.0 || passRate < 0.8) {
      process.exit(1);
    }
  } finally {
    server.stop(true);
    rmSync(benchDir, { recursive: true, force: true });
  }
}

await main();
