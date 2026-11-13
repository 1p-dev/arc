/**
 * The team chart's full page (operator, 2026-11-13: "can we have a full screen mode for the org, or full page with a
 * close at the top right - just put the full page icon on the top right of the org chart nicely, and it'll open up
 * the page full"). Full page sits in the chart card's top right corner and opens the same tree over the whole window,
 * titled with the team's name, with its close at the top right, centred on the manager in the shared `PanViewport`.
 * The close and Escape shut it and focus goes back to Full page. A member pressed in it opens its sheet over the full
 * page, and closing the sheet comes back to the full page, on that member. On a phone, where the card draws indented
 * lines, the full page is the tree.
 *
 * Gateway-agnostic: the page is the teams gallery (ui/dev-cards/gallery-teams.tsx) at `?team=platform`, the real team
 * page of Platform, sixteen members six levels deep under Morgan, its manager. With TEAMS_SHOTS_DIR set, the card and
 * the full page are shot there, named by TEAMS_SHOTS_TAG. From ui/:
 *
 *   npx playwright test --project=chromium team-chart-full-page.spec.ts
 */
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { boardPoint, middle, scrollOf } from "./pan-viewport";

const GALLERY = "/dev-cards/gallery-teams.html?team=platform";

async function shoot(target: Locator | Page, name: string): Promise<void> {
  const dir = process.env.TEAMS_SHOTS_DIR;
  if (dir) await target.screenshot({ path: path.join(dir, `${name}-${process.env.TEAMS_SHOTS_TAG ?? "now"}.png`) });
}

type FullPage = { dialog: Locator; viewport: Locator; node: (id: string) => Locator };

async function openGallery(page: Page): Promise<{ panel: Locator; expand: Locator }> {
  await page.goto(GALLERY);
  const panel = page.locator("[data-team-chart-panel]");
  await expect(panel.locator('[data-team-chart-node="morgan"]')).toContainText("Morgan");
  const expand = panel.getByRole("button", { name: "Full page" });
  await expect(expand).toBeVisible();
  return { panel, expand };
}

async function openFullPage(page: Page, expand: Locator): Promise<FullPage> {
  await expand.click();
  const dialog = page.getByRole("dialog", { name: "Platform" });
  await expect(dialog).toBeVisible();
  // Settled once it has grown to the whole window.
  const size = page.viewportSize();
  await expect.poll(async () => (await dialog.boundingBox())?.width).toBe(size?.width);
  const viewport = dialog.locator('[data-team-chart="tree"]');
  return { dialog, viewport, node: (id: string) => viewport.locator(`[data-team-chart-node="${id}"]`) };
}

async function expectCentredOnMorgan({ viewport, node }: FullPage): Promise<void> {
  const frame = middle(await viewport.boundingBox());
  const manager = middle(await node("morgan").boundingBox());
  expect(Math.abs(manager.x - frame.x), "Morgan, the manager, is in the middle across").toBeLessThanOrEqual(2);
}

test.describe("on a desktop", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("Full page in the card's corner opens the chart over the whole window, and the close and Escape give focus back", async ({ page }) => {
    const { panel, expand } = await openGallery(page);
    const card = await panel.boundingBox();
    const corner = await expand.boundingBox();
    if (!card || !corner) throw new Error("no card or button on screen");
    expect(Math.abs(card.x + card.width - (corner.x + corner.width) - 8), "8px in from the card's right").toBeLessThanOrEqual(1);
    expect(Math.abs(corner.y - card.y - 8), "8px down from the card's top").toBeLessThanOrEqual(1);
    await expect(expand).toHaveAttribute("title", "Full page");
    await shoot(panel, "team-chart-card");

    const full = await openFullPage(page, expand);
    expect(await full.dialog.boundingBox(), "the whole window").toEqual({ x: 0, y: 0, width: 1440, height: 900 });
    const close = full.dialog.getByRole("button", { name: "Close" });
    const at = await close.boundingBox();
    if (!at) throw new Error("no close on screen");
    expect(Math.abs(1440 - (at.x + at.width) - 12), "the close 12px in from the right").toBeLessThanOrEqual(1);
    expect(at.y, "and at the top").toBeLessThanOrEqual(12);
    await expect(full.node("wren")).toBeAttached();
    await expectCentredOnMorgan(full);
    await shoot(page, "team-chart-full-page-desktop");

    await close.click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(expand, "focus is back on Full page after the close").toBeFocused();

    await openFullPage(page, expand);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(expand, "focus is back on Full page after Escape").toBeFocused();
    // The page's own chart is still there, as it was.
    await expect(panel.locator('[data-team-chart="tree"] [data-team-chart-node="wren"]')).toBeAttached();
  });
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("the full page is the tree, pans by a drag and the wheel, and a member's sheet opens over it and comes back to it", async ({ page }) => {
    const { panel, expand } = await openGallery(page);
    await expect(panel.locator('[data-team-chart="lines"]'), "the card draws indented lines").toBeVisible();
    const full = await openFullPage(page, expand);
    const { dialog, viewport, node } = full;
    const scroll = await scrollOf(viewport);
    expect(scroll.rangeX, "the tree is wider than a phone").toBeGreaterThan(200);
    await expectCentredOnMorgan(full);
    await shoot(page, "team-chart-full-page-390");

    // A drag between the members pans it under the pointer.
    const before = middle(await node("birch").boundingBox());
    const start = await boardPoint(viewport);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x + 60, start.y + 10, { steps: 4 });
    await page.mouse.move(start.x + 120, start.y, { steps: 4 });
    await page.mouse.up();
    const dragged = middle(await node("birch").boundingBox());
    expect(Math.abs(dragged.x - before.x - 120), "the chart followed the pointer 120px right").toBeLessThanOrEqual(2);
    expect(Math.abs(dragged.y - before.y), "and came back level with it").toBeLessThanOrEqual(2);
    await expect(page.getByRole("dialog", { name: "Edit member" }), "a drag opens no sheet").toHaveCount(0);

    // The wheel moves the chart inside the full page, which stays put.
    const frame = middle(await viewport.boundingBox());
    const x = async () => middle(await node("birch").boundingBox()).x;
    const resting = await x();
    await page.mouse.move(frame.x, frame.y);
    await page.mouse.wheel(160, 0);
    await expect.poll(x, { message: "the chart moved left inside the full page" }).toBeLessThan(resting - 60);
    expect((await dialog.boundingBox())?.x, "the full page did not move").toBe(0);

    // A member pressed after the pan opens its sheet over the full page; closing the sheet comes back to that member.
    await node("bramble").click();
    const sheet = page.getByRole("dialog", { name: "Edit member" });
    await expect(sheet).toBeVisible();
    await expect(sheet).toContainText("Bramble");
    await expect(page.locator("[data-team-chart-full-page]"), "the full page stays open under the sheet").toBeVisible();
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await expect(node("bramble"), "focus is back on the member in the full page").toBeFocused();
    // The keyboard put focus back, so the member's name popup shows; Escape closes that first, then the full page.
    await expect(page.getByRole("tooltip")).toContainText("Bramble");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await expect(dialog).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(expand, "focus is back on Full page").toBeFocused();
  });
});
