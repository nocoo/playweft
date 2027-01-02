import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const PLAYWRIGHT_BROWSER_VERSION = "1.66.1";

const HEADLESS_SHELL_CANDIDATES = [
  "chrome-headless-shell-mac-arm64/chrome-headless-shell",
  "chrome-headless-shell-mac-x64/chrome-headless-shell",
  "chrome-headless-shell-linux64/chrome-headless-shell",
  "chrome-headless-shell-linux-arm64/chrome-headless-shell",
  "chrome-linux/headless_shell",
  "chrome-mac/headless_shell",
] as const;

const CHROMIUM_TARGET_ALIASES = new Set([
  "chromium",
  "chromium-headless-shell",
  "chrome",
  "chrome-headless-shell",
]);

export interface CachedBrowserInfo {
  revision: number;
  executablePath: string;
}

export interface BrowserInstallOptions {
  mode: "install" | "install-deps";
  browsers?: string[];
  withDeps?: boolean;
  force?: boolean;
  dryRun?: boolean;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  homeDir?: string;
}

export interface BrowserInstallPlan {
  action: "cached" | "install" | "install-deps" | "noop";
  cacheDir: string;
  playwrightVersion: string;
  cached: CachedBrowserInfo | null;
  skippedNonChromium: string[];
  command: string[] | null;
  env: Record<string, string>;
}

export interface BrowserInstallResult extends BrowserInstallPlan {
  exitCode: number;
  executablePath: string | null;
}

export function resolvePlaywrightBrowserVersion(
  env: Record<string, string | undefined> = process.env,
): string {
  const override = env.PLAYWEFT_PLAYWRIGHT_VERSION?.trim();
  return override && override.length > 0 ? override : PLAYWRIGHT_BROWSER_VERSION;
}

export function resolveBrowsersCacheDir(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = homedir(),
): string {
  const custom = env.PLAYWRIGHT_BROWSERS_PATH?.trim();
  if (custom && custom !== "0") {
    return custom;
  }
  return platform === "darwin"
    ? join(homeDir, "Library/Caches/ms-playwright")
    : join(homeDir, ".cache/ms-playwright");
}

export function findCachedHeadlessShell(cacheDir: string): CachedBrowserInfo | null {
  if (!existsSync(cacheDir)) {
    return null;
  }
  let entries: string[];
  try {
    entries = readdirSync(cacheDir);
  } catch {
    return null;
  }
  const revs: Array<{ rev: number; dir: string }> = [];
  for (const name of entries) {
    if (!name.startsWith("chromium_headless_shell-")) continue;
    const revStr = name.slice("chromium_headless_shell-".length);
    if (!/^\d+$/.test(revStr)) continue;
    revs.push({ rev: Number.parseInt(revStr, 10), dir: join(cacheDir, name) });
  }
  revs.sort((a, b) => b.rev - a.rev);

  for (const { rev, dir } of revs) {
    for (const rel of HEADLESS_SHELL_CANDIDATES) {
      const bin = join(dir, rel);
      try {
        if (existsSync(bin) && statSync(bin).isFile()) {
          return { revision: rev, executablePath: bin };
        }
      } catch {
        // ignore unreadable entries
      }
    }
  }
  return null;
}

export function normalizeInstallTargets(rawBrowsers: readonly string[] = []): {
  targets: string[];
  skippedNonChromium: string[];
} {
  const skippedNonChromium: string[] = [];
  const seenSkipped = new Set<string>();
  for (const raw of rawBrowsers) {
    const token = raw.trim().toLowerCase();
    if (!token || CHROMIUM_TARGET_ALIASES.has(token)) continue;
    if (!seenSkipped.has(token)) {
      seenSkipped.add(token);
      skippedNonChromium.push(token);
    }
  }
  return {
    targets: ["chromium-headless-shell"],
    skippedNonChromium,
  };
}

export function planBrowserInstall(opts: BrowserInstallOptions): BrowserInstallPlan {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const homeDir = opts.homeDir ?? homedir();
  const playwrightVersion = resolvePlaywrightBrowserVersion(env);
  const cacheDir = resolveBrowsersCacheDir(env, platform, homeDir);
  const explicitExe = env.PLAYWEFT_CHROMIUM_EXECUTABLE?.trim();
  const cached: CachedBrowserInfo | null =
    explicitExe && existsSync(explicitExe)
      ? { revision: 0, executablePath: explicitExe }
      : findCachedHeadlessShell(cacheDir);
  const { targets, skippedNonChromium } = normalizeInstallTargets(opts.browsers);
  const cmdEnv = { PLAYWRIGHT_BROWSERS_PATH: cacheDir };

  if (opts.mode === "install-deps") {
    if (platform !== "linux") {
      return {
        action: "noop",
        cacheDir,
        playwrightVersion,
        cached,
        skippedNonChromium,
        command: null,
        env: cmdEnv,
      };
    }
    return {
      action: "install-deps",
      cacheDir,
      playwrightVersion,
      cached,
      skippedNonChromium,
      command: ["bunx", `playwright@${playwrightVersion}`, "install-deps", ...targets],
      env: cmdEnv,
    };
  }

  if (!opts.force && cached) {
    if (opts.withDeps && platform === "linux") {
      return {
        action: "install-deps",
        cacheDir,
        playwrightVersion,
        cached,
        skippedNonChromium,
        command: ["bunx", `playwright@${playwrightVersion}`, "install-deps", ...targets],
        env: cmdEnv,
      };
    }
    return {
      action: "cached",
      cacheDir,
      playwrightVersion,
      cached,
      skippedNonChromium,
      command: null,
      env: cmdEnv,
    };
  }

  const args = ["bunx", `playwright@${playwrightVersion}`, "install"];
  if (opts.withDeps && platform === "linux") {
    args.push("--with-deps");
  }
  args.push(...targets);

  return {
    action: "install",
    cacheDir,
    playwrightVersion,
    cached,
    skippedNonChromium,
    command: args,
    env: cmdEnv,
  };
}

export function executeBrowserInstall(
  opts: BrowserInstallOptions,
  spawnRunner: (
    command: string[],
    env: Record<string, string | undefined>,
  ) => number = defaultSpawnRunner,
): BrowserInstallResult {
  const plan = planBrowserInstall(opts);
  if (opts.dryRun || !plan.command) {
    return {
      ...plan,
      exitCode: 0,
      executablePath: plan.cached?.executablePath ?? null,
    };
  }
  mkdirSync(plan.cacheDir, { recursive: true });
  const mergedEnv: Record<string, string | undefined> = {
    ...(opts.env ?? process.env),
    ...plan.env,
  };
  const exitCode = spawnRunner(plan.command, mergedEnv);
  const refreshed = exitCode === 0 ? findCachedHeadlessShell(plan.cacheDir) : plan.cached;
  return {
    ...plan,
    cached: refreshed,
    exitCode,
    executablePath: refreshed?.executablePath ?? null,
  };
}

function defaultSpawnRunner(command: string[], env: Record<string, string | undefined>): number {
  const res = Bun.spawnSync(command, {
    env: env as Record<string, string>,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  return res.exitCode ?? 1;
}
