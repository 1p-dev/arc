import { defineConfig, devices } from "@playwright/test";

const PORT = Number(process.env.PORT ?? 3248);
// Keep the managed local server independent of machine-specific certificates.
// PLAYWRIGHT_BASE_URL can still target an HTTPS deployment or an existing server.
const BASE_URL = process.env.PLAYWRIGHT_BASE_URL ?? `http://localhost:${PORT}`;

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: 1,
  reporter: process.env.CI ? "github" : "list",
  use: {
    baseURL: BASE_URL,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
    actionTimeout: 10_000,
    navigationTimeout: 30_000,
    // An external deployment or an already-running server may still use
    // a self-signed development certificate.
    ignoreHTTPSErrors: true,
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
      // Mobile-only specs live under mobile-*.spec.ts and are layout
      // assertions pinned to a 430px viewport — they would fail
      // spuriously at desktop dimensions, so skip them here.
      testIgnore: /mobile-.*\.spec\.ts/,
    },
    // Mobile viewport. We base off Pixel 7 (Chromium-based) instead of
    // an iPhone profile (WebKit) so the same `playwright install
    // chromium` step that gates the desktop project covers this one too
    // — installing WebKit costs ~150 MiB and isn't worth it for CSS
    // layout regressions, which is what this project is here to catch.
    // Viewport is pinned to 430x932 so the test browser sees the exact
    // dimensions the operator's iPhone 14 Pro Max screenshots come in
    // at.
    {
      name: "mobile",
      use: {
        ...devices["Pixel 7"],
        viewport: { width: 430, height: 932 },
      },
      // Only run the mobile-*.spec.ts files in this project. The
      // gateway-agnostic desktop smoke (app-shell) and composer specs
      // assert against desktop-shaped layouts.
      testMatch: /mobile-.*\.spec\.ts/,
    },
  ],
  webServer: process.env.PLAYWRIGHT_NO_WEB_SERVER
    ? undefined
    : {
        command: `npm run dev -- --port ${PORT} --strictPort`,
        env: { VITE_NO_HTTPS: "1" },
        url: BASE_URL,
        reuseExistingServer: !process.env.CI,
        timeout: 60_000,
      },
});
