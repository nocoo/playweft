# Changelog

All notable changes to this project will be documented in this file.

## v0.3.0

### Added

- Add popup event and multi-tab context pages
- Add browser, cdp, dialog, file, hook apis
- Add optional platform native binary packages

### Changed

- Scope optional native pkgs for v0.3
- Optimize click/static cache and install cli

## v0.2.0

### Added

- Restore 10x runtime, psl and shift-left cli

### Changed

- Set 25s timeout on comprehensive runner test
- Bump install examples to ^0.2.0
- Add 5 orthogonal skills and sync handbooks

## v0.1.0

### Added

- Hybrid Rust 2024 + Bun 1.5 Chromium E2E test engine (`@nocoo/playweft`) multiplexing isolated `BrowserContext` targets over a single `--remote-debugging-pipe` `chromium_headless_shell` process.
- `playweftd` single-instance warm UDS browser daemon with SHA-256 microkernel verification, CSPRNG session tokens, connection-scoped `RunLease` cleanup, and pipelined context recycling (`5.04x` Track B1, `5.89x` Track B2, `7.27x` 45-spec Next.js suite).
- Multi-worker Bun `Worker` runner (`playwright` / `playweft` CLI) with per-worker isolated `PortHandle` FFI/UDS lanes, dual global/project worker caps, sharding, retries, `webServer` lifecycle, and Node CLI re-exec compatibility.
- Drop-in Chromium `@playwright/test` API coverage across 188 public symbols (`test`, `expect`, `Page`, `Frame`, `Locator`, `BrowserContext`, `Clock`, `Route`, `APIRequestContext`, `Keyboard`, `Mouse`, `devices`) verified against 269 official upstream Playwright conformance cases (`e2e/upstream/`).
- Bimodal 4-state AIMD adaptive concurrency scheduler balancing 4-vCPU CI runners and high-core workstations under non-negative saturating memory and FD budgets.
- Zero-noise AI diagnostics (`0 B` passing recorder I/O; `<= 2,048 B` UTF-8 structured JSONL/YAML failure frames with untrusted evidence isolation) and `playweft check-compat` static Safari/Edge hazard scanner.
