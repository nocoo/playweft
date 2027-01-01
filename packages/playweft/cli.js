#!/usr/bin/env bun
const entryUrl = new URL("./src/cli-main.ts", import.meta.url);

if (!("bun" in process.versions)) {
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const res = spawnSync("bun", ["--smol", fileURLToPath(entryUrl), ...process.argv.slice(2)], {
    stdio: "inherit",
    env: process.env,
  });
  if (res.error) {
    console.error(`playweft: failed to launch bun runtime: ${res.error.message}`);
    process.exit(1);
  }
  process.exit(res.status ?? 1);
}

const mod = await import(entryUrl.href);
await mod.runCliMain();
