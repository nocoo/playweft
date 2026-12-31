import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Packs `@nocoo/playweft` into an actual `.tgz` release tarball, installs it into an isolated
 * clean consumer directory outside the monorepo, and verifies both `exports` imports and the
 * `playwright` CLI binary (`P2-09`).
 */
async function main() {
  const repoRoot = resolve(import.meta.dir, "..");
  const pkgDir = resolve(repoRoot, "packages/playweft");
  const nativeDir = resolve(pkgDir, "native");
  const dylibOk =
    existsSync(join(nativeDir, "libplayweft.dylib")) ||
    existsSync(join(nativeDir, "libplayweft.so"));
  const watchdogOk = existsSync(join(nativeDir, "playweft-watchdog"));
  if (!dylibOk || !watchdogOk) {
    throw new Error(
      `packages/playweft/native is missing built binaries (dylib=${dylibOk}, watchdog=${watchdogOk}). Run 'bun run build:rust' first.`,
    );
  }

  const consumerDir = mkdtempSync(join(tmpdir(), "playweft-consumer-verify-"));
  const packOutDir = join(consumerDir, "packed");
  mkdirSync(packOutDir, { recursive: true });

  try {
    const packProc = Bun.spawn(["bun", "pm", "pack", "--destination", packOutDir], {
      cwd: pkgDir,
      stdout: "pipe",
      stderr: "pipe",
    });
    const packCode = await packProc.exited;
    const packOut = await new Response(packProc.stdout).text();
    const packErr = await new Response(packProc.stderr).text();
    if (packCode !== 0) {
      throw new Error(`bun pm pack failed (exit=${packCode}):\n${packOut}\n${packErr}`);
    }

    const tgzName = readdirSync(packOutDir).find((f) => f.endsWith(".tgz"));
    if (!tgzName) {
      throw new Error(`No .tgz artifact found in ${packOutDir}`);
    }
    const tgzPath = join(packOutDir, tgzName);

    writeFileSync(
      join(consumerDir, "package.json"),
      JSON.stringify(
        {
          name: "playweft-clean-consumer",
          private: true,
          type: "module",
          devDependencies: {
            "@playwright/test": `file:${tgzPath}`,
          },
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

    const verProc = Bun.spawn([join(consumerDir, "node_modules/.bin/playwright"), "--version"], {
      cwd: consumerDir,
      stdout: "pipe",
      stderr: "pipe",
    });
    const verOut = (await new Response(verProc.stdout).text()).trim();
    if ((await verProc.exited) !== 0 || !verOut.startsWith("Version ")) {
      throw new Error(`Consumer CLI --version failed: '${verOut}'`);
    }

    const runProc = Bun.spawn([join(consumerDir, "node_modules/.bin/playwright"), "test"], {
      cwd: consumerDir,
      stdout: "pipe",
      stderr: "pipe",
    });
    const runCode = await runProc.exited;
    const runOut = await new Response(runProc.stdout).text();
    const runErr = await new Response(runProc.stderr).text();
    if (runCode !== 0 || !runOut.includes("1 passed")) {
      throw new Error(
        `Packed consumer test execution failed (exit=${runCode}):\nSTDOUT:\n${runOut}\nSTDERR:\n${runErr}`,
      );
    }

    console.log(`✅ Verified packed tarball ${tgzName} in isolated consumer (${verOut})`);
  } finally {
    rmSync(consumerDir, { recursive: true, force: true });
  }
}

await main();
