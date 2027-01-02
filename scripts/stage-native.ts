import { chmodSync, copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const SUPPORTED_TARGETS = new Set(["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"]);

function main() {
  const repoRoot = resolve(import.meta.dir, "..");
  const targetArg = process.argv.find((a) => a.startsWith("--target="))?.split("=")[1];
  const target = targetArg ?? `${process.platform}-${process.arch}`;
  if (!SUPPORTED_TARGETS.has(target)) {
    throw new Error(
      `Unsupported native target '${target}'. Expected one of: ${[...SUPPORTED_TARGETS].join(", ")}`,
    );
  }

  const isDarwin = target.startsWith("darwin-");
  const libName = isDarwin ? "libplayweft.dylib" : "libplayweft.so";
  const releaseDir = resolve(repoRoot, "target/release");
  const daemonDir = resolve(repoRoot, "target/daemon-release");

  const libSrc = join(releaseDir, libName);
  const watchdogSrc = join(releaseDir, "playweft-watchdog");
  const daemonSrc = existsSync(join(daemonDir, "playweftd"))
    ? join(daemonDir, "playweftd")
    : join(releaseDir, "playweftd");

  for (const src of [libSrc, watchdogSrc, daemonSrc]) {
    if (!existsSync(src)) {
      throw new Error(`Missing built native artifact: ${src}`);
    }
  }

  const destinations = [
    resolve(repoRoot, `packages/playweft-${target}/native`),
    resolve(repoRoot, "packages/playweft/native"),
  ];

  for (const destDir of destinations) {
    rmSync(destDir, { recursive: true, force: true });
    mkdirSync(destDir, { recursive: true });
    copyFileSync(libSrc, join(destDir, libName));
    copyFileSync(watchdogSrc, join(destDir, "playweft-watchdog"));
    copyFileSync(daemonSrc, join(destDir, "playweftd"));
    chmodSync(join(destDir, "playweft-watchdog"), 0o755);
    chmodSync(join(destDir, "playweftd"), 0o755);
  }

  console.log(`Staged ${target} native binaries into packages/playweft-${target}/native`);
}

main();
