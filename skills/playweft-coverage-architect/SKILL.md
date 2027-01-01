---
name: playweft-coverage-architect
description: "Bootstrap or expand test suites by routing risk-prioritized behaviors across Unit, API, and Browser tiers."
---

# Coverage x Speed Test Architecture

Use this workflow exclusively when **bootstrapping tests from zero** or **adding new coverage** to an existing project so defect detection grows rapidly at minimal incremental wall-clock cost.

> **Boundary**: Do not use this skill to deduplicate existing specs (`playweft-refactor-orthogonal`), wire prebuilt servers (`playweft-prebuilt-wiring`), or migrate Playwright configs (`playweft-migrate`). Cross-reference those skills when their step applies.

## 1. Build a Risk-First Coverage Ledger

Start with `playweft audit` as **candidate discovery** for file-router conventions (Next.js App/Pages, SvelteKit, Astro/Nuxt):

```bash
bunx playweft audit . --json
```

> **Important**: `coveredRoutes` / `uncoveredRoutes` only measures static navigation strings against detected file-based route files. It does **not** prove assertion execution, authorization boundaries, write persistence, or error handling, and it will not enumerate dynamic runtime routers. Always pair route discovery with direct inspection of backend handlers (`app/api/**`, `routes/**`, `server/**`) and critical UI state machines.

Build an explicit coverage checklist keyed by:

`Behavior x Risk x Target Tier x Observable Assertion`

Prioritize gaps by **blast radius**:
1. Authentication, authorization boundaries (`401`/`403`), and cross-tenant isolation.
2. Core state mutations (create, edit, revoke, delete, billing/checkout) with persistence checks.
3. High-traffic user views with data loading, filtering, sorting, or form validation.
4. Error recovery paths (API `4xx`/`5xx`, empty states, retry flows).

## 2. Tier Routing Matrix (Cheapest Tier That Catches the Defect)

Route every new behavior to the lowest tier capable of faithfully reproducing the failure mode:

| Tier | Runner & Isolation Profile | What Belongs Here | What Does NOT Belong Here |
| --- | --- | --- | --- |
| **Tier 1: Unit** | `bun test` (`bun:test`, pure JS/TS) | Pure business rules, parsers, formatters, RBAC predicates, validation matrices, state reducers | DOM layout, CSS visibility, HTTP routing, browser cookies/storage |
| **Tier 2: API Contract** | Playweft `{ request }` (skips per-test `BrowserContext` lease) | Auth `401`/`403` enforcement, schema `400` validation, DB CRUD persistence, pagination/filter permutations | Visual rendering, focus/keyboard UX, client-side navigation |
| **Tier 3: Browser Journey** | Playweft `{ page }` (isolated `BrowserContext` per test) | Cohesive user journeys: routing, ARIA semantics, interactive forms, client-server wiring, error banners | Exhaustive 20-case input matrices (keep boundary UI cases here; push permutations to Tier 1/2) |

> **Runtime note**: A `{ request }`-only test avoids leasing a per-test `BrowserContext` (and in daemon mode reuses the warm daemon). If running in FFI fallback mode (`--no-daemon`), note the engine still initializes Chromium unless browser launch is avoided; keep pure logic in Tier 1 `bun test`.

### Tier 2 Example (`{ request }` Contract Test)

```ts
import { expect, test } from "@playwright/test";

test("rejects unauthenticated device revoke with 401", async ({ request }) => {
  const res = await request.post("/api/devices/dev_1/revoke");
  expect(res.status()).toBe(401);
});
```

## 3. High-Signal Browser Test Guardrails

- **User-facing locators**: Prefer `getByRole(role, { name })`, `getByLabel()`, and `toMatchAriaSnapshot()`. Reserve `getByTestId()` for non-semantic values (counters, metrics).
- **Assert persistence, not just optimistic UI**: After write actions, assert both the UI feedback and either the mutation HTTP response (`waitForResponse`) or post-reload state (`page.reload()`).
- **Enable `strictReadiness: true` to block silent runtime errors**: Any uncaught `pageerror`, `console.error`, or HTTP `>= 500` during the test body **or `afterEach`** fails the test automatically, even if DOM assertions passed.
- **Keep `allowHttpErrors` surgical**: Entries in `allowHttpErrors` are **OR-matched**. Never write `allowHttpErrors: [500, "/api/fail-probe"]` (which exempts *every* 500 on *any* route!). Match both status and path with a single RegExp:

```ts
test.describe("error boundary fallback", () => {
  test.use({
    strictReadiness: true,
    allowHttpErrors: [/^500\s+\w+\s+\/api\/fail-probe(?:\?|$)/],
    allowConsoleErrors: ["Expected simulated error"],
  });
  // ...
});
```

## 4. Playbooks

### A. Bootstrapping From Zero

1. **Isolate test directories**: Place browser/API E2E specs under `./e2e` and unit tests under `./src` or `./tests`, and explicitly set `testDir: "./e2e"` in `playwright.config.ts` so Playweft never collects `bun:test` unit files:

```ts
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  workers: "adaptive",
  use: {
    baseURL: "http://127.0.0.1:4173",
    strictReadiness: true,
  },
});
```

2. Wire a prebuilt `webServer` using `playweft-prebuilt-wiring`.
3. Add **1** dedicated login UI spec plus a shared `{ request }` auth helper for remaining specs (see `playweft-refactor-orthogonal` §2).
4. Write `e2e/api-contracts.spec.ts` (Tier 2) covering auth and CRUD validation, then add 1 cohesive Tier 3 browser journey per critical domain.

### B. Expanding an Existing Suite

1. Clear `audit/dev-server-tax` (`playweft-prebuilt-wiring`) and `audit/serial-handcuff` (`playweft-refactor-orthogonal`) before scaling test count.
2. Pick the highest-risk entries from your `Behavior x Risk` ledger and split assertions across Tier 1, Tier 2, and Tier 3.
3. Prove each new test is mutation-sensitive: temporarily break the behavior (or stub a failing response with `page.route()`) and confirm the new test fails loudly before restoring the fix.

## 5. Verification Gate

Run **both** unit and E2E runners plus the static audit, and measure paired before/after timing on the same hardware and dataset (1 cold + median of 3 warm runs). Scope `bun test` explicitly to the unit test directory (or the project's dedicated unit-test script) because bare `bun test` also discovers `*.spec.ts` files under `./e2e`:

```bash
bun test ./src
bunx playweft audit . --json
bunx playweft test --reporter=ai
```

Report: new `Behavior x Risk` ledger items covered, delta in unit (`bun test ./src`) and Playweft test counts, paired cold and warm-median wall-time delta, and zero new `audit/*` warnings.
