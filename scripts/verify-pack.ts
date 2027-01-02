import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const PLATFORM_TARGETS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"] as const;

async function packPackage(pkgDir: string, destination: string): Promise<string> {
  const before = new Set(readdirSync(destination));
  const packProc = Bun.spawn(["bun", "pm", "pack", "--destination", destination], {
    cwd: pkgDir,
    stdout: "pipe",
    stderr: "pipe",
  });
  const packCode = await packProc.exited;
  const packOut = await new Response(packProc.stdout).text();
  const packErr = await new Response(packProc.stderr).text();
  if (packCode !== 0) {
    throw new Error(`bun pm pack failed for ${pkgDir} (exit=${packCode}):\n${packOut}\n${packErr}`);
  }
  const created = readdirSync(destination).find((f) => f.endsWith(".tgz") && !before.has(f));
  if (!created) {
    throw new Error(`No .tgz artifact produced for ${pkgDir} in ${destination}`);
  }
  return join(destination, created);
}

/**
 * Packs `@nocoo/playweft` (pure JS/TS main package) and its cross-platform `optionalDependencies`
 * native binary packages into real `.tgz` release tarballs, installs them with `--ignore-scripts`
 * into an isolated consumer outside the monorepo, and verifies zero-postinstall native resolution
 * in both `daemon` and `ffi` modes (`P1`).
 */
