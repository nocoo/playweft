#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const dir = dirname(fileURLToPath(import.meta.url));
const entry = resolve(dir, "src/cli-main.ts");

if (!("bun" in process.versions)) {
  const res = spawnSync("bun", ["--smol", entry, ...process.argv.slice(2)], {
    stdio: "inherit",
    env: process.env,
  });
  if (res.error) {
    console.error(`playweft: failed to launch bun runtime: ${res.error.message}`);
    process.exit(1);
  }
  process.exit(res.status ?? 1);
}

const mod = await import(entry);
await mod.runCliMain();
