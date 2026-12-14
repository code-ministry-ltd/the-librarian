import { defineConfig, devices } from "@playwright/test";

// Very thin primary-flow browser smoke suite (per docs/engineering/testing.md).
// Boots a real in-process `@the-librarian/server-node` serving the built `dist-app/`
// inside the test fixture so no separate external web server or mocks are needed.
export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: /.*\.spec\.ts/,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,
  reporter: process.env.CI ? "github" : "list",
  timeout: 30_000,
  expect: { timeout: 10_000 },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
