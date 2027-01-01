---
name: playweft-safari-edge-guard
description: "Audit and fix Safari/WebKit and Edge compatibility hazards statically via playweft check-compat."
---

# Safari & Edge Static Compatibility Guard

Playweft executes browser tests exclusively on Chromium (`chromium_headless_shell`). Use this workflow to detect and fix high-frequency Safari/WebKit and Edge compatibility bugs statically via `playweft check-compat` instead of paying multi-engine browser CI runtime costs.

> **Boundary**: Do not use this skill to modify test structure (`playweft-refactor-orthogonal`) or server wiring (`playweft-prebuilt-wiring`).

## 1. Run the Static Guard & Understand Coverage Boundaries

Scan application source directories (automatically excludes `node_modules`, `.next`, `dist`, `target`, `coverage`):

```bash
bunx playweft check-compat src --json
```

- **Exit code**: `1` when any `high`-confidence hazard is found; `0` when only `medium`/`review` or zero findings exist.
- **File scope**: Scans `**/*.{ts,tsx,js,jsx,css,vue,svelte,astro}` with JS/CSS comment stripping (preserving line numbers).
- **Guard locality**: `safe-area-inset-bottom`, `isComposing`/`keyCode === 229`, and `forced-colors` checks evaluate a local `±12`-line window around each finding so a guard in one component does not silence an unguarded handler elsewhere in the file.
- **Static limitations**: Static pattern scanning catches source-level hazards quickly without launching WebKit, but does **not** resolve cross-file CSS cascades, computed styles, or runtime-generated CSS. If a release requires pixel-level WebKit layout sign-off, keep a narrow nightly/release Safari smoke check outside the PR critical path.

## 2. Rule Remediation Playbook

Apply semantics-preserving fixes — never blindly transform date strings or overflow properties in ways that change timezone or clipping behavior.

| Rule | Confidence | Failure Mode | Semantics-Preserving Fix |
| --- | --- | --- | --- |
| `safari/100vh-viewport` | `high` | iOS Safari dynamic toolbar clips controls sized with `100vh` / `h-screen` | Replace `100vh` with `100dvh` (`min-h-dvh` / `h-dvh` in Tailwind) |
| `safari/non-iso-date-string` | `high` | `new Date("2026-01-01 12:00:00")` returns `Invalid Date` in JavaScriptCore | Use numeric local `new Date(y, m - 1, d, h, min, s)` or ISO `T` with an explicit offset; **never blindly append `"Z"`** (which shifts local timestamps to UTC) |
| `safari/fixed-bottom-safe-area` | `medium` | Fixed bottom bar overlaps the iOS home indicator | Add `padding-bottom: env(safe-area-inset-bottom)` (or `pb-[env(safe-area-inset-bottom)]`) |
| `safari/clipboard-item-promise` | `medium` | `await fetch(...)` before `navigator.clipboard.write()` drops Safari user activation | Construct `new ClipboardItem({ "text/plain": fetch(...).then((r) => r.blob()) })` synchronously inside the click handler (pass `Promise<Blob>`, not `Promise<Response>`) |
| `safari/ime-enter-composing` | `medium` | WebKit fires `keydown` `"Enter"` while confirming CJK IME composition | Guard the Enter branch with `if (event.isComposing || event.keyCode === 229) return;` |
| `safari/unmuted-autoplay` | `medium` | Safari blocks `<video autoplay>` without both `muted` and `playsInline` | Add `muted` and `playsInline` alongside `autoPlay` (or trigger on user gesture) |
| `safari/sticky-overflow-hidden` | `review` | `overflow: hidden` on a non-scrolling ancestor disables `position: sticky` in WebKit | Inspect DOM ancestry: if it wraps a `sticky` descendant without scrolling, switch to `overflow: clip` (`overflow-clip`) |
| `edge/forced-colors-outline-none` | `review` | Edge Windows High Contrast (`forced-colors: active`) strips `box-shadow` rings, leaving `outline: none` invisible | Replace `outline: none` (`outline-none`) with `outline: 2px solid transparent` (`outline-transparent`) alongside custom focus styles |

## 3. Triage Policy for `review` Findings

- **Do not bulk-replace `overflow-hidden`**: Keep it when it intentionally clips a scroll viewport or does not wrap a `sticky` descendant.
- **Verify `forced-colors` keyboard focus**: Confirm interactive controls (`button`, `a`, `input`, `[tabindex]`) retain a visible outline under `@media (forced-colors: active)`.

## 4. CI Gate & Verification

1. Wire `bunx playweft check-compat src` into the repository lint/CI pipeline.
2. Re-run `bunx playweft check-compat src` and confirm `0` `high`-confidence findings.
3. Run the project's typecheck and test suite to confirm every compatibility edit preserved intended runtime behavior.
