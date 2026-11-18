/**
 * Two admin rows a live check found uneven (2026-11-13), measured in a real browser.
 *
 * - Embedding Models: the two Test buttons of a row stay level whatever the result line under one of them does. Each
 *   card and its footer were one flex column, so a result line under one button made that cell taller, the grid row
 *   grew, and the neighbouring card stretched and pushed its own button 24px down.
 * - Providers: a Cooling pill stays on one line, as tall as the pills beside it, and the week bars stay in one
 *   column. Its slot was a fixed 7.5rem, which broke "Cooling 2h 44m" onto two lines spilling out of the 28px pill.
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
      // The result line is cut short inside its own card's width, never run on under the neighbour.
      const line = await box(result);
      expect(line.x + line.width, "the result line stays inside its card's width").toBeLessThanOrEqual(cardBoxes[0].x + cardBoxes[0].width + 1);
      expect(errors).toEqual([]);
    });
  }
});

test.describe("Providers", () => {
  test("each Cooling pill is one line, as tall as the pills beside it, with the week bars in one column", async ({ page }) => {
    const errors = collectErrors(page);
    await page.goto(`${GALLERY}?page=providers`);
    // The pills say why and when in their title, in plain words, ending "Routing is skipping this account.".
    const pills = page.locator('span[title$="Routing is skipping this account."]');
    await expect(pills).toHaveCount(3, { timeout: 15_000 });
    await expect(pills.filter({ hasText: "Cooling 3d" })).toHaveCount(1);
    const bars = page.getByRole("meter");
    await expect(bars).toHaveCount(4);
    await shoot(page.locator("[data-gallery-page]"), "providers-cooling-pills");

    const pillBoxes = await Promise.all((await pills.all()).map(box));
    const labelBoxes = await Promise.all((await pills.all()).map((pill) => box(pill.locator("span"))));
    const shortest = Math.min(...labelBoxes.map((label) => label.height));
    for (const [index, pill] of pillBoxes.entries()) {
      const text = await pills.nth(index).innerText();
      expect(pill.height, `"${text}" is as tall as the other pills`).toBe(pillBoxes[0].height);
      expect(labelBoxes[index].height, `"${text}" is on one line`).toBe(shortest);
      expect(labelBoxes[index].y, `"${text}" stays inside its pill`).toBeGreaterThanOrEqual(pill.y);
      expect(labelBoxes[index].y + labelBoxes[index].height, `"${text}" stays inside its pill`).toBeLessThanOrEqual(pill.y + pill.height);
      // Clear of its row's week bar.
      const bar = await box(pills.nth(index).locator("xpath=../..").getByRole("meter"));
      expect(pill.x + pill.width, `"${text}" stands clear of the week bar`).toBeLessThanOrEqual(bar.x - 4);
    }
    const barBoxes = await Promise.all((await bars.all()).map(box));
    for (const bar of barBoxes) expect(bar.x, "the week bars stand in one column").toBe(barBoxes[0].x);
    expect(errors).toEqual([]);
  });
});
