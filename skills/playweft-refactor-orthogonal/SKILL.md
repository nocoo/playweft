---
name: playweft-refactor-orthogonal
description: "Refactor existing E2E suites to remove duplicate goto, hard sleeps, and serial bottlenecks safely."
---

# Refactor Existing E2E Suites for Orthogonality & Speed

Use this workflow exclusively to clean up an **existing** Playwright/Playweft test suite: remove duplicate `page.goto()` work, deduplicate UI logins, replace sleeps and one-shot queries, and unlock parallelism without losing defect sensitivity or failure clarity.

> **Boundary**: Do not use this skill for dependency migration (`playweft-migrate`), prebuilt web-server wiring (`playweft-prebuilt-wiring`), or planning new test coverage (`playweft-coverage-architect`). When demoting combinatorial cases out of E2E, hand tier placement and unit/API verification to `playweft-coverage-architect`.

## 1. Measure Paired Baseline & Audit

Before editing any spec, run the static suite analyzer and capture a paired timing baseline (1 cold run + median of 3 warm runs) on the same hardware and dataset:

```bash
bunx playweft audit . --json
bunx playweft test --reporter=ai
```

Record: specs scanned, total tests, total `page.goto()` calls, high-severity `audit/*` findings, cold/warm median wall time, and pass/flake rate.

## 2. Five Existing-Suite Refactoring Transforms

Apply transforms in priority order and stop whenever merging would obscure a failure boundary.

| Audit Rule | Anti-Pattern | Orthogonal Replacement |
| --- | --- | --- |
| `audit/duplicate-cold-goto` | 3+ tests cold-loading the exact same route to assert adjacent read-only UI | Fold shared-setup checks into named `test.step()` blocks inside 1 cohesive journey test |
| `audit/repeated-ui-login` | Multiple specs drive the `/login` form UI repeatedly | Keep **1** dedicated login UI spec; seed cookies/tokens via `{ request }` + `context.addCookies()` or a worker fixture for all other specs |
| `audit/serial-handcuff` | `workers: 1` or `test.describe.serial` serializing unrelated tests | Enable `fullyParallel: true` + `workers: "adaptive"`, scope data by unique run/tenant prefix, and use `{ lock: "<resource>" }` only on true shared singletons |
| `audit/hard-sleep` / `audit/networkidle-tax` / `audit/non-retrying-assertion` | `waitForTimeout()`, `networkidle` (+500 ms floor), or `expect(await loc.isVisible()).toBe(true)` | Replace with web-first retrying `expect(loc)`, `page.waitForResponse()`, or deterministic `page.clock.install()` + `fastForward()` / `runFor()` |
| `audit/cartesian-e2e-loop` | Nested loops generating redundant browser permutations | Prune browser tests to boundary pairs; hand combinatorial permutations to `playweft-coverage-architect` (Tier 1/2) |

### 2.1 Same-Route Consolidation & Failure-Boundary Rules

Merging tests into `test.step()` trades separate per-test isolation for fewer cold navigations because **the first failing step aborts later steps in that test**. Enforce these rules strictly:
- **Maintain a 1-to-1 assertion mapping**: Before merging, list every original test and the exact `test.step()` (or relocated Tier 1/2 test) that preserves its assertion. Never silently drop an assertion.
- **Allowed to share a failure boundary**: Read-only assertions on the same loaded view, or strictly sequential workflow steps where step N depends on step N-1 (`load -> filter -> sort -> open detail`).
- **Must remain separate tests**: Independent mutations, destructive actions, distinct auth roles, or independent 4xx/5xx error states where one failure must not mask another.
- **Diagnosability**: Always name steps clearly (`await test.step("filters table by active status", async () => { ... })`). Playweft records the failing step path in diagnostic `failed_op` (`"test.step: <path>"`) so failures pinpoint the exact step immediately.
- Keep journeys focused (**3-8 steps**, **<= 15 assertions**).

### 2.2 Surgical Concurrency Locks (`{ lock }`)

When only a narrow subset of tests mutate a shared singleton (billing settings, global feature flag), remove `workers: 1` / `test.describe.serial` and serialize only the conflicting group:

```ts
test.describe("billing quota mutations", () => {
  test.describe.configure({ lock: "billing-singleton" });

  test("updates monthly cap", async ({ page }) => {
    await page.goto("/settings/billing");
    // ...
  });
});
```

Playweft resolves suite-level `{ lock }` across both normal and `describe.serial` groups and runs locked units in isolated terminable workers while all unrelated tests run at full concurrency.

### 2.3 Deterministic Clock Instead of `waitForTimeout()`

Install Playweft's fake clock **before** `page.goto()` (so `Date`, `performance.now`, `setTimeout`, `setInterval`, and `requestAnimationFrame` are hooked from document load). Matching Playwright semantics, `install()` ticks in real time until `pauseAt()` freezes virtual time:

```ts
await page.clock.install({ time: new Date("2026-06-01T10:00:00Z") });
await page.goto("/search");
await page.clock.pauseAt(new Date("2026-06-01T10:00:00Z"));
await page.getByRole("searchbox").fill("playweft");

// Single debounce / timeout: jumps to target and fires each interval at most once
await page.clock.fastForward(350);
await expect(page.getByRole("region", { name: "Results" })).toContainText("playweft");

// Repeating poll / countdown: executes every scheduled setInterval tick chronologically
await page.clock.runFor(5_000);
```

Call `page.clock.resume()` to return to live ticking after `pauseAt()`. Playweft's action/expect deadlines run on an independent Rust monotonic clock, so virtualizing page timers never freezes test timeouts.

### 2.4 Web-First Retrying Assertions Over One-Shot Queries

```ts
// Before (non-retrying snapshot):
expect(await page.getByTestId("status").textContent()).toBe("Ready");
expect(await page.locator("li.row").count()).toBe(3);

// After (auto-retrying web assertion):
await expect(page.getByTestId("status")).toHaveText("Ready");
await expect(page.locator("li.row")).toHaveCount(3);
```

Keep user-facing locators (`getByRole`, `getByLabel`, `toMatchAriaSnapshot`); do not replace user-visible checks with `page.evaluate()` internal shortcuts. For `audit/zero-assertion-test` findings, add an observable assertion (or delete dead placeholders).

## 3. Verification Gate

Re-run both static audit and live execution on the same hardware and dataset (1 cold + 3 warm runs):

```bash
bunx playweft audit . --json
bunx playweft test --reporter=ai
```

Confirm:
1. High-severity `audit/*` findings decreased (target `0` for rules in scope).
2. Every original assertion is accounted for in your before/after mapping table.
3. Paired cold duration, warm median duration (3 runs), and pass/flake rate improved or held steady with zero new flakes.
