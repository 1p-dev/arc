/**
 * The org chart's full page (operator, 2026-11-13: "can we have a full screen mode for the org, or full page with a
 * close at the top right - just put the full page icon on the top right of the org chart nicely, and it'll open up
 * the page full"). Full page sits in the chart card's top right corner and opens the same tree over the whole window,
 * titled with the chart's name, with its close at the top right, centred on its first node with anything under it in the
 * shared `PanViewport`. The close and Escape shut it and focus goes back to Full page. A node pressed in it runs the
 * caller's action over the full page (the gallery opens a small dialog), and closing that comes back to the full page,
 * on that node. On a phone, where the card draws indented
 * lines, the full page is the tree.
 *
 * Gateway-agnostic: the page is the org chart gallery (ui/dev-cards/gallery-org-chart.tsx), the Platform tree, sixteen
 * nodes six levels deep under Morgan. With ORG_CHART_SHOTS_DIR set, the card and the full page are shot there, named by
 * ORG_CHART_SHOTS_TAG. From ui/:
 *
 *   npx playwright test --project=chromium org-chart-full-page.spec.ts
 */
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { boardPoint, middle, scrollOf } from "./pan-viewport";

const GALLERY = "/dev-cards/gallery-org-chart.html?tree=platform&view=box";

async function shoot(target: Locator | Page, name: string): Promise<void> {
  const dir = process.env.ORG_CHART_SHOTS_DIR;
  if (dir) await target.screenshot({ path: path.join(dir, `${name}-${process.env.ORG_CHART_SHOTS_TAG ?? "now"}.png`) });
}

type FullPage = { dialog: Locator; viewport: Locator; node: (id: string) => Locator };

async function openGallery(page: Page): Promise<{ panel: Locator; expand: Locator }> {
  await page.goto(GALLERY);
  const panel = page.locator("[data-org-chart-panel]");
  await expect(panel.locator('[data-org-chart-node="morgan"]')).toContainText("Morgan");
  const expand = panel.getByRole("button", { name: "Full page" });
  await expect(expand).toBeVisible();
  return { panel, expand };
}

async function openFullPage(page: Page, expand: Locator): Promise<FullPage> {
  await expand.click();
  const dialog = page.getByRole("dialog", { name: "Platform", exact: true });
  await expect(dialog).toBeVisible();
  // Settled once it has grown to the whole window.
  const size = page.viewportSize();
  await expect.poll(async () => (await dialog.boundingBox())?.width).toBe(size?.width);
  const viewport = dialog.locator('[data-org-chart="tree"]');
  return { dialog, viewport, node: (id: string) => viewport.locator(`[data-org-chart-node="${id}"]`) };
}

async function expectCentredOnMorgan({ viewport, node }: FullPage): Promise<void> {
  const frame = middle(await viewport.boundingBox());
  const manager = middle(await node("morgan").boundingBox());
  expect(Math.abs(manager.x - frame.x), "Morgan, the first node with anything under it, is in the middle across").toBeLessThanOrEqual(2);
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
    await shoot(panel, "org-chart-card");

    const full = await openFullPage(page, expand);
    expect(await full.dialog.boundingBox(), "the whole window").toEqual({ x: 0, y: 0, width: 1440, height: 900 });
    const close = full.dialog.getByRole("button", { name: "Close" });
    const at = await close.boundingBox();
    if (!at) throw new Error("no close on screen");
    expect(Math.abs(1440 - (at.x + at.width) - 12), "the close 12px in from the right").toBeLessThanOrEqual(1);
    expect(at.y, "and at the top").toBeLessThanOrEqual(12);
    await expect(full.node("wren")).toBeAttached();
    await expectCentredOnMorgan(full);
    await shoot(page, "org-chart-full-page-desktop");

    await close.click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(expand, "focus is back on Full page after the close").toBeFocused();

    await openFullPage(page, expand);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(expand, "focus is back on Full page after Escape").toBeFocused();
    // The gallery's own chart is still there, as it was.
    await expect(panel.locator('[data-org-chart="tree"] [data-org-chart-node="wren"]')).toBeAttached();
  });
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("the full page is the tree, pans by a drag and the wheel, and a node's dialog opens over it and comes back to it", async ({ page }) => {
    const { panel, expand } = await openGallery(page);
    await expect(panel.locator('[data-org-chart="lines"]'), "the card draws indented lines").toBeVisible();
    const full = await openFullPage(page, expand);
    const { dialog, viewport, node } = full;
    const scroll = await scrollOf(viewport);
    expect(scroll.rangeX, "the tree is wider than a phone").toBeGreaterThan(200);
    await expectCentredOnMorgan(full);
    await shoot(page, "org-chart-full-page-390");

    // A drag between the nodes pans it under the pointer.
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
    await expect(page.locator("[data-gallery-opened]"), "a drag opens nothing").toHaveCount(0);

    // The wheel moves the chart inside the full page, which stays put.
    const frame = middle(await viewport.boundingBox());
    const x = async () => middle(await node("birch").boundingBox()).x;
    const resting = await x();
    await page.mouse.move(frame.x, frame.y);
    await page.mouse.wheel(160, 0);
    await expect.poll(x, { message: "the chart moved left inside the full page" }).toBeLessThan(resting - 60);
    expect((await dialog.boundingBox())?.x, "the full page did not move").toBe(0);

    // A node pressed after the pan runs the caller's action over the full page; closing that comes back to the node.
    await node("bramble").click();
    const sheet = page.locator('[data-gallery-opened="bramble"]');
    await expect(sheet).toBeVisible();
    await expect(sheet).toContainText("Bramble");
    await expect(page.locator("[data-org-chart-full-page]"), "the full page stays open under the dialog").toBeVisible();
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await expect(node("bramble"), "focus is back on the node in the full page").toBeFocused();
    // The keyboard put focus back, so the node name popup shows; Escape closes that first, then the full page.
    await expect(page.getByRole("tooltip")).toContainText("Bramble");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await expect(dialog).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(expand, "focus is back on Full page").toBeFocused();
  });
});
