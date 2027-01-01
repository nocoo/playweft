<h1 align="center">playweft</h1>
<p align="center">Drop-in high-speed Chromium end-to-end testing framework for developers and AI coding workflows, built on Rust 2024 and Bun 1.5.</p>
<p align="center"><a href="../README.md">简体中文</a></p>

## What it does

`playweft` (`@nocoo/playweft`) is a zero-runtime-JS-dependency end-to-end browser testing framework compatible with mainstream `@playwright/test` Chromium test suites. It multiplexes isolated `BrowserContext` sessions over a single `chromium_headless_shell` `--remote-debugging-pipe` (FD3/FD4) inside a Rust 2024 core, paired with the persistent `playweftd` warm browser daemon and default in-process async lanes (`--isolate-workers` opt-in Worker threads, automatic isolation for `{ lock }` tests) executing `.spec.ts` / `.test.ts` suites.

Built for modern web apps and AI-assisted coding loops, `playweft` runs existing `.spec.ts` files unmodified while scoping runtime execution strictly to Chrome (`chromium_headless_shell`). Cross-engine Safari and Edge hazards are shifted left into the static `playweft check-compat` scanner, paired with 5 orthogonal Agent Skills that help consumer repos eliminate dev-server, duplicate-navigation, and serialization bottlenecks.

## Features

- **Zero-edit `.spec.ts` compatibility & zero third-party JS runtime deps**: Covers core `@playwright/test` public APIs (`test`, `expect`, `Page`, `Frame`, `Locator`, `BrowserContext`, `Clock` with `install`/`pauseAt`/`fastForward`/`runFor`/`resume`, `Route`, `APIRequestContext`, `Keyboard`, `Mouse`, `devices`) with an embedded full Mozilla Public Suffix List (11,397 rules, lazily inflated) and zero npm runtime dependencies; verified against 269 official upstream Playwright conformance specs and a real 45-spec Next.js suite (`pew`, 45/45).
- **Single-browser CDP multiplexing & warm daemon**: `playweftd` manages a warm `chromium_headless_shell` over user-private UDS with SHA-256 microkernel verification, CSPRNG session tokens, connection-scoped `RunLease` teardown, and pipelined `target_swap` context recycling. On the 45-case paired isolated browser benchmark (`N=20`): `w=1` runs in `544.3 ms` (`6.17x` vs PW `w=2`) at `263.4 MB` peak RSS (`23.1%`), `w=2` in `357.8 ms` (`9.39x`, best `10.01x`), `w=4` in `267.0 ms` (`12.58x`), and `w=6` in `254.4 ms` (`7.31x` vs PW `w=6`, `13.20x` vs PW `w=2`, `28.6%` RSS).
- **Bimodal adaptive concurrency**: Non-negative saturating memory and file-descriptor budgets drive a 4-state `R_ttfb` AIMD closed-loop scheduler supporting `workers: "adaptive"` (CLI `--workers=adaptive` overrides fixed config caps) to prevent thrashing on constrained CI runners while scaling up on high-core workstations.
- **Isolated-world DOM microkernel with real Blink semantics**: Selector resolution runs inside a dedicated CDP Isolated World to resist page prototype pollution while bridging `Locator.evaluate` back to the main world, preserving genuine Blink layout, quad hit-testing, sibling-animation 2-frame stability, and physical input sequences.
- **AI-native zero-noise diagnostics & shift-left guards**: `--reporter=ai` / `--reporter=jsonl` writes `0 B` of recorder disk I/O on green runs; failures emit bounded `<= 2,048 B` (UTF-8) structured frames with causal timelines (`dt_ms <= 0`), controlled-vocabulary `heuristic_hint`, and failing `test.step()` paths — alongside `playweft audit`, `playweft check-compat` (8 Safari/Edge rules), zero-subprocess `webServer.staticDir`, opt-in `use: { strictReadiness }`, and `describe.configure({ lock })`.
- **5 orthogonal consumer Agent Skills**: Root `skills/` ships 5 single-responsibility skills covering migration, existing-suite refactoring, risk-based coverage architecture, prebuilt server wiring, and static Safari/Edge checks so AI coding agents achieve both broader defect coverage and faster test runs.
- **Transparent Node CLI re-exec**: `cli.js` automatically re-execs under `bun` when invoked via `node`, supporting legacy `node node_modules/@playwright/test/cli.js` scripts.

## Usage

Prerequisites: **Bun 1.5.0+** and `chromium_headless_shell` in the Playwright browser cache (defaults to `~/Library/Caches/ms-playwright` on macOS, `~/.cache/ms-playwright` on Linux, or `PLAYWRIGHT_BROWSERS_PATH`; auto-downloaded under file lock when absent).

Alias `@playwright/test` to `@nocoo/playweft` in a consumer project to keep existing `import { test, expect } from "@playwright/test"` imports unchanged:

```json
{
  "devDependencies": {
    "@playwright/test": "npm:@nocoo/playweft@^0.2.0"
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
# Run the test suite (supports --config, --workers=adaptive, --reporter=ai, --isolate-workers, --grep, --shard, --list, etc.)
bunx playwright test --reporter=ai

# Audit existing test suites for speed anti-patterns and candidate route coverage gaps
bunx playweft audit . --json

# Statically scan source files for Safari / Edge hazards (.ts/.tsx/.js/.jsx/.css/.vue/.svelte/.astro)
bunx playweft check-compat src --json

# Inspect or stop the persistent warm browser daemon playweftd
bunx playweft daemon status
bunx playweft daemon stop
```

Consumer Agent Skills (under `skills/`):

- [playweft-migrate](../skills/playweft-migrate/SKILL.md): Drop-in dependency swap, per-test Chromium parity baseline, and `--reporter=ai` failure triage.
- [playweft-refactor-orthogonal](../skills/playweft-refactor-orthogonal/SKILL.md): Existing-suite deduplication, failure boundaries, retrying assertions, `{ lock }`, and `page.clock`.
- [playweft-coverage-architect](../skills/playweft-coverage-architect/SKILL.md): Bootstrapping or expanding coverage via risk-first Tier 1/2/3 routing and `strictReadiness`.
- [playweft-prebuilt-wiring](../skills/playweft-prebuilt-wiring/SKILL.md): Zero-subprocess `webServer.staticDir` and assembled prebuilt SSR/standalone server wiring.
- [playweft-safari-edge-guard](../skills/playweft-safari-edge-guard/SKILL.md): 8 static Safari/Edge rules, semantics-preserving fixes, and CI gate setup.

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
- `PLAYWEFT_ISOLATE_WORKERS=1`: Force isolated Bun `Worker` threads for all non-locked tests.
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

- **Rust 2024 (MSRV 1.97)**: `playweft-protocol` (24-byte binary wire frames and `LargeBlobRef`), `playweft-cdp` (FD3/FD4 CDP multiplexer and target isolation), `playweft-scheduler` (4-state `R_ttfb` AIMD controller), `playweft-recorder` (`<= 2,048 B` 5-stage diagnostic shedding), `playweft-ffi` (`cdylib` C ABI), `playweft-daemon` (`playweftd` warm daemon), and `playweft-watchdog` (orphan browser EOF reaper).
- **Bun 1.5.0+**: TypeScript runtime, `bun:ffi` native bindings, in-process async lanes and opt-in `Worker` runner, built-in `Bun.serve` static hosting, `bun:test` unit suite, and tarball verification.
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
