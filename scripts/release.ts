#!/usr/bin/env bun
/**
 * Automated release script for the playweft monorepo (`system1-github-versioning`).
 *
 * Syncs the single X.Y.Z version across root/workspace package.json manifests,
 * Cargo.toml `[workspace.package]`, TypeScript runtime constants, `bun.lock`
 * (in-place workspace metadata sync + `--frozen-lockfile`), and `Cargo.lock`
 * (`cargo update --offline`), rebuilds native artifacts, generates CHANGELOG
 * entries from Conventional Commits, verifies no stale runtime version literals
 * remain, commits with normal hooks, pushes `main`, blocks on GitHub Actions
 * `Pipeline` CI for the exact commit SHA, tags `vX.Y.Z`, and publishes the
 * GitHub Release.
 *
 * Usage:
 *   bun run release              # patch bump (default)
 *   bun run release -- minor     # minor bump
 *   bun run release -- major     # major bump
 *   bun run release -- 0.2.0     # explicit version
 *   bun run release -- --dry-run # preview without side effects
 */

import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve as pathResolve } from "node:path";

const PROJECT_ROOT = pathResolve(import.meta.dir, "..");
const PACKAGE_JSON = pathResolve(PROJECT_ROOT, "package.json");
const BUN_LOCK = pathResolve(PROJECT_ROOT, "bun.lock");
const CHANGELOG_MD = pathResolve(PROJECT_ROOT, "CHANGELOG.md");

interface VersionTarget {
  path: string;
  pattern: "json-version" | "const-version" | "cargo-version";
}

const VERSION_TARGETS: VersionTarget[] = [
  { path: "package.json", pattern: "json-version" },
  { path: "packages/playweft/package.json", pattern: "json-version" },
  { path: "packages/playweft-darwin-arm64/package.json", pattern: "json-version" },
  { path: "packages/playweft-darwin-x64/package.json", pattern: "json-version" },
  { path: "packages/playweft-linux-arm64/package.json", pattern: "json-version" },
  { path: "packages/playweft-linux-x64/package.json", pattern: "json-version" },
  { path: "Cargo.toml", pattern: "cargo-version" },
  { path: "packages/playweft/src/index.ts", pattern: "const-version" },
  { path: "packages/playweft/src/cli-main.ts", pattern: "const-version" },
  { path: "packages/playweft/src/daemon-client.ts", pattern: "const-version" },
];

const RUST_WORKSPACE_PACKAGES = [
  "playweft-protocol",
  "playweft-scheduler",
  "playweft-recorder",
  "playweft-cdp",
  "playweft-ffi",
  "playweft-watchdog",
  "playweft-daemon",
] as const;

const BUMP_TYPES = ["patch", "minor", "major"] as const;
type BumpType = (typeof BUMP_TYPES)[number];

interface Commit {
  hash: string;
  subject: string;
}

export interface ChangelogSections {
  added: string[];
  changed: string[];
  fixed: string[];
  removed: string[];
}

const COMMIT_TYPE_MAP: Record<string, keyof ChangelogSections> = {
  feat: "added",
  fix: "fixed",
  refactor: "changed",
  chore: "changed",
  docs: "changed",
  test: "changed",
  perf: "changed",
  style: "changed",
  ci: "changed",
  build: "changed",
};

const REMOVED_KEYWORDS = /\b(remove|delete|drop)\b/i;
const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const CONVENTIONAL_RE = /^(\w+)(?:\(.+?\))?!?:\s*(.+)$/;
const RELEASE_COMMIT_RE = /^chore: release v\d/;

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

