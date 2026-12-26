/**
 * Dragging on the Accounts page, proved with a real pointer in a real browser. The accounts are one flat list in the
 * order they are tried: a row held over another shows ONE drop line, on the edge it would land at, and lands there
 * when released, between two accounts of one provider too.
 *
 * Gateway-agnostic: the page is the Accounts gallery with several Claude sign-ins followed by lone rows
 * (ui/dev-cards/gallery-accounts-groups.tsx). With TEAMS_SHOTS_DIR set, the mid-drag frames are shot there as
 * drag-accounts-*.png. From ui/:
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
  // The line over the list about what can bill loads after the rows and moves them down, and a press aimed at a grip
  // before that lands somewhere else. It is found by its mark, not its words.
  await expect(page.locator('[data-bill-line="bills"]')).toBeVisible();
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

test.describe("dragging an account", () => {
  test("a row dragged up between two accounts of another provider shows its line there, and lands there", async ({ page }) => {
    await open(page);
    expect(await order(page)).toEqual(["anthropic:d1", "anthropic:d2", "anthropic:d3", "openai-codex:sent", "xai:me", "xai:default", "openai:g1"]);

    await dragTo(page, "openai:g1", await inRow(page, "anthropic:d2", 0.25));
    await expect.poll(() => dropLines(page)).toEqual([{ row: "anthropic:d2", edge: "before" }]);
    await shoot(page, "drag-accounts-up");

    await page.mouse.up();
    await expect
      .poll(() => order(page))
      .toEqual(["anthropic:d1", "openai:g1", "anthropic:d2", "anthropic:d3", "openai-codex:sent", "xai:me", "xai:default"]);
    await expect.poll(() => dropLines(page)).toEqual([]);
  });

  test("a row dragged down one place shows its line above the row that follows, and lands there", async ({ page }) => {
    await open(page);

    await dragTo(page, "anthropic:d1", await inRow(page, "anthropic:d3", 0.25));
    await expect.poll(() => dropLines(page)).toEqual([{ row: "anthropic:d3", edge: "before" }]);
    await shoot(page, "drag-accounts-down");

    await page.mouse.up();
    await expect
      .poll(() => order(page))
      .toEqual(["anthropic:d2", "anthropic:d1", "anthropic:d3", "openai-codex:sent", "xai:me", "xai:default", "openai:g1"]);
  });
});
