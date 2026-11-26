/**
 * A link straight to one setting of the Chat settings modal (A-1126-39, Frank 26 Nov 2026: "the modal should be able to
 * be targeted to start on that setting tab/item - the modal in general needs that functionality"):
 * `?settings=<section>/<page>/<item>` opens the page, brings the setting into view and marks it for a moment. The end-of-
 * chat notices link to `?settings=compaction/settings/idle` this way. On the chat settings gallery (the real chat bar
 * and modal over a fake gateway). With TEAMS_SHOTS_DIR set, each case is shot. From ui/:
 *
 *   npx playwright test --project=chromium chat-settings-item-link.spec.ts
 */
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

const GALLERY = "/dev-cards/gallery-chat-settings.html";

async function shoot(page: Page, name: string): Promise<void> {
  const dir = process.env.TEAMS_SHOTS_DIR;
  if (dir) await page.screenshot({ path: path.join(dir, `${name}-${process.env.TEAMS_SHOTS_TAG ?? "now"}.png`) });
}

for (const [name, viewport] of [
  ["desktop", { width: 1280, height: 720 }],
  ["phone", { width: 390, height: 844 }],
] as const) {
  test(`a link to the idle setting opens Compaction's settings with that row in view and marked (${name})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto(`${GALLERY}?settings=compaction/settings/idle`);
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    const idle = dialog.locator('[data-settings-item="idle"]');
    await expect(idle).toBeVisible();
    await expect(idle).toHaveAttribute("data-settings-item-target", "");
    await expect(idle).toBeInViewport();
    await expect(dialog.locator('[data-settings-item="trigger"]')).not.toHaveAttribute("data-settings-item-target", "");
    await shoot(page, `chat-settings-item-idle-${name}`);
    // The mark is for a moment: the row is left as it was.
    await expect(idle).not.toHaveAttribute("data-settings-item-target", "", { timeout: 6000 });
  });
}

test("an address with no setting opens the page as before, and an unknown setting marks nothing", async ({ page }) => {
  await page.goto(`${GALLERY}?settings=compaction/settings`);
  await expect(page.getByRole("dialog").locator('[data-settings-item="idle"]')).toBeVisible();
  await expect(page.locator("[data-settings-item-target]")).toHaveCount(0);
  await page.goto(`${GALLERY}?settings=compaction/settings/nothing-here`);
  await expect(page.getByRole("dialog").locator('[data-settings-item="idle"]')).toBeVisible();
  await expect(page.locator("[data-settings-item-target]")).toHaveCount(0);
});