function run(
  cmd: string,
  args: string[],
  opts?: { cwd?: string; inherit?: boolean; timeoutMs?: number },
): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: opts?.cwd ?? PROJECT_ROOT,
      stdio: opts?.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
      timeout: opts?.timeoutMs,
    });

    let stdout = "";
    let stderr = "";

    if (!opts?.inherit) {
      child.stdout?.on("data", (d: Buffer) => {
        stdout += d.toString();
      });
      child.stderr?.on("data", (d: Buffer) => {
        stderr += d.toString();
      });
    }

    child.on("close", (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

async function runOrDie(cmd: string, args: string[], errorMsg: string): Promise<string> {
  const result = await run(cmd, args);
  if (result.code !== 0) {
    console.error(`ERROR: ${errorMsg}`);
    if (result.stderr.trim()) {
      console.error(result.stderr.trim());
    }
    process.exit(1);
  }
  return result.stdout.trim();
}

function parseSemver(version: string): [number, number, number] {
  if (!SEMVER_RE.test(version)) {
    console.error(`ERROR: Invalid semver "${version}"`);
    process.exit(1);
  }
  return version.split(".").map(Number) as [number, number, number];
}

function compareSemver(a: string, b: string): number {
  const [a0, a1, a2] = parseSemver(a);
  const [b0, b1, b2] = parseSemver(b);
  if (a0 !== b0) return a0 - b0;
  if (a1 !== b1) return a1 - b1;
  return a2 - b2;
}

function bumpVersion(current: string, bumpArg: string): string {
  if (SEMVER_RE.test(bumpArg)) {
    if (compareSemver(bumpArg, current) <= 0) {
      console.error(`ERROR: Explicit version ${bumpArg} must be greater than current ${current}`);
      process.exit(1);
    }
    return bumpArg;
  }

  if (!BUMP_TYPES.includes(bumpArg as BumpType)) {
    console.error(`ERROR: Invalid bump type "${bumpArg}". Use: patch | minor | major | x.y.z`);
    process.exit(1);
  }

  const [major, minor, patch] = parseSemver(current);
  switch (bumpArg as BumpType) {
    case "major":
      return `${major + 1}.0.0`;
    case "minor":
      return `${major}.${minor + 1}.0`;
    case "patch":
      return `${major}.${minor}.${patch + 1}`;
  }
}

function readCurrentVersion(): string {
  const raw = readFileSync(PACKAGE_JSON, "utf-8");
  const pkg = JSON.parse(raw) as { version: string };
  return pkg.version;
}

function updateVersionInFile(
  target: VersionTarget,
  oldVersion: string,
  newVersion: string,
): boolean {
  const abs = pathResolve(PROJECT_ROOT, target.path);
  const content = readFileSync(abs, "utf-8");
  let updated: string;

  if (target.pattern === "json-version") {
    const pattern = `"version": "${oldVersion}"`;
    const replacement = `"version": "${newVersion}"`;
    if (!content.includes(pattern)) {
      console.error(`  [fail] ${target.path} — pattern not found: ${pattern}`);
      return false;
    }
    const escaped = oldVersion.replace(/\./g, "\\.");
    const optDepRe = new RegExp(`("@nocoo/playweft-[^"]+":\\s*)"${escaped}"`, "g");
    updated = content.replace(pattern, replacement).replace(optDepRe, `$1"${newVersion}"`);
  } else if (target.pattern === "cargo-version") {
    const escaped = oldVersion.replace(/\./g, "\\.");
    const re = new RegExp(`^version\\s*=\\s*"${escaped}"`, "m");
    if (!re.test(content)) {
      console.error(`  [fail] ${target.path} — version "${oldVersion}" not found`);
      return false;
    }
    updated = content.replace(re, `version = "${newVersion}"`);
  } else {
    const escaped = oldVersion.replace(/\./g, "\\.");
    const re = new RegExp(`"${escaped}"`, "g");
    if (!re.test(content)) {
      console.error(`  [fail] ${target.path} — version "${oldVersion}" not found`);
      return false;
    }
    updated = content.replace(new RegExp(`"${escaped}"`, "g"), `"${newVersion}"`);
  }

  writeFileSync(abs, updated, "utf-8");
  return true;
}

const ROOT_WORKSPACE = "";
const VERSION_LINE_RE = /^(\s*)"version"\s*:\s*"([^"]*)"(,?)\s*$/;

export function versionedWorkspaceDirs(targets: VersionTarget[] = VERSION_TARGETS): string[] {
  const dirs: string[] = [];
  for (const target of targets) {
    if (target.pattern !== "json-version" || basename(target.path) !== "package.json") {
      continue;
    }
    const dir = dirname(target.path);
    dirs.push(dir === "." ? ROOT_WORKSPACE : dir);
  }
  return dirs;
}

function braceDepthDelta(line: string): number {
  const withoutStrings = line.replace(/"(?:[^"\\]|\\.)*"/g, '""');
  let delta = 0;
  for (const char of withoutStrings) {
    if (char === "{") delta++;
    else if (char === "}") delta--;
  }
  return delta;
}

