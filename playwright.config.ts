import { defineConfig, devices } from "@playwright/test";
import { APP_ENV, APP_URL, SUPABASE_URL } from "./e2e/stack/config.ts";

/** Needs the test stack: `npm run e2e:stack`, then `npm run e2e`. See e2e/README.md. */
export default defineConfig({
  testDir: "e2e",
  outputDir: "e2e/.results",
  timeout: 120_000,
  expect: { timeout: 15_000 },
  // One database, and the money path is a sequence. Hidden flakiness is a bug: no retries.
  workers: 1,
  retries: 0,
  forbidOnly: Boolean(process.env.CI),
  reporter: [["list"], ["html", { open: "never", outputFolder: "e2e/.report" }]],
  use: {
    ...devices["Desktop Chrome"],
    baseURL: APP_URL,
    locale: "uk-UA",
    timezoneId: "Europe/Kyiv",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: [
    {
      command: "node e2e/stack/gateway.ts",
      url: `${SUPABASE_URL}/health`,
      reuseExistingServer: true,
    },
    {
      // The production build, because that is what owners get.
      command: "npm run build && npx vite preview --host 127.0.0.1 --port 4173 --strictPort",
      url: `${APP_URL}/login`,
      env: APP_ENV,
      timeout: 240_000,
      reuseExistingServer: Boolean(process.env.E2E_REUSE_APP),
    },
  ],
});
