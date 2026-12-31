# playweft

Drop-in Chromium E2E test framework with a Rust 2024 CDP multiplexing core (`cdylib`) and a Bun 1.5 runner (`@nocoo/playweft`).
Docs: [README](README.md) · [Design Index](docs/README.md) · [Architecture](docs/02-rust-bun-hybrid-architecture.md) · [Roadmap](docs/07-roadmap-and-verification-gates.md) · [Retrospective](Retrospective.md)

## Commands & Pitfalls

- Build native FFI artifacts (`bun run build:rust`) before running `bun test`, `bun run test:e2e`, or consumer checks.
- Enable hooks once per clone via `git config core.hooksPath .githooks`.
- `packages/playweft/cli.js` re-execs `bun` when launched under `node`, supporting `node node_modules/@playwright/test/cli.js`.
- Browser lookup uses `PLAYWRIGHT_BROWSERS_PATH` (default macOS/Linux Playwright cache) targeting `chromium_headless_shell`.

## Invariants

- **FFI safety**: Encode wire frames via byte-slice `from_le_bytes`/`DataView` only; wrap `extern "C"` in `catch_unwind` and avoid `dlclose`.
- **Per-worker ports**: Each worker owns an isolated `PortHandle` with decoupled `SubmissionQueue` and `InFlightTable` credits.
- **Dual worker caps**: CLI `--workers` overrides only global `testConfig.workers`; per-project `workers` applies simultaneously.
- **Runtime scope**: Chrome (`chromium_headless_shell`) is the sole runtime target; Safari/Edge checks live in `playweft check-compat`.
- **Diagnostics**: Passing runs write `0 B`; failure frames shed post-serialization to `<= 2,048 B` UTF-8 with a `< 280 B` Stage-5 fallback.

## Quality Exceptions

Follows `system1-quality` ([quality-slots.yml](.github/workflows/quality-slots.yml)); `pipeline.yml` runs `quality` across all required slots.

- `L2 Runtime`: `na` (no Cloudflare Worker bindings; native FFI and CDP pipes run in `L3 Integration` and `L4 E2E`).
- `L1 Unit`: `>= 90%` aggregate lines/functions on `packages/playweft/src/**/*.ts` (`scripts/lcov-gate.ts`) plus `cargo test --workspace`.
- `P1 Package`: `enforced` via `bun pm pack --dry-run` and CLI consumer smoke verification.
