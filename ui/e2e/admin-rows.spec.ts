/**
 * Two admin rows a live check found uneven (2026-11-13), measured in a real browser.
 *
 * - Embedding Models: a Test button stays where it is when its result arrives. The page was a grid of cards, each
 *   with its Test button under it, and a result line under one button made the grid row taller and pushed the
 *   neighbouring card's button 24px down. Since f2ad7a0b0f and d6e875e4ac (14 Nov) the page is a kind's routing list:
 *   Test sits in each row's own controls, in one column down the right, and its answer goes on the row's status line
 *   under the name. So the row pressed grows by that line, and nothing else about any row may change: every Test
 *   button keeps its column, its size and its place in its own row, and the result stays inside its own row.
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
  const testButton = (row: Locator) => row.locator("button[data-model-test]");
  const rowOf = (page: Page, model: string) =>
    page.locator("[data-routing-row]").filter({ has: page.getByRole("button", { name: new RegExp(`^Test ${model},`) }) });
  /** A row's Test button as its row holds it: where it stands from the row's left and top, and its size. */
  async function placeOf(row: Locator) {
    const [frame, button] = [await box(row), await box(testButton(row))];
    return { left: button.x - frame.x, top: button.y - frame.y, width: button.width, height: button.height };
  }

  for (const { press, other, name } of [
    { press: "Text Embedding 3 Small", other: "Text Embedding 3 Large", name: "embedding-openai-row" },
    { press: "Gemini Embedding 2", other: "Gemini Embedding", name: "embedding-gemini-row" },
  ]) {
    test(`pressing Test on ${press} answers on its own row and leaves every Test button where it was`, async ({ page }) => {
      const errors = collectErrors(page);
      await page.goto(`${GALLERY}?page=embedding`);
      const buttons = page.locator("button[data-model-test]");
      await expect(buttons).toHaveCount(5, { timeout: 15_000 });
      const pressedRow = rowOf(page, press);
      const neighbourRow = rowOf(page, other);

      const column = await Promise.all((await buttons.all()).map(box));
      expect(new Set(column.map((button) => button.x)).size, "the Test buttons stand in one column").toBe(1);
      expect(new Set(column.map((button) => button.height)).size, "and share one height").toBe(1);
      const before = [await placeOf(pressedRow), await placeOf(neighbourRow)];

      await testButton(pressedRow).click();
      const result = pressedRow.locator('[data-model-test-result="ok"]');
      await expect(result).toHaveCount(1);
      await expect(result).toContainText("dimensions");
      await expect(page.locator("[data-model-test-result]"), "no other row answers").toHaveCount(1);
      await shoot(pressedRow, name);

      // Nothing about a button moves in its row: the answer is a line under the name, not a shove on the controls.
      expect(await placeOf(pressedRow), "the pressed row's button stays in its place").toEqual(before[0]);
      expect(await placeOf(neighbourRow), "the neighbouring row's button stays in its place").toEqual(before[1]);
      const after = await Promise.all((await buttons.all()).map(box));
      expect(new Set(after.map((button) => button.x)).size, "still one column").toBe(1);
      // The line is cut short inside its own row, never run on past it.
      const [frame, line] = [await box(pressedRow), await box(result)];
      expect(line.x, "the result starts inside its row").toBeGreaterThanOrEqual(frame.x);
      expect(line.x + line.width, "and ends inside it").toBeLessThanOrEqual(frame.x + frame.width + 1);
      expect(line.y + line.height, "and sits above its row's lower edge").toBeLessThanOrEqual(frame.y + frame.height + 1);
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