function findWorkspaceBlocks(lines: string[]): Map<string, { start: number; end: number }> {
  const sectionStart = lines.findIndex((line) => /^\s*"workspaces"\s*:\s*\{\s*$/.test(line));
  if (sectionStart === -1) {
    throw new Error('missing "workspaces" section');
  }

  const blocks = new Map<string, { start: number; end: number }>();
  let depth = 0;
  let current: { dir: string; start: number } | undefined;

  for (let i = sectionStart; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (current === undefined && depth === 1) {
      const open = /^\s*"((?:[^"\\]|\\.)*)"\s*:\s*\{\s*$/.exec(line);
      if (open) {
        current = { dir: open[1] ?? "", start: i };
      }
    }
    depth += braceDepthDelta(line);
    if (current !== undefined && depth === 1 && i > current.start) {
      blocks.set(current.dir, { start: current.start, end: i });
      current = undefined;
    }
    if (depth <= 0) break;
  }

  return blocks;
}

export function syncBunLockWorkspaceVersions(
  lockContent: string,
  oldVersion: string,
  newVersion: string,
  workspaceDirs: readonly string[] = versionedWorkspaceDirs(),
): { content: string; updated: string[] } {
  const lines = lockContent.split("\n");
  const blocks = findWorkspaceBlocks(lines);
  const updated: string[] = [];

  for (const dir of workspaceDirs) {
    const block = blocks.get(dir);
    if (!block) {
      throw new Error(`workspace "${dir || "(root)"}" not found`);
    }

    let versionLine: number | undefined;
    let found: RegExpExecArray | undefined;
    let depth = 1;
    for (let i = block.start + 1; i < block.end; i++) {
      const line = lines[i] ?? "";
      if (depth === 1) {
        const match = VERSION_LINE_RE.exec(line);
        if (match) {
          versionLine = i;
          found = match;
          break;
        }
      }
      depth += braceDepthDelta(line);
    }

    if (versionLine === undefined || found === undefined) {
      if (dir === ROOT_WORKSPACE) continue;
      throw new Error(`workspace "${dir}" has no "version" entry`);
    }

    const current = found[2] ?? "";
    if (current !== oldVersion) {
      throw new Error(`workspace "${dir}" has version "${current}", expected "${oldVersion}"`);
    }

    lines[versionLine] = `${found[1] ?? ""}"version": "${newVersion}"${found[3] ?? ""}`;
    const escapedOld = oldVersion.replace(/\./g, "\\.");
    const optDepRe = new RegExp(`("@nocoo/playweft-[^"]+":\\s*)"${escapedOld}"`, "g");
    for (let i = block.start + 1; i < block.end; i++) {
      const line = lines[i];
      if (line && optDepRe.test(line)) {
        lines[i] = line.replace(optDepRe, `$1"${newVersion}"`);
      }
      optDepRe.lastIndex = 0;
    }
    updated.push(dir || "(root)");
  }

  return { content: lines.join("\n"), updated };
}

function syncBunLockVersions(oldVersion: string, newVersion: string, dryRun: boolean): string[] {
  let synced: { content: string; updated: string[] };
  try {
    synced = syncBunLockWorkspaceVersions(readFileSync(BUN_LOCK, "utf-8"), oldVersion, newVersion);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`ERROR: bun.lock workspace version sync failed: ${message}`);
    console.error("Run `git checkout .` to revert partial changes.");
    process.exit(1);
  }

  if (!dryRun) {
    writeFileSync(BUN_LOCK, synced.content, "utf-8");
  }
  return synced.updated;
}

async function getLastTag(): Promise<string | undefined> {
  const result = await run("git", ["describe", "--tags", "--abbrev=0"]);
  if (result.code !== 0) return undefined;
  return result.stdout.trim();
}

async function getCommitsSinceTag(tag: string | undefined): Promise<Commit[]> {
  const range = tag ? `${tag}..HEAD` : "HEAD";
  const stdout = await runOrDie(
    "git",
    ["log", range, "--format=%H|||%s"],
    "Failed to read git log",
  );
  if (!stdout) return [];

  return stdout
    .split("\n")
    .filter((line) => line.includes("|||"))
    .map((line) => {
      const sepIdx = line.indexOf("|||");
      return {
        hash: line.slice(0, sepIdx),
        subject: line.slice(sepIdx + 3),
      };
    })
    .filter((c) => !isReleaseCommit(c.subject));
}

export function isReleaseCommit(subject: string): boolean {
  return RELEASE_COMMIT_RE.test(subject);
}

export function releaseCommitMessage(version: string): string {
  return `chore: release v${version}`;
}

