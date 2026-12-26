/**
 * Visual and interaction check for the relay box chat picker (`OutsideRelayTargetsSection`)
 * over neutral sample data at 1280x800 light and 390x844 dark.
 *
 * Saves pictures under `ui/test-results/relay-box-chat-picker/`:
 * - 1-chats-and-deleted-{desktop-light,phone-dark}.png
 * - 2-search-typed-{desktop-light,phone-dark}.png
 * - 3-nothing-matches-{desktop-light,phone-dark}.png
 */
import { mkdir } from "node:fs/promises";
import path, { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";

const here = dirname(fileURLToPath(import.meta.url));
const SHOT_DIR =
  process.env.RELAY_PICKER_SHOT_DIR ?? path.join(here, "..", "test-results", "relay-box-chat-picker");

const VIEWPORTS = [
  { name: "desktop-light", width: 1280, height: 800, theme: "light" },
  { name: "phone-dark", width: 390, height: 844, theme: "dark" },
] as const;

async function waitForReady(page: Page): Promise<void> {
  await page.waitForSelector('body[data-gallery-ready="true"]', { timeout: 15_000 });
  await page.evaluate(() => document.fonts.ready);
}

for (const vp of VIEWPORTS) {
  test(`relay box chat picker (${vp.name})`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));

    await mkdir(SHOT_DIR, { recursive: true });
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.goto(`/dev-cards/gallery-relay-box-chat-picker.html?theme=${vp.theme}`);
    await waitForReady(page);

    const section = page.getByTestId("agent-outside-relay-targets");
    await expect(section.getByText("Delivery times this week")).toBeVisible({ timeout: 15_000 });
    await expect(section.getByText("Refund for a damaged parcel")).toBeVisible();
    await expect(section.getByText("Deleted chat")).toBeVisible();
    await expect(section.getByText("Bookkeeping")).toBeVisible();

    await page.screenshot({ path: path.join(SHOT_DIR, `1-chats-and-deleted-${vp.name}.png`) });

    // Open picker and type "report" to show duplicate titles distinguished by agent & time.
    await section.getByRole("button", { name: "Add chat" }).click();
    const searchInput = page.getByLabel("Search: Add helper chat");
    await expect(searchInput).toBeVisible();
    await searchInput.fill("report");

    const listbox = page.getByRole("listbox", { name: "Add helper chat" });
    await expect(listbox.getByText("Weekly sales report")).toHaveCount(2);
    await expect(listbox.getByText("Stock report for the shop")).toBeVisible();

    await page.screenshot({ path: path.join(SHOT_DIR, `2-search-typed-${vp.name}.png`) });

    // Type "holiday" to verify the empty state.
    await searchInput.fill("holiday");
    await expect(
      listbox.getByText("No helper chats found. Your own chats can't be added."),
    ).toBeVisible();

    await page.screenshot({ path: path.join(SHOT_DIR, `3-nothing-matches-${vp.name}.png`) });

    expect(errors).toEqual([]);
  });
}
