<h1 align="center">playweft</h1>
<p align="center">Drop-in high-speed Chromium end-to-end testing framework for developers and AI coding workflows, built on Rust 2024 and Bun 1.5.</p>
<p align="center"><a href="../README.md">简体中文</a></p>

## What it does

`playweft` (`@nocoo/playweft`) is an end-to-end browser testing framework compatible with mainstream `@playwright/test` Chromium test suites. It multiplexes isolated `BrowserContext` sessions over a single `chromium_headless_shell` `--remote-debugging-pipe` (FD3/FD4) inside a Rust 2024 core, paired with the persistent `playweftd` warm browser daemon and parallel Bun `Worker` execution lanes.

Built for modern web apps and AI-assisted coding loops, `playweft` runs existing `.spec.ts` files unmodified while scoping runtime execution strictly to Chrome (`chromium_headless_shell`). Cross-engine Safari and Edge hazards are shifted left into the static `playweft check-compat` scanner rather than taxing every test run at runtime.

## Features

- **Zero-edit `.spec.ts` drop-in compatibility**: Covers 188 public `@playwright/test` symbols (`test`, `expect`, `Page`, `Frame`, `Locator`, `BrowserContext`, `Clock`, `Route`, `APIRequestContext`, `Keyboard`, `Mouse`, `devices`) verified against 269 official upstream Playwright conformance cases.
- **Single-browser CDP multiplexing & warm daemon**: `playweftd` manages a warm `chromium_headless_shell` over user-private UDS with SHA-256 microkernel verification, CSPRNG session tokens, connection-scoped `RunLease` teardown, and pipelined context recycling — delivering `5.04x` on Track B1, `5.89x` on Track B2, and `7.27x` on a real-world 45-spec Next.js suite at roughly `25%` peak RSS.
- **Bimodal adaptive concurrency**: Non-negative saturating memory and file-descriptor budgets drive a 4-state AIMD closed-loop scheduler that prevents thrashing on 4-vCPU CI containers while scaling up on high-core workstations.
- **Isolated-world DOM microkernel with real Blink semantics**: Selector resolution runs inside a dedicated CDP Isolated World to resist page prototype pollution while bridging `Locator.evaluate` back to the main world, preserving genuine Blink layout, quad hit-testing, and event sequences.
- **Zero-noise AI diagnostics & static cross-browser guard**: Passing runs write `0 B` of recorder disk I/O; failures emit deterministic `<= 2,048 B` (UTF-8) JSONL/YAML frames with untrusted page evidence isolated, alongside `playweft check-compat` for Safari/Edge static checks.
- **Transparent Node CLI re-exec**: `cli.js` automatically re-execs under `bun` when invoked via `node`, supporting legacy `node node_modules/@playwright/test/cli.js` scripts.

## Usage

Prerequisites: **Bun 1.5.0+** and `chromium_headless_shell` in the Playwright browser cache (defaults to `~/Library/Caches/ms-playwright` on macOS, `~/.cache/ms-playwright` on Linux, or `PLAYWRIGHT_BROWSERS_PATH`; auto-downloaded under file lock when absent).

Alias `@playwright/test` to `@nocoo/playweft` in a consumer project to keep existing `import { test, expect } from "@playwright/test"` imports unchanged:

```json
{
  "devDependencies": {
    "@playwright/test": "npm:@nocoo/playweft@^0.1.0"
  }
}
```

Minimal spec example (`e2e/smoke.spec.ts`):

```ts
import { expect, test } from "@playwright/test";

test("renders interactive counter", async ({ page }) => {
  await page.setContent(`
    <main>
      <button type="button" onclick="this.nextElementSibling.textContent = '1'">Increment</button>
      <output aria-label="Count">0</output>
    </main>
  `);
  await page.getByRole("button", { name: "Increment" }).click();
  await expect(page.getByLabel("Count")).toHaveText("1");
});
```

Common CLI commands:

```bash
# Run the test suite (supports --config, --workers, --grep, --shard, --retries, --list, etc.)
bunx playwright test

# Statically scan source files for Safari / Edge compatibility hazards
bunx playweft check-compat src

# Inspect or stop the persistent warm browser daemon playweftd
bunx playweft daemon status
bunx playweft daemon stop
```

