# playweft

Drop-in Chromium E2E test framework combining a Rust 2024 CDP multiplexing core (`cdylib` + `playweftd`) with a Bun 1.5 runner (`@nocoo/playweft`).
Docs: [README](README.md) · [English README](docs/README.en.md) · [Design Index](docs/README.md) · [CHANGELOG](CHANGELOG.md) · [Retrospective](Retrospective.md)

## Commands & Pitfalls

- Enable Git hooks once per clone via `git config core.hooksPath .githooks`.
- Run `bun run build:rust` before `bun test`, `bun run test:e2e`, `bun run test:upstream`, or `bun run verify:pack`.
- `packages/playweft/cli.js` re-execs `bun` under `node`, supporting `node node_modules/@playwright/test/cli.js`.
- Browser lookup uses `PLAYWRIGHT_BROWSERS_PATH` targeting `chromium_headless_shell`; `playweft daemon status|stop` inspects or stops `playweftd`.
- Auto-bump versions and publish releases via `bun run release` (`patch` default, `-- minor`, `-- major`, `-- --dry-run`) per `system1-github-versioning`.
- Maintain bilingual docs (`README.md` + `docs/README.en.md`) with `system1-github-readme-md` and audit this handbook with `system1-github-agents-md`.

## Invariants

- **Single version source**: Root `package.json` owns `X.Y.Z`; `scripts/release.ts` syncs workspace manifests, `Cargo.toml`, lockfiles, and constants.
- **FFI safety**: Decode wire frames via `from_le_bytes`/`DataView` only; wrap `extern "C"` in `catch_unwind` and never `dlclose` active ports.
- **Per-worker isolation**: Each worker owns an isolated `PortHandle` and `WriteCredit` pool; `playweftd` enforces per-connection UDS `RunLease` cleanup.
- **Dual worker caps**: CLI `--workers` overrides only global `testConfig.workers`; per-project `workers` caps apply simultaneously.
- **Runtime scope**: Chrome (`chromium_headless_shell`) is the sole runtime target; Safari/Edge checks live in `playweft check-compat`.
- **Conformance & diagnostics**: `269` upstream Playwright specs (`bun run test:upstream`) guard parity; green runs write `0 B`, failures `<= 2,048 B`.

## Quality Exceptions

Follows `system1-quality` ([quality-slots.yml](.github/workflows/quality-slots.yml)); [pipeline.yml](.github/workflows/pipeline.yml) gates `main` and PRs via `Z1: Gate`.

- `L2 Runtime`: `na` (no Cloudflare Worker bindings; native FFI, UDS daemon, and CDP pipes run in `L3 Integration` and `L4 E2E`).
- `L1 Unit`: `>= 90%` aggregate lines/functions on `packages/playweft/src/**/*.ts` (`scripts/lcov-gate.ts`), `cargo test --workspace`, plus Miri.
- `P1 Package`: `enforced` via `bun run verify:pack` isolated `.tgz` consumer installation in both `daemon` and `ffi` modes.
