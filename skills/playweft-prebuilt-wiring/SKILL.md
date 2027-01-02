---
name: playweft-prebuilt-wiring
description: "Replace slow dev servers with webServer.staticDir or prebuilt production servers and health checks."
---

# Prebuilt Server Wiring & Lifecycle Management

Use this workflow exclusively when `playweft audit` reports `audit/dev-server-tax`, or when configuring `webServer` for static builds, SSR standalone servers, health readiness, and CI build-once execution.

> **Boundary**: Do not use this skill to edit test assertions (`playweft-refactor-orthogonal`) or plan test tiers (`playweft-coverage-architect`).

## 1. Diagnose Dev-Server Overhead

```bash
bunx playweft audit . --json
```

Dev servers (`next dev`, `vite dev`, `nuxt dev`, `bun run dev`) compile routes lazily on first hit and retain HMR watcher memory. Build immutable production artifacts once, then run tests against the prebuilt output.

## 2. Select Wiring Mode

| App Architecture | Recommended `webServer` Mode | Process Lifecycle |
| --- | --- | --- |
| **Static SPA / Export** (Vite SPA, React/Vue build, Astro static, Next `output: "export"`) | Playweft native `webServer: { staticDir: "dist", port: 4173 }` | In-process `Bun.serve`, 0 child processes, instant shutdown |
| **SSR / Full-Stack** (Next.js App Router, SvelteKit, Remix, Nuxt) | Prebuilt production server (`node .next/standalone/server.js` or `bun run start`) | Owned child process reaped via `playweft-watchdog` |
| **Externally Managed Local Server** | `reuseExistingServer: !process.env.CI` with a dedicated `200` health URL | External server untouched by Playweft teardown |

### Mode A: Native Static SPA (`webServer.staticDir`)

```ts
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  workers: "adaptive",
  use: { baseURL: "http://127.0.0.1:4173" },
  webServer: {
    staticDir: "dist",
    port: 4173,
    spaFallback: true,
  },
});
```

Exact runtime guarantees and boundaries of `staticDir`:
- **Methods**: Accepts `GET` and `HEAD` only; returns `405 Method Not Allowed` (`Allow: GET, HEAD`) for `POST`/`PUT`/`PATCH`/`DELETE` so missing API endpoints never falsely return `200 index.html`.
- **SPA fallback**: When `spaFallback` is enabled (default `true`), extensionless missing `GET`/`HEAD` paths serve `<staticDir>/index.html`.
- **Containment boundary**: Uses fast lexical path containment (`resolve(rootDir, relPath)` prefix check) suited for trusted local build output directories; do not point `staticDir` at directories containing untrusted symlinks.
- **Caching**: Emits `Cache-Control: no-store` to clients while serving immutable static files (`<= 4 MiB` per file, `<= 64 MiB` total) from an `mtime`/size-validated in-memory cache so parallel contexts avoid redundant disk reads without ever serving stale builds.

### Mode B: Prebuilt Full-Stack Server (Next.js Standalone Complete Assembly)

Next.js `output: "standalone"` does **not** automatically copy `public/` or `.next/static/` into `.next/standalone/`. Assemble both static asset trees in the build script and chain the build before running E2E:

```json
{
  "scripts": {
    "build:e2e": "next build && rm -rf .next/standalone/public .next/standalone/.next/static && (test ! -d public || cp -r public .next/standalone/public) && mkdir -p .next/standalone/.next && cp -r .next/static .next/standalone/.next/static",
    "test:e2e:run": "playweft test",
    "test:e2e": "bun run build:e2e && bun run test:e2e:run"
  }
}
```

Point `playwright.config.ts` at a lightweight endpoint that genuinely returns HTTP `200`:

```ts
export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  workers: "adaptive",
  use: { baseURL: "http://127.0.0.1:3005" },
  webServer: {
    command: "PORT=3005 HOSTNAME=127.0.0.1 node .next/standalone/server.js",
    url: "http://127.0.0.1:3005/api/health",
    reuseExistingServer: !process.env.CI,
    timeout: 15_000,
  },
});
```

> **Readiness pitfall**: Playweft's `webServer.url` readiness probe matches Playwright's convention and treats any HTTP status `< 500` (including `404`) as ready. Explicitly verify that your health endpoint exists and returns exact HTTP `200` (e.g. `test "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3005/api/health)" = "200"`) rather than pointing at a typoed path.

## 3. CI Build-Once & Lifecycle Rules

- In CI, execute `bun run build:e2e` **once** in a build job/step, then run `bun run test:e2e:run` (or sharded `--shard=i/n` jobs) against that artifact without rebuilding per shard.
- Never set `reuseExistingServer: true` unconditionally in CI.
- Assign a dedicated test port (`3005`, `4173`) and isolated test DB/env variables so E2E never collides with a developer's interactive dev server.

## 4. Verification Gate

1. Run the build + test chain (`bun run test:e2e`) and verify `/api/health` (or `/` for `staticDir`) returns HTTP `200` with working JS/CSS assets (no `404` on `/_next/static/*` or `assets/*`).
2. Compare paired cold duration and median of 3 warm runs (`bun run test:e2e:run -- --reporter=ai`) against the prior dev-server baseline on the same machine and dataset.
3. Verify zero lingering server processes remain on the configured port after exit.
