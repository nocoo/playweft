import { defineConfig, devices } from "../packages/playweft/src/index.ts";

export default defineConfig({
  testDir: ".",
  timeout: 20_000,
  expect: { timeout: 5_000 },
  workers: 4,
  fullyParallel: true,
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chromium"],
        baseURL: "http://127.0.0.1:28120",
      },
    },
  ],
  webServer: {
    command: "bun e2e/test-server.ts",
    port: 28120,
    reuseExistingServer: true,
  },
});
