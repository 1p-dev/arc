/**
 * Dragging on the Accounts page when it has a group (2026-11-14, Frank: "when dragging over a group an item should not
 * look like it can appear in the group"), proved with a real pointer in a real browser.
 *
 * - A row from outside a group, dragged over the middle of the Claude group (D1, D2, D3), shows ONE drop line, and it
 *   is on the group's edge (above D1, or below D3, which is above the row that follows), never between its rows. It
 *   lands there when released.
 * - A member of the group, dragged inside it, shows the line between the group's rows and lands there.
 *
 * Gateway-agnostic: the page is the Accounts groups gallery (ui/dev-cards/gallery-accounts-groups.tsx). With
 * TEAMS_SHOTS_DIR set, the mid-drag frames are shot there as drag-over-group-*.png. From ui/:
 *
 *   npx playwright test --project=chromium accounts-groups-drag.spec.ts
 */
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

const GALLERY = "/dev-cards/gallery-accounts-groups.html";

const row = (page: Page, id: string) => page.locator(`[data-routing-row="${id}"]`);
const grip = (page: Page, id: string) => page.locator(`[data-routing-grip="${id}"]`);

async function order(page: Page): Promise<string[]> {
  return page.locator("[data-routing-row]").evaluateAll((rows) => rows.map((r) => r.getAttribute("data-routing-row") ?? ""));
}

/** The rows that draw a drop line, with which edge of the row it is on. */
async function dropLines(page: Page): Promise<Array<{ row: string; edge: string }>> {
  return page.locator("[data-drop-line]").evaluateAll((lines) =>
    lines.map((line) => ({
      row: line.closest("[data-routing-row]")?.getAttribute("data-routing-row") ?? "",
      edge: line.getAttribute("data-drop-line") ?? "",
    })),
  );
}

async function shoot(page: Page, name: string): Promise<void> {
  const dir = process.env.TEAMS_SHOTS_DIR;
  if (dir) await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true });
}

async function open(page: Page): Promise<void> {
  await page.goto(GALLERY);
  await expect(row(page, "openai:g1")).toBeVisible({ timeout: 15_000 });
  // Every row's Used for line is in: they load after the rows and move the rows below them, and a press aimed at a
  // grip before they settle lands somewhere else.
  await expect(page.locator('[data-used-for="openai:g1"]')).toBeVisible();
  await expect(page.locator("[data-group-used-for]")).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
}

/** Press the grip of `id` and move to `(x, y)` in steps, as a hand does, without releasing. */
async function dragTo(page: Page, id: string, y: number): Promise<void> {
  const from = await grip(page, id).boundingBox();
  expect(from, "the grip is on screen").not.toBeNull();
  const x = from!.x + from!.width / 2;
  await page.mouse.move(x, from!.y + from!.height / 2);
  await page.mouse.down();
  await page.mouse.move(x, from!.y + from!.height / 2 - 12, { steps: 4 });
  await page.mouse.move(x, y, { steps: 14 });
}

/** A point `fraction` of the way down a row (0 top, 1 bottom). */
async function inRow(page: Page, id: string, fraction: number): Promise<number> {
  const box = await row(page, id).boundingBox();
  expect(box, `${id} is on screen`).not.toBeNull();
  return box!.y + box!.height * fraction;
}

// The whole list on screen: a press below the viewport's edge reaches nothing.
test.use({ viewport: { width: 1280, height: 1100 } });

test.describe("dragging over a group", () => {
  test("a lone row held over the upper half of the group shows its line above the group, and lands there", async ({ page }) => {
    await open(page);
    expect(await order(page)).toEqual(["anthropic:d1", "anthropic:d2", "anthropic:d3", "openai-codex:sent", "xai:me", "xai:default", "openai:g1"]);

    await dragTo(page, "openai:g1", await inRow(page, "anthropic:d2", 0.25));
    await expect.poll(() => dropLines(page)).toHaveLength(1);
    // One line, on the group's top edge: above D1. Never above D2 or D3, which would be between the group's rows.
    expect(await dropLines(page)).toEqual([{ row: "anthropic:d1", edge: "before" }]);
    await shoot(page, "drag-over-group-top");

    await page.mouse.up();
    await expect.poll(() => order(page).then((rows) => rows[0])).toBe("openai:g1");
    expect(await order(page)).toEqual(["openai:g1", "anthropic:d1", "anthropic:d2", "anthropic:d3", "openai-codex:sent", "xai:me", "xai:default"]);
  });

  test("a lone row held over the lower half of the group shows its line below the group, and lands there", async ({ page }) => {
    await open(page);

    await dragTo(page, "openai:g1", await inRow(page, "anthropic:d2", 0.75));
    await expect.poll(() => dropLines(page)).toHaveLength(1);
    // One line, on the group's bottom edge: above the row after the group (SENT), not between D2 and D3.
    expect(await dropLines(page)).toEqual([{ row: "openai-codex:sent", edge: "before" }]);
    await shoot(page, "drag-over-group-bottom");

    await page.mouse.up();
    await expect.poll(() => order(page).then((rows) => rows.indexOf("openai:g1"))).toBe(3);
    expect(await order(page)).toEqual(["anthropic:d1", "anthropic:d2", "anthropic:d3", "openai:g1", "openai-codex:sent", "xai:me", "xai:default"]);
  });

  test("a member of the group moves inside it, with its line between the group's rows", async ({ page }) => {
    await open(page);

    await dragTo(page, "anthropic:d1", await inRow(page, "anthropic:d3", 0.25));
    await expect.poll(() => dropLines(page)).toHaveLength(1);
    // D1 dragged to between D2 and D3: the line is above D3, inside the group.
    expect(await dropLines(page)).toEqual([{ row: "anthropic:d3", edge: "before" }]);
    await shoot(page, "drag-over-group-member");

    await page.mouse.up();
    await expect.poll(() => order(page).then((rows) => rows.slice(0, 3))).toEqual(["anthropic:d2", "anthropic:d1", "anthropic:d3"]);
  });
});