## Development

This repository is a hybrid Rust + Bun workspace. After cloning, enable the repository Git hooks and build the native shared library and daemon binaries:

```bash
git config core.hooksPath .githooks
bun install --frozen-lockfile
bun run build:rust
```

Common development and release scripts:

```bash
# Format code and run full static checks (bun fmt + bun lint + tsc + cargo fmt + clippy)
bun run format:write
bun run check

# Preview or run automated version bumps and GitHub Release publishing (patch default / minor / major)
bun run release -- --dry-run
```

Environment variables affecting runtime behavior:

- `PLAYWRIGHT_BROWSERS_PATH`: Custom cache directory for `chromium_headless_shell`.
- `PLAYWEFT_CHROMIUM_EXECUTABLE`: Explicit path to a `chromium_headless_shell` binary.
- `PLAYWEFT_NO_DAEMON=1`: Bypass the `playweftd` UDS daemon and force in-process FFI mode.
- `PLAYWEFT_DAEMON_DIR`: Custom directory for `playweftd` sockets and lockfiles (must be user-private `0700`).

## Tests

Run `bun run build:rust` first so `packages/playweft/native/` contains up-to-date `libplayweft`, `playweftd`, and `playweft-watchdog` binaries:

```bash
# Rust workspace unit tests (including real chromium_headless_shell pipe and mux tests)
bun run test:rust

# Bun unit tests and LCOV coverage gate
bun run test
bun run test:coverage

# Self-hosted E2E suite and 269 official upstream Playwright conformance specs
bun run test:e2e
bun run test:upstream

# Isolated temporary tarball (.tgz) consumer smoke test and paired benchmark gate
bun run verify:pack
bun run bench:b1
```

## Stack

- **Rust 2024 (MSRV 1.97)**: `playweft-protocol` (24-byte binary wire frames and `LargeBlobRef`), `playweft-cdp` (FD3/FD4 CDP multiplexer and target isolation), `playweft-scheduler` (4-state AIMD controller), `playweft-recorder` (`<= 2,048 B` 5-stage diagnostic shedding), `playweft-ffi` (`cdylib` C ABI), `playweft-daemon` (`playweftd` warm daemon), and `playweft-watchdog` (orphan browser EOF reaper).
- **Bun 1.5.0+**: TypeScript runtime, `bun:ffi` native bindings, multi-`Worker` test runner, `bun:test` unit suite, and tarball verification.
- **Chromium Headless Shell**: Sole browser engine target providing real Blink layout and input dispatch over `--remote-debugging-pipe`.

## Documentation

- [Architecture & Design Specification Index](./README.md)
  - [01 · Vision, Measured Baselines, and 4x->10x Performance Model](./01-vision-and-performance-model.md)
  - [02 · Rust 2024 + Bun 1.5 Hybrid Runtime Architecture](./02-rust-bun-hybrid-architecture.md)
  - [03 · Single-Browser CDP Multiplexing and DOM Microkernel](./03-cdp-multiplexing-and-dom-kernel.md)
  - [04 · Drop-in Compatibility Contract, Symbol Matrix, and Network Spec](./04-api-compatibility-and-pruning.md)
  - [05 · Bimodal Adaptive Concurrency Scheduler](./05-bimodal-adaptive-scheduler.md)
  - [06 · AI-Native Zero-Noise Diagnostics and Shift-Left Skills](./06-ai-native-diagnostics-and-skills.md)
  - [07 · Milestone Roadmap and Verification Gates](./07-roadmap-and-verification-gates.md)
- [Repository Handbook (AGENTS.md)](../AGENTS.md) · [Changelog (CHANGELOG.md)](../CHANGELOG.md) · [Retrospective (Retrospective.md)](../Retrospective.md)

## License

Released under the [MIT License](../LICENSE). Third-party attributions and upstream conformance test notices are documented in [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) and [e2e/upstream/NOTICE.md](../e2e/upstream/NOTICE.md).
