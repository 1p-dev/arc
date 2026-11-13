/**
 * Admin rows a live check found uneven (2026-11-13), measured in a real browser.
 *
 * - Embedding Models: the two Test buttons of a row stay level whatever the result line under one of them does. Each
 *   card and its footer were one flex column, so a result line under one button made that cell taller, the grid row
 *   grew, and the neighbouring card stretched and pushed its own button 24px down.
 *
 * Gateway-agnostic: the page is the admin rows gallery (ui/dev-cards/gallery-admin-rows.tsx). With TEAMS_SHOTS_DIR
 * set, each surface is shot there, named by TEAMS_SHOTS_TAG. From ui/:
 *
 *   npx playwright test --project=chromium admin-rows.spec.ts
 */
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";

const GALLERY = "/dev-cards/gallery-admin-rows.html";

async function shoot(target: Locator, name: string): Promise<void> {
  const dir = process.env.TEAMS_SHOTS_DIR;
  if (dir) await target.screenshot({ path: path.join(dir, `${name}-${process.env.TEAMS_SHOTS_TAG ?? "now"}.png`) });
}

async function box(locator: Locator): Promise<{ x: number; y: number; width: number; height: number }> {
  const found = await locator.boundingBox();
  expect(found, "on screen").not.toBeNull();
  return found!;
}

/** Every uncaught error the page throws, so a failure says why. */
function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  return errors;
}

test.describe("Embedding Models", () => {
  const testButton = (page: Page, model: string) => page.getByRole("button", { name: new RegExp(`^Test ${model},`) });

  for (const { row, press, other, name } of [
    { row: "OpenAI", press: "Text Embedding 3 Small", other: "Text Embedding 3 Large", name: "embedding-openai-row" },
    { row: "Gemini", press: "Gemini Embedding 2", other: "Gemini Embedding", name: "embedding-gemini-row" },
  ]) {
    test(`the ${row} row's Test buttons stay level when ${press} shows its result`, async ({ page }) => {
      const errors = collectErrors(page);
      await page.goto(`${GALLERY}?page=embedding`);
      const pressed = testButton(page, press);
      const neighbour = testButton(page, other);
      await expect(pressed).toBeVisible({ timeout: 15_000 });
      await expect(neighbour).toBeVisible();
      const group = page.getByRole("region", { name: row, exact: true });

      const before = [await box(pressed), await box(neighbour)];
      expect(before[0].y, "level before a test").toBe(before[1].y);

      await pressed.click();
      const result = group.locator('[data-model-test="ok"]');
      await expect(result).toHaveCount(1);
      await expect(result).toContainText("dimensions");
      await shoot(group, name);

      const after = [await box(pressed), await box(neighbour)];
      expect(after[1].y, "the neighbour's button stays level with the pressed one").toBe(after[0].y);
      expect(after[1].height, "one height").toBe(after[0].height);
      // The cards of the row keep one height too: neither stretches over the other's result.
      const cards = [page.getByRole("button", { name: `${press}, ${row}`, exact: true }), page.getByRole("button", { name: `${other}, ${row}`, exact: true })];
      const cardBoxes = [await box(cards[0]), await box(cards[1])];
      expect(cardBoxes[1].height, "the row's cards keep one height").toBe(cardBoxes[0].height);
      expect(errors).toEqual([]);
    });
  }
});