test.describe("the chain between a group's rows", () => {
  test("is centred on the card, with the dotted segment symmetric around it", async ({ page }) => {
    await open(page);
    const card = await page.locator('[role="list"]').first().boundingBox();
    expect(card).not.toBeNull();
    const centre = card!.x + card!.width / 2;
    for (const id of ["anthropic:d2", "anthropic:d3"]) {
      const glyph = await row(page, id).locator("[data-group-link] svg").boundingBox();
      expect(glyph, `${id} draws its chain link`).not.toBeNull();
      // The icon sits at the card's horizontal centre, within a pixel.
      expect(Math.abs(glyph!.x + glyph!.width / 2 - centre)).toBeLessThan(1.5);
      // The dotted segments on either side start the same distance from the card's edges.
      const segments = await row(page, id)
        .locator("[data-group-link] > span")
        .evaluateAll((els) => els.map((el) => el.getBoundingClientRect()).map((r) => ({ left: r.left, right: r.right })));
      expect(segments).toHaveLength(2);
      const insetLeft = segments[0].left - card!.x;
      const insetRight = card!.x + card!.width - segments[1].right;
      expect(Math.abs(insetLeft - insetRight)).toBeLessThan(1.5);
    }
    const dir = process.env.TEAMS_SHOTS_DIR;
    if (dir) await page.locator('[role="list"]').first().screenshot({ path: path.join(dir, "chain-centred.png") });
  });

  test("stays out of a row while it is lifted, and is back between the rows after the drop", async ({ page }) => {
    await open(page);
    expect(await page.locator("[data-group-link]").count()).toBe(2);

    await dragTo(page, "anthropic:d2", await inRow(page, "anthropic:d2", 0.5) + 40);
    await expect.poll(() => page.locator('[data-routing-row="anthropic:d2"]').evaluate((el) => el.className.includes("pointer-events-none"))).toBe(true);
    // The lifted row's preview carries no divider or chain link; the gap below it keeps its own.
    expect(await row(page, "anthropic:d2").locator("[data-group-link]").count()).toBe(0);
    expect(await row(page, "anthropic:d3").locator("[data-group-link]").count()).toBe(1);
    await shoot(page, "chain-drag");

    await page.mouse.up();
    await expect.poll(() => page.locator("[data-group-link]").count()).toBe(2);
    expect(await row(page, "anthropic:d2").locator("[data-group-link]").count()).toBe(1);
  });
});

test.describe("the rename pencil", () => {
  test("shows when the pointer is anywhere on the row, not only over the name", async ({ page }) => {
    await open(page);
    const pencil = row(page, "anthropic:d1").locator("[data-rename-account] svg");
    const opacity = () => pencil.evaluate((el) => Number(getComputedStyle(el).opacity));
    await page.mouse.move(5, 5);
    await expect.poll(opacity).toBe(0);
    // The pointer on the row, well away from the name and its pencil.
    const box = await row(page, "anthropic:d1").boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width * 0.62, box!.y + box!.height - 10);
    await expect.poll(opacity).toBe(1);
    await shoot(page, "pencil-hover");
    const title = await row(page, "anthropic:d1").locator("[data-rename-account]").boundingBox();
    expect(title!.height).toBeGreaterThanOrEqual(31);
    // The target is the name and its pencil only: it ends at the pencil, not across the row.
    const name = await row(page, "anthropic:d1").locator("[data-rename-account] > span").boundingBox();
    expect(title!.width).toBeLessThan(name!.width + 40);
    // A click just right of the pencil does not start the rename: it opens the account, like the rest of the row.
    await page.mouse.click(title!.x + title!.width + 10, title!.y + title!.height / 2);
    await expect(page.locator("[data-provider-detail]")).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Connection name" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.locator("[data-provider-detail]")).toHaveCount(0);
    // A click on the name starts it.
    await page.mouse.click(name!.x + name!.width / 2, name!.y + name!.height / 2);
    await expect(page.getByRole("textbox", { name: "Connection name" })).toBeVisible();
  });
});