async function main() {
  const repoRoot = resolve(import.meta.dir, "..");
  const pkgDir = resolve(repoRoot, "packages/playweft");
  const hostTarget = `${process.platform}-${process.arch}`;
  const hostPkgDir = resolve(repoRoot, `packages/playweft-${hostTarget}`);
  const nativeDir = resolve(hostPkgDir, "native");
  const dylibOk =
    existsSync(join(nativeDir, "libplayweft.dylib")) ||
    existsSync(join(nativeDir, "libplayweft.so"));
  const watchdogOk = existsSync(join(nativeDir, "playweft-watchdog"));
  const daemonOk = existsSync(join(nativeDir, "playweftd"));
  if (!dylibOk || !watchdogOk || !daemonOk) {
    throw new Error(
      `packages/playweft-${hostTarget}/native is missing built binaries (dylib=${dylibOk}, watchdog=${watchdogOk}, playweftd=${daemonOk}). Run 'bun run build:rust' first.`,
    );
  }

  const consumerDir = mkdtempSync(join(tmpdir(), "playweft-consumer-verify-"));
  const daemonDir = mkdtempSync("/tmp/pw-pack-");
  const packOutDir = join(consumerDir, "packed");
  mkdirSync(packOutDir, { recursive: true });
  const consumerEnv: Record<string, string | undefined> = {
    ...process.env,
    PLAYWEFT_DAEMON_DIR: daemonDir,
  };

  try {
    const mainTgz = await packPackage(pkgDir, packOutDir);
    const overrides: Record<string, string> = {};
    for (const target of PLATFORM_TARGETS) {
      const targetPkgDir = resolve(repoRoot, `packages/playweft-${target}`);
      const tgz = await packPackage(targetPkgDir, packOutDir);
      overrides[`@nocoo/playweft-${target}`] = `file:${tgz}`;
    }

    writeFileSync(
      join(consumerDir, "package.json"),
      JSON.stringify(
        {
          name: "playweft-clean-consumer",
          private: true,
          type: "module",
          devDependencies: {
            "@playwright/test": `file:${mainTgz}`,
          },
          overrides,
        },
        null,
        2,
      ),
    );

    const installProc = Bun.spawn(["bun", "install", "--ignore-scripts"], {
      cwd: consumerDir,
      stdout: "pipe",
      stderr: "pipe",
    });
    const installCode = await installProc.exited;
    if (installCode !== 0) {
      const errText = await new Response(installProc.stderr).text();
      throw new Error(`Clean consumer bun install failed (exit=${installCode}):\n${errText}`);
    }

    if (existsSync(join(consumerDir, "node_modules/@playwright/test/native"))) {
      throw new Error(
        "Main @nocoo/playweft tarball must NOT bundle single-platform native/ binaries directly",
      );
    }
    const hostNativeInstalled = join(
      consumerDir,
      `node_modules/@nocoo/playweft-${hostTarget}/native`,
    );
    if (!existsSync(hostNativeInstalled)) {
      throw new Error(
        `Expected optional platform binary package at ${hostNativeInstalled} after --ignore-scripts install`,
      );
    }

    writeFileSync(
      join(consumerDir, "playwright.config.ts"),
      `import { defineConfig } from "@playwright/test";
export default defineConfig({ testDir: "." });\n`,
    );
    writeFileSync(
      join(consumerDir, "smoke.spec.ts"),
      `import { test, expect } from "@playwright/test";
test("packed consumer browser smoke", async ({ page }) => {
  await page.setContent(
    "<main><h1>Packed Ready</h1><button type='button' onclick=\\"document.querySelector('output').textContent='Clicked'\\">Action</button><output>Idle</output></main>"
  );
  await expect(page.getByRole("heading", { name: "Packed Ready" })).toBeVisible();
  await page.getByRole("button", { name: "Action" }).click();
  await expect(page.locator("output")).toHaveText("Clicked");
});\n`,
    );

    const cliBin = join(consumerDir, "node_modules/.bin/playwright");
    const verProc = Bun.spawn([cliBin, "--version"], {
      cwd: consumerDir,
      env: consumerEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    const verOut = (await new Response(verProc.stdout).text()).trim();
    if ((await verProc.exited) !== 0 || !verOut.startsWith("Version ")) {
      throw new Error(`Consumer CLI --version failed: '${verOut}'`);
    }

    const runProc = Bun.spawn([cliBin, "test"], {
      cwd: consumerDir,
      env: consumerEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    const runCode = await runProc.exited;
    const runOut = await new Response(runProc.stdout).text();
    const runErr = await new Response(runProc.stderr).text();
    if (runCode !== 0 || !runOut.includes("1 passed")) {
      throw new Error(
        `Packed consumer daemon test execution failed (exit=${runCode}):\nSTDOUT:\n${runOut}\nSTDERR:\n${runErr}`,
      );
    }
    const summaryPath = join(consumerDir, ".playweft", "last-run.json");
    if (process.platform !== "win32" && consumerEnv.PLAYWEFT_NO_DAEMON !== "1") {
      const daemonSummary = JSON.parse(await Bun.file(summaryPath).text()) as {
        actualTransport?: string;
        daemonPid?: number | null;
        daemonFallbackReason?: string;
      };
      if (daemonSummary.actualTransport !== "daemon" || !daemonSummary.daemonPid) {
        throw new Error(
          `Packed consumer expected daemon transport, got ${JSON.stringify(daemonSummary)}`,
        );
      }
    }

    const ffiProc = Bun.spawn([cliBin, "test", "--no-daemon"], {
      cwd: consumerDir,
      env: consumerEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    const ffiCode = await ffiProc.exited;
    const ffiOut = await new Response(ffiProc.stdout).text();
    const ffiErr = await new Response(ffiProc.stderr).text();
    if (ffiCode !== 0 || !ffiOut.includes("1 passed")) {
      throw new Error(
        `Packed consumer --no-daemon test execution failed (exit=${ffiCode}):\nSTDOUT:\n${ffiOut}\nSTDERR:\n${ffiErr}`,
      );
    }
    const ffiSummary = JSON.parse(await Bun.file(summaryPath).text()) as {
      actualTransport?: string;
      daemonPid?: number | null;
    };
    if (ffiSummary.actualTransport !== "ffi" || ffiSummary.daemonPid !== null) {
      throw new Error(
        `Packed consumer --no-daemon expected ffi transport, got ${JSON.stringify(ffiSummary)}`,
      );
    }

    console.log(
      `✅ Verified packed tarball + optional platform package @nocoo/playweft-${hostTarget} in isolated consumer (${verOut}, --ignore-scripts, daemon + ffi)`,
    );
  } finally {
    const cliBin = join(consumerDir, "node_modules/.bin/playwright");
    if (existsSync(cliBin)) {
      const stopProc = Bun.spawn([cliBin, "daemon", "stop"], {
        cwd: consumerDir,
        env: consumerEnv,
        stdout: "pipe",
        stderr: "pipe",
      });
      await stopProc.exited;
    }
    rmSync(daemonDir, { recursive: true, force: true });
    rmSync(consumerDir, { recursive: true, force: true });
  }
}

await main();
