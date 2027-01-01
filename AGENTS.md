# playweft

Drop-in Chromium E2E test framework combining a Rust 2024 CDP multiplexing core (`cdylib` + `playweftd`) with a zero-runtime-dep Bun 1.5 runner (`@nocoo/playweft`).
Docs: [README](README.md) · [English README](docs/README.en.md) · [Design Index](docs/README.md) · [CHANGELOG](CHANGELOG.md) · [Retrospective](Retrospective.md)

## Commands & Pitfalls

- Enable Git hooks once per clone via `git config core.hooksPath .githooks`.
- Run `bun run build:rust` before `bun test`, `bun run test:e2e`, `bun run test:upstream`, or `bun run verify:pack`.
- `packages/playweft/cli.js` re-execs `bun` under `node`, supporting `node node_modules/@playwright/test/cli.js`.
- Browser lookup uses `PLAYWRIGHT_BROWSERS_PATH` targeting `chromium_headless_shell`; `playweft daemon status|stop` manages `playweftd`.
- Auto-bump versions and publish releases via `bun run release` (`patch` default, `-- minor`, `-- major`, `-- --dry-run`) per `system1-github-versioning`.
- Maintain bilingual docs (`README.md` + `docs/README.en.md`) with `system1-github-readme-md` and audit this handbook with `system1-github-agents-md`.

## Invariants

- **Single version source**: Root `package.json` owns `X.Y.Z`; `scripts/release.ts` syncs workspace manifests, `Cargo.toml`, lockfiles, and constants.
- **Zero third-party JS runtime deps**: `@nocoo/playweft` ships embedded full Mozilla PSL (`src/psl-data.ts`) and zero npm runtime dependencies.
- **FFI safety**: Decode wire frames via `from_le_bytes`/`DataView` only; wrap `extern "C"` in `catch_unwind` and never `dlclose` active ports.
- **Lane & lock isolation**: Default in-process async lanes revoke `{ request }`/`context` on timeout; `{ lock }` auto-isolates (`--isolate-workers` opt-in).
- **Dual worker caps**: CLI `--workers` (including `adaptive`) overrides global `testConfig.workers`; per-project `workers` caps apply simultaneously.
- **Runtime scope**: Chrome (`chromium_headless_shell`) is the sole runtime target; Safari/Edge checks live in `playweft check-compat`.
- **Conformance & diagnostics**: `269` upstream Playwright specs (`test:upstream`) guard parity; green runs write `0 B`, failures `<= 2,048 B`.

## Skills

Sync affected `skills/<name>/SKILL.md` whenever CLI flags, `suite-audit.ts`, `compat-guard.ts`, `webServer.staticDir`, `Clock`, or diagnostic schemas change:

- `playweft-migrate` ([SKILL.md](skills/playweft-migrate/SKILL.md)): Drop-in migration, Chromium parity baseline, and `--reporter=ai` failure triage.
- `playweft-refactor-orthogonal` ([SKILL.md](skills/playweft-refactor-orthogonal/SKILL.md)): Deduplicating specs, `{ lock }`, assertions, and `page.clock`.
- `playweft-coverage-architect` ([SKILL.md](skills/playweft-coverage-architect/SKILL.md)): Risk-first coverage, Tier 1/2/3 routing, and `strictReadiness`.
- `playweft-prebuilt-wiring` ([SKILL.md](skills/playweft-prebuilt-wiring/SKILL.md)): `webServer.staticDir` and prebuilt SSR/standalone server wiring.
- `playweft-safari-edge-guard` ([SKILL.md](skills/playweft-safari-edge-guard/SKILL.md)): Static Safari/Edge checks via `playweft check-compat`.

## Quality Exceptions

Follows `system1-quality` ([quality-slots.yml](.github/workflows/quality-slots.yml)); [pipeline.yml](.github/workflows/pipeline.yml) gates `main` and PRs via `Z1: Gate`.

- `L2 Runtime`: `na` (no Cloudflare Worker bindings; native FFI, UDS daemon, and CDP pipes run in `L3 Integration` and `L4 E2E`).
- `L1 Unit`: `>= 90%` aggregate lines/functions on `packages/playweft/src/**/*.ts` (`scripts/lcov-gate.ts`), `cargo test --workspace`, plus Miri.
- `P1 Package`: `enforced` via `bun run verify:pack` isolated `.tgz` consumer installation in both `daemon` and `ffi` modes.
