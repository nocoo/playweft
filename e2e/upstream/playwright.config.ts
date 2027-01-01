import { defineConfig, devices } from "../../packages/playweft/src/index.ts";

export default defineConfig({
  testDir: ".",
  timeout: 15_000,
  expect: { timeout: 3_000 },
  fullyParallel: true,
  workers: 4,
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chromium"] },
    },
  ],
});
