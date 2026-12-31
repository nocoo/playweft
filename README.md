# Playweft (`@nocoo/playweft`)

Drop-in, AI-native Chromium end-to-end testing framework built on **Rust 2024 + Bun 1.5**.

- **Zero-edit `.spec.ts` compatibility**: Replace `@playwright/test` in `package.json` and run existing Chromium test suites unmodified.
- **4x+ speedup & ~75% memory reduction**: Single `chromium_headless_shell` process over FD3/FD4 `--remote-debugging-pipe` with isolated `BrowserContext` multiplexing, independently terminable Bun `Worker` lanes, and event-driven isolated-world DOM readiness (M0 cold-start Track B2: `627 ms` / `703 MB` = `5.36x` vs PW `w=2`, `25.6%` RSS of PW `w=6`; M1 `playweftd` warm daemon targets `<= 25%` / `10x`).
- **Bimodal adaptive concurrency**: Non-negative saturating resource budgets and a 4-state AIMD controller prevent thrashing on 4-vCPU CI runners while scaling across 18-core workstations.
- **Zero-noise AI diagnostics**: 0 B recorder disk I/O on green runs; deterministic `<= 2,048 B` (2 KiB UTF-8) structured JSONL/YAML failure frames with untrusted evidence isolation.

## Architecture & Design Specifications

See [docs/README.md](docs/README.md) for the complete Chinese architectural specification suite (`01` through `07`).

## Development

```bash
bun install
bun run build:rust
bun run check
bun run test:coverage
bun run test:e2e
```

## License

[MIT](LICENSE) · Third-party attributions in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
