/**
 * An org chart larger than its box moves inside it, as the chat's agent map does (operator, 2026-11-13: make the map's
 * scrolling viewport a component "and use it in the team summary org chart too"; the chart is now a component of its
 * own, fed a tree, for an arc's divisions; Frank, 17 November: "resizable" means dragged to bring things into view). It
 * fills the box it is given, opens centred on its first top-row node with anything under it, a drag on the space
 * between the nodes pans it, the wheel zooms it inside the box rather than scrolling the page, and a node pressed after
 * a pan is still pressed: a pan never swallows a click.
 *
 * Gateway-agnostic: the page is the org chart gallery (ui/dev-cards/gallery-org-chart.tsx), the Platform tree, sixteen
 * nodes six levels deep under Morgan, in the 22rem by 28rem box, at 1440 by 900. With ORG_CHART_SHOTS_DIR set, the box
 * is shot there as it opens, named by ORG_CHART_SHOTS_TAG. From ui/:
 *
 *   npx playwright test --project=chromium org-chart-pan.spec.ts
 */
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { boardPoint, middle, pictureBox, scrollOf } from "./pan-viewport";

const GALLERY = "/dev-cards/gallery-org-chart.html?tree=platform&view=box";

test.use({ viewport: { width: 1440, height: 900 } });

async function shoot(target: Locator, name: string): Promise<void> {
  const dir = process.env.ORG_CHART_SHOTS_DIR;
  if (dir) await target.screenshot({ path: path.join(dir, `${name}-${process.env.ORG_CHART_SHOTS_TAG ?? "now"}.png`) });
}

async function openChart(page: Page): Promise<{ panel: Locator; viewport: Locator; node: (id: string) => Locator }> {
  await page.goto(GALLERY);
  const panel = page.locator("[data-org-chart-panel]");
  const node = (id: string) => panel.locator(`[data-org-chart-node="${id}"]`);
  await expect(node("wren")).toBeAttached();
  await expect(node("morgan")).toContainText("Morgan");
  await shoot(panel, "org-chart-box");
  return { panel, viewport: panel.locator('[data-org-chart="tree"]'), node };
}

test("a chart wider and taller than its box stays inside it and opens centred on its first node with anything under it", async ({ page }) => {
  const { panel, viewport, node } = await openChart(page);
  const box = await page.locator('[data-section="box"]').boundingBox();
  const card = await panel.boundingBox();
  expect(card?.height, "it fills the 28rem it is given, however tall the tree is").toBeCloseTo(box?.height ?? 0, 0);
  const scroll = await scrollOf(viewport);
  expect(scroll.rangeX, "the chart is wider than its box").toBeGreaterThan(100);
  expect(scroll.rangeY, "the chart is taller than its box and scrolls inside it").toBeGreaterThan(100);
  const frame = middle(await viewport.boundingBox());
  const head = middle(await node("morgan").boundingBox());
  expect(Math.abs(head.x - frame.x), "Morgan is in the middle across").toBeLessThanOrEqual(2);
  // The picture's own top, not the scroll offset: the drag room above it is scrollable since 25 Nov (`pictureBox`).
  expect(Math.abs((await pictureBox(viewport)).top), "on the top row, so the chart starts at its top").toBeLessThanOrEqual(1);
});

test("a drag between the nodes pans the chart, the wheel zooms it in its box, and a node then opens", async ({ page }) => {
  const { panel, viewport, node } = await openChart(page);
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

  // The wheel over the chart zooms it where the cursor is; the box, and the page, stay put (`org-chart-zoom.spec.ts`
  // drives the zoom itself).
  const panelTop = (await panel.boundingBox())?.y;
  const frame = middle(await viewport.boundingBox());
  const level = async () => Number(await viewport.getAttribute("data-pan-zoom"));
  const resting = await level();
  await page.mouse.move(frame.x, frame.y);
  await page.mouse.wheel(0, -160);
  await expect.poll(level, { message: "the wheel zoomed the chart in" }).toBeGreaterThan(resting + 0.1);
  expect((await panel.boundingBox())?.y, "the box did not move").toBe(panelTop);
  expect(await page.evaluate(() => window.scrollY), "and the page did not scroll").toBe(0);

  // A node pressed after the pan is that node's click.
  await node("bramble").click();
  const opened = page.locator('[data-gallery-opened="bramble"]');
  await expect(opened).toBeVisible();
  await expect(opened).toContainText("Bramble");
});