function capitalizeFirst(s: string): string {
  if (!s) return s;
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function classifyCommits(commits: Commit[]): ChangelogSections {
  const sections: ChangelogSections = {
    added: [],
    changed: [],
    fixed: [],
    removed: [],
  };

  for (const commit of commits) {
    const { subject } = commit;
    if (subject.startsWith("Merge ")) continue;

    let description: string;
    let section: keyof ChangelogSections;

    const match = CONVENTIONAL_RE.exec(subject);
    if (match) {
      const type = (match[1] ?? "").toLowerCase();
      description = capitalizeFirst((match[2] ?? "").trim());
      section = COMMIT_TYPE_MAP[type] ?? "changed";
    } else {
      description = capitalizeFirst(subject.trim());
      section = "changed";
    }

    if (REMOVED_KEYWORDS.test(subject) && section === "changed") {
      section = "removed";
    }

    if (!sections[section].includes(description)) {
      sections[section].push(description);
    }
  }

  return sections;
}

export function formatChangelogSection(version: string, sections: ChangelogSections): string {
  const lines: string[] = [`## v${version}`];
  const sectionOrder: [keyof ChangelogSections, string][] = [
    ["added", "Added"],
    ["changed", "Changed"],
    ["fixed", "Fixed"],
    ["removed", "Removed"],
  ];

  for (const [key, heading] of sectionOrder) {
    const items = sections[key];
    if (items.length > 0) {
      lines.push("");
      lines.push(`### ${heading}`);
      lines.push("");
      for (const item of items) {
        lines.push(`- ${item}`);
      }
    }
  }

  return lines.join("\n");
}

function updateChangelog(newSection: string): void {
  const content = readFileSync(CHANGELOG_MD, "utf-8");
  const marker = "## v";
  const idx = content.indexOf(marker);

  const updated =
    idx === -1
      ? `${content.trimEnd()}\n\n${newSection}\n`
      : `${content.slice(0, idx)}${newSection}\n\n${content.slice(idx)}`;

  writeFileSync(CHANGELOG_MD, updated, "utf-8");
}

const STALE_VERSION_GLOBS = [
  "*.ts",
  "*.tsx",
  "*.rs",
  "!node_modules/**",
  "!target/**",
  "!coverage/**",
  "!dist/**",
  "!scripts/release.ts",
  "!**/*.test.ts",
  "!**/*.spec.ts",
  "!**/tests/**",
  "!e2e/**",
];

export function buildStaleVersionArgs(version: string): string[] {
  const escaped = version.replace(/\./g, "\\.");
  const versionPattern = `(?<![.\\d])(?:["']${escaped}["']|v${escaped})(?![.\\d])`;
  return ["-P", versionPattern, ...STALE_VERSION_GLOBS.flatMap((glob) => ["--glob", glob])];
}

const CI_WORKFLOW = ".github/workflows/pipeline.yml";
const CI_WORKFLOW_NAME = "Pipeline";
const CI_BRANCH = "main";
const CI_RUN_FIELDS = "databaseId,headSha,headBranch,event,workflowName,status,conclusion";
export const CI_REGISTRATION_TIMEOUT_MS = 5 * 60_000;
export const CI_WATCH_TIMEOUT_MS = 60 * 60_000;
export const CI_VIEW_TIMEOUT_MS = 30_000;
const CI_POLL_MS = 10_000;

export interface CiRunMetadata {
  databaseId: number;
  headSha: string;
  headBranch: string;
  event: string;
  workflowName: string;
  status: string;
  conclusion: string;
}

export interface CiWaitDeps {
  run: (args: string[], timeoutMs?: number) => Promise<RunResult>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

function parseCiRun(raw: string, source: string): CiRunMetadata {
  try {
    return JSON.parse(raw) as CiRunMetadata;
  } catch {
    throw new Error(`could not parse \`${source}\` output`);
  }
}

function parseCiRuns(raw: string): CiRunMetadata[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("could not parse `gh run list` output");
  }
  if (!Array.isArray(parsed)) {
    throw new Error("unexpected `gh run list` output");
  }
  return parsed as CiRunMetadata[];
}

function assertCiRunIdentity(runMeta: CiRunMetadata, sha: string): void {
  if (
    runMeta.headSha !== sha ||
    runMeta.headBranch !== CI_BRANCH ||
    runMeta.event !== "push" ||
    runMeta.workflowName !== CI_WORKFLOW_NAME
  ) {
    throw new Error(
      `CI run ${runMeta.databaseId} does not match pushed commit (sha=${runMeta.headSha}, branch=${runMeta.headBranch}, event=${runMeta.event}, workflow=${runMeta.workflowName})`,
    );
  }
}

export async function waitForCiSuccess(
  sha: string,
  deps: CiWaitDeps,
  timeouts: { registrationMs?: number; watchMs?: number; pollMs?: number } = {},
): Promise<CiRunMetadata> {
  const registrationMs = timeouts.registrationMs ?? CI_REGISTRATION_TIMEOUT_MS;
  const watchMs = timeouts.watchMs ?? CI_WATCH_TIMEOUT_MS;
  const pollMs = timeouts.pollMs ?? CI_POLL_MS;
  const deadline = deps.now() + registrationMs;

  let registered: CiRunMetadata | undefined;
  while (registered === undefined) {
    const remainingMs = Math.max(1, deadline - deps.now());
    const listed = await deps.run(
      [
        "run",
        "list",
        "--workflow",
        CI_WORKFLOW,
        "--commit",
        sha,
        "--event",
        "push",
        "--branch",
        CI_BRANCH,
        "--limit",
        "10",
        "--json",
        CI_RUN_FIELDS,
      ],
      remainingMs,
    );
    if (listed.code !== 0) {
      throw new Error(`\`gh run list\` failed (exit ${listed.code})`);
    }
    if (deps.now() >= deadline) {
      throw new Error(`no CI run registered for commit ${sha} within ${registrationMs}ms`);
    }
    const [found] = parseCiRuns(listed.stdout);
    if (found !== undefined) {
      assertCiRunIdentity(found, sha);
      registered = found;
      break;
    }
    await deps.sleep(pollMs);
  }

  const id = String(registered.databaseId);
  const watchDeadline = deps.now() + watchMs;
  let final: CiRunMetadata;
  while (true) {
    const viewed = await deps.run(["run", "view", id, "--json", CI_RUN_FIELDS], CI_VIEW_TIMEOUT_MS);
    if (viewed.code !== 0) {
      throw new Error(`could not verify CI run ${id} (exit ${viewed.code})`);
    }
    final = parseCiRun(viewed.stdout, "gh run view");
    assertCiRunIdentity(final, sha);
    if (final.status === "completed") break;
    if (deps.now() >= watchDeadline) {
      throw new Error(`CI run ${id} did not complete within ${watchMs}ms`);
    }
    await deps.sleep(pollMs);
  }
  if (final.conclusion !== "success") {
    throw new Error(`CI run ${id} completed with conclusion \`${final.conclusion}\``);
  }
  return final;
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2).filter((a) => a !== "--");
  const isDryRun = rawArgs.includes("--dry-run");
  const bumpArg = rawArgs.find((a) => a !== "--dry-run") ?? "patch";

  if (isDryRun) {
    console.info("Dry-run mode enabled — no changes will be written.");
  }

  const status = await runOrDie("git", ["status", "--porcelain"], "Failed to check git status");
  if (status && !isDryRun) {
    console.error("ERROR: Working tree is not clean. Commit or stash changes first.");
    console.error(status);
    process.exit(1);
  }

  await runOrDie(
    "git",
    ["symbolic-ref", "--short", "HEAD"],
    "Detached HEAD — checkout a branch first",
  );

  const ghResult = await run("gh", ["auth", "status"]);
  if (ghResult.code !== 0) {
    console.error("ERROR: gh CLI is not authenticated (`gh auth login` required).");
    process.exit(1);
  }

  const currentVersion = readCurrentVersion();
  const newVersion = bumpVersion(currentVersion, bumpArg);
  const lastTag = await getLastTag();
  console.info(`Version bump: ${currentVersion} -> ${newVersion} (since ${lastTag ?? "initial"})`);

  if (isDryRun) {
    for (const target of VERSION_TARGETS) {
      console.info(`  [dry-run] would update ${target.path}`);
    }
    const preview = syncBunLockVersions(currentVersion, newVersion, true);
    console.info(`  [dry-run] would sync bun.lock workspace versions: ${preview.join(", ")}`);
  } else {
    let failures = 0;
    for (const target of VERSION_TARGETS) {
      if (!updateVersionInFile(target, currentVersion, newVersion)) {
        failures++;
      }
    }
    if (failures > 0) {
      console.error(`ERROR: Failed to update ${failures}/${VERSION_TARGETS.length} files.`);
      process.exit(1);
    }

    const syncedWorkspaces = syncBunLockVersions(currentVersion, newVersion, false);
    console.info(`  [ok] bun.lock — synced workspace versions: ${syncedWorkspaces.join(", ")}`);

    const installResult = await run("bun", ["install", "--frozen-lockfile"], { inherit: true });
    if (installResult.code !== 0) {
      console.error("ERROR: bun install --frozen-lockfile failed");
      process.exit(1);
    }

    const cargoUpdateArgs = [
      "update",
      "--offline",
      ...RUST_WORKSPACE_PACKAGES.flatMap((pkg) => ["-p", pkg]),
    ];
    const cargoResult = await run("cargo", cargoUpdateArgs, { inherit: true });
    if (cargoResult.code !== 0) {
      console.error("ERROR: cargo lockfile version sync failed");
      process.exit(1);
    }

    const buildResult = await run("bun", ["run", "build:rust"], { inherit: true });
    if (buildResult.code !== 0) {
      console.error("ERROR: bun run build:rust failed after version bump");
      process.exit(1);
    }
  }

  const commits = await getCommitsSinceTag(lastTag);
  if (commits.length === 0) {
    console.warn("WARN: No commits found since last tag.");
  }

  const sections = classifyCommits(commits);
  const changelogSection = formatChangelogSection(newVersion, sections);

  if (isDryRun) {
    console.info("[dry-run] Would prepend CHANGELOG.md section:\n");
    console.info(changelogSection);
  } else {
    updateChangelog(changelogSection);
  }

  const rgResult = await run("rg", buildStaleVersionArgs(currentVersion));
  const staleReport = (rgResult.stdout ?? "").trim();
  if (rgResult.code === 0 && staleReport) {
    if (isDryRun) {
      console.info(
        `[dry-run] Current version "${currentVersion}" occurrences before rewrite:\n${staleReport}`,
      );
    } else {
      console.error(`ERROR: Found stale version "${currentVersion}" in runtime source files:`);
      console.error(staleReport);
      process.exit(1);
    }
  } else {
    console.info("No stale version references found.");
  }

  const filesToStage = [
    ...VERSION_TARGETS.map((t) => t.path),
    "bun.lock",
    "Cargo.lock",
    "CHANGELOG.md",
  ];

  if (isDryRun) {
    console.info(`[dry-run] Would stage: ${filesToStage.join(", ")}`);
    process.exit(0);
  }

  await runOrDie("git", ["add", ...filesToStage], "Failed to stage release files");
  const commitResult = await run("git", ["commit", "-m", releaseCommitMessage(newVersion)], {
    inherit: true,
  });
  if (commitResult.code !== 0) {
    console.error("ERROR: Release commit failed (check pre-commit hook output).");
    process.exit(1);
  }

  const pushResult = await run("git", ["push"], { inherit: true });
  if (pushResult.code !== 0) {
    console.error("ERROR: git push failed.");
    process.exit(1);
  }

  const headSha = await runOrDie("git", ["rev-parse", "HEAD"], "Failed to resolve pushed HEAD SHA");
  console.info(`Waiting for GitHub Actions (${CI_WORKFLOW}) on ${headSha} ...`);
  try {
    await waitForCiSuccess(headSha, {
      run: (args, timeoutMs) => run("gh", args, { timeoutMs }),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      now: () => Date.now(),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`ERROR: CI gate failed for ${headSha}: ${message}`);
    console.error(`Tag v${newVersion} was NOT created. Fix CI and retry.`);
    process.exit(1);
  }
  console.info("CI passed for pushed commit.");

  const tagResult = await run("git", ["tag", "-a", `v${newVersion}`, "-m", `v${newVersion}`]);
  if (tagResult.code !== 0) {
    console.error(`ERROR: Failed to create tag v${newVersion}: ${tagResult.stderr.trim()}`);
    process.exit(1);
  }

  const pushTagResult = await run("git", ["push", "origin", `v${newVersion}`], { inherit: true });
  if (pushTagResult.code !== 0) {
    console.error(`ERROR: Failed to push tag v${newVersion}`);
    process.exit(1);
  }

  const releaseResult = await run("gh", [
    "release",
    "create",
    `v${newVersion}`,
    "--title",
    `v${newVersion}`,
    "--notes",
    changelogSection,
  ]);
  if (releaseResult.code !== 0) {
    console.error(`WARN: gh release create failed: ${releaseResult.stderr.trim()}`);
    process.exit(1);
  }
  const releaseUrl = releaseResult.stdout.trim();
  if (releaseUrl) {
    console.info(`Release published: ${releaseUrl}`);
  }
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    console.error("ERROR: Unexpected release error:", err);
    process.exit(1);
  });
}
