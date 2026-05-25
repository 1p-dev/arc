import { defineConfig, devices } from "@playwright/test";

const PORT = Number(process.env.PORT ?? 3248);
// Vite's dev server is HTTPS by default (self-signed cert under
// `~/.vite-plugin-mkcert/` or similar). Default to https so the
// webServer health check + the test `page.goto` both hit the right
// scheme. The PLAYWRIGHT_BASE_URL env var still lets CI point at a
// staging deploy, prod, or an http preview build.
const BASE_URL = process.env.PLAYWRIGHT_BASE_URL ?? `https://localhost:${PORT}`;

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
    // Accept self-signed Vite dev certs. Production runs against a
    // real cert anyway, and CI staging deploys do too — this only
    // matters for the local-dev path.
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
        command: "npm run dev",
        url: BASE_URL,
        reuseExistingServer: !process.env.CI,
        timeout: 60_000,
      },
});
