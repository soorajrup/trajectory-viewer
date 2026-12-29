import { defineConfig } from "@playwright/test";

// Set PW_CHANNEL=chrome to use an installed Chrome instead of Playwright's own
// Chromium (which needs `npx playwright install chromium` once).
export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  workers: 1,
  timeout: 60_000,
  reporter: [["list"]],
  use: {
    channel: process.env.PW_CHANNEL || undefined,
    viewport: { width: 1400, height: 900 },
    trace: "retain-on-failure",
  },
});
