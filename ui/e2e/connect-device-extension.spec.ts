/**
 * Visual check of the browser extension approval card and the "Sidekick is signing in" card
 * in ConnectDevice at 1280x800 light and 390x844 dark.
 */
import { mkdir } from "node:fs/promises";
import path, { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";

const here = dirname(fileURLToPath(import.meta.url));
const SHOT_DIR =
  process.env.CONNECT_DEVICE_SHOT_DIR ?? path.join(here, "..", "test-results", "connect-device-extension");

const VIEWPORTS = [
  { name: "desktop-light", width: 1280, height: 800, theme: "light" },
  { name: "phone-dark", width: 390, height: 844, theme: "dark" },
] as const;

async function waitForReady(page: Page): Promise<void> {
  await page.waitForSelector('body[data-gallery-ready="true"]', { timeout: 15_000 });
  await page.evaluate(() => document.fonts.ready);
}

for (const vp of VIEWPORTS) {
  test(`ConnectDevice extension cards (${vp.name})`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));

    await mkdir(SHOT_DIR, { recursive: true });
    await page.setViewportSize({ width: vp.width, height: vp.height });

    // 1. Browser extension approval card
    await page.goto(`/dev-cards/gallery-connect-device.html?view=approve&theme=${vp.theme}`);
    await waitForReady(page);
    await expect(page.getByRole("heading", { name: "Connect Sidekick in Chrome on Linux?" })).toBeVisible({
      timeout: 15_000,
    });
    await expect(
      page.getByText(
        "This lets agents on this instance reach this browser, under the access you choose in Sidekick. Approve only if you just started this in Sidekick yourself. If someone sent you here, choose Cancel. Never send anyone the address of this page.",
      ),
    ).toBeVisible();
    await page.screenshot({ path: path.join(SHOT_DIR, `1-extension-approve-${vp.name}.png`) });

    // 2. "Sidekick is signing in" card
    await page.goto(`/dev-cards/gallery-connect-device.html?view=signed-in&theme=${vp.theme}`);
    await waitForReady(page);
    await expect(page.getByRole("heading", { name: "Sidekick is signing in" })).toBeVisible({
      timeout: 15_000,
    });
    await expect(
      page.getByText(
        "You can close this tab. If Sidekick does not come back, open its panel and sign in again. Never send anyone the address of this page.",
      ),
    ).toBeVisible();
    await page.screenshot({ path: path.join(SHOT_DIR, `2-sidekick-signing-in-${vp.name}.png`) });

    expect(errors).toEqual([]);
  });
}
