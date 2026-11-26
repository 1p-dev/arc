/**
 * The org chart is a map that zooms (Frank, 23 November: "dragged and wheel-zoomed like our other maps"): the wheel zooms
 * at the cursor, + and − and fit sit in the corner, two fingers pinch, and Full page zooms the same way. The zoom is the
 * flow canvas's (`src/components/pan-zoom.ts`), carried by `PanViewport`'s `zoom` prop. The shared bundle apps load is
 * driven in `ui/dev-cards/org-chart-app.shoot.mjs`.
 *
 * Gateway-agnostic: the page is the org chart gallery (ui/dev-cards/gallery-org-chart.tsx), in the chat-like column
 * (`view=inline`, the box the chat gives it) and the 22rem by 28rem box (`view=box`), at 1440 by 900. With
 * ORG_CHART_SHOTS_DIR set, each step is shot there. From ui/:
 *
 *   npx playwright test --project=chromium org-chart-zoom.spec.ts
 */
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { boardPoint, middle, pictureBox } from "./pan-viewport";

test.use({ viewport: { width: 1440, height: 900 } });

const gallery = (view: "box" | "inline") => `/dev-cards/gallery-org-chart.html?tree=platform&view=${view}`;

async function shoot(page: Page, name: string): Promise<void> {
  const dir = process.env.ORG_CHART_SHOTS_DIR;
  if (dir) await page.screenshot({ path: path.join(dir, `${name}-${process.env.ORG_CHART_SHOTS_TAG ?? "now"}.png`) });
}

async function open(page: Page, view: "box" | "inline" = "box") {
  await page.goto(gallery(view));
  const panel = page.locator("[data-org-chart-panel]");
  const viewport = panel.locator('[data-org-chart="tree"]');
  const node = (id: string) => panel.locator(`[data-org-chart-node="${id}"]`);
  await expect(node("morgan")).toContainText("Morgan");
  await expect.poll(async () => viewport.getAttribute("data-pan-zoom")).not.toBeNull();
  const level = async () => Number(await viewport.getAttribute("data-pan-zoom"));
  return { panel, viewport, node, level };
}

const range = (viewport: Locator) =>
  viewport.evaluate((el) => ({ left: el.scrollLeft, top: el.scrollTop, maxX: el.scrollWidth - el.clientWidth, maxY: el.scrollHeight - el.clientHeight }));

test("the wheel zooms at the cursor: the node under it stays under it, in and out, down to a floor and up to a ceiling", async ({ page }) => {
  const { viewport, node, level } = await open(page);
  // Zoomed in first, so the chart is larger than its box on both axes and there is room to follow the cursor.
  const resting = await level();
  await page.getByRole("button", { name: "Zoom in" }).click();
  await page.getByRole("button", { name: "Zoom in" }).click();
  const before = await level();
  expect(before, "each press adds a step").toBeCloseTo(resting + 0.3, 1);

  // The nodes are roomy (112px, padded), so after two steps in, birch may be past the box: bring it into view first, so
  // the cursor is over the chart where the point is.
  await node("birch").scrollIntoViewIfNeeded();
  const target = middle(await node("birch").boundingBox());
  const cursor = { x: target.x + 14, y: target.y + 10 };
  await page.mouse.move(cursor.x, cursor.y);
  await page.mouse.wheel(0, -100);
  await expect.poll(level).toBeGreaterThan(before + 0.05);
  const z = await level();
  const after = middle(await node("birch").boundingBox());
  const free = await range(viewport);
  const expected = { x: cursor.x + (target.x - cursor.x) * (z / before), y: cursor.y + (target.y - cursor.y) * (z / before) };
  const freeX = free.left > 1 && free.left < free.maxX - 1;
  const freeY = free.top > 1 && free.top < free.maxY - 1;
  expect(freeX || freeY, "at least one axis had room, so the cursor point can be checked").toBe(true);
  if (freeX) expect(Math.abs(after.x - expected.x), "the point under the cursor stayed under it across").toBeLessThanOrEqual(2);
  if (freeY) expect(Math.abs(after.y - expected.y), "and down").toBeLessThanOrEqual(2);
  await shoot(page, "org-chart-zoom-in");

  // Out to the floor, in to the ceiling.
  for (let i = 0; i < 30; i += 1) await page.mouse.wheel(0, 100);
  await expect.poll(level).toBeCloseTo(0.2, 2);
  await expect(page.getByRole("button", { name: "Zoom out" })).toBeDisabled();
  await shoot(page, "org-chart-zoom-floor");
  for (let i = 0; i < 40; i += 1) await page.mouse.wheel(0, -100);
  await expect.poll(level).toBeCloseTo(2, 2);
  await expect(page.getByRole("button", { name: "Zoom in" })).toBeDisabled();
  await expect(page.locator("[data-pan-zoom-level]")).toHaveText("200%");
});

test("the wheel does not scroll the page under it, and the buttons and fit keep the chart in reach", async ({ page }) => {
  const { viewport, level } = await open(page, "inline");
  const scrollY = await page.evaluate(() => window.scrollY);
  const frame = middle(await viewport.boundingBox());
  await shoot(page, "org-chart-inline-before");
  await page.mouse.move(frame.x, frame.y);
  await page.mouse.wheel(0, -300);
  await expect.poll(level).toBeGreaterThan(1.15);
  expect(await page.evaluate(() => window.scrollY), "the page stayed where it was").toBe(scrollY);
  await shoot(page, "org-chart-inline-zoomed-in");
  // One wheel event moves the zoom by at most 0.2 (WHEEL_STEP_LIMIT in pan-zoom.ts, as in the flow canvas), so the 1.2 the
  // first one reached is back to life size after one more and needs a second to go below it.
  await page.mouse.wheel(0, 600);
  await page.mouse.wheel(0, 600);
  await expect.poll(level).toBeLessThan(1);
  expect(await page.evaluate(() => window.scrollY), "nor out").toBe(scrollY);

  await page.getByRole("button", { name: "Zoom in" }).click();
  await page.getByRole("button", { name: "Zoom in" }).click();
  await page.getByRole("button", { name: "Fit to the view" }).click();
  const fit = await level();
  const picture = await pictureBox(viewport);
  expect(fit, "fit never enlarges past life size").toBeLessThanOrEqual(1);
  // Its edges inside the box, not a zero scroll range: the drag room round a zoomed picture scrolls (`pictureBox`).
  expect(picture.left, "the whole chart is in the box across").toBeGreaterThanOrEqual(-1);
  expect(picture.right, "the whole chart is in the box across").toBeLessThanOrEqual(picture.width + 1);
  expect(picture.top, "and down").toBeGreaterThanOrEqual(-1);
  expect(picture.bottom, "and down").toBeLessThanOrEqual(picture.height + 1);
  await shoot(page, "org-chart-inline-fit");
});

test("a drag pans a zoomed chart by the distance dragged, and the grab lets go", async ({ page }) => {
  const { viewport, node, level } = await open(page);
  await page.getByRole("button", { name: "Zoom in" }).click();
  await page.getByRole("button", { name: "Zoom in" }).click();
  await page.getByRole("button", { name: "Zoom in" }).click();
  expect(await level()).toBeGreaterThan(1.3);
  const start = await boardPoint(viewport);
  const before = middle(await node("birch").boundingBox());
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 40, start.y + 20, { steps: 4 });
  await page.mouse.move(start.x + 90, start.y + 30, { steps: 4 });
  await page.mouse.up();
  const dragged = middle(await node("birch").boundingBox());
  expect(Math.abs(dragged.x - before.x - 90), "followed the pointer across").toBeLessThanOrEqual(2);
  expect(Math.abs(dragged.y - before.y - 30), "and down").toBeLessThanOrEqual(2);
  // Let go means let go: a move with no button down pans nothing.
  await page.mouse.move(start.x + 200, start.y + 100, { steps: 3 });
  const settled = middle(await node("birch").boundingBox());
  expect(Math.abs(settled.x - dragged.x) + Math.abs(settled.y - dragged.y)).toBeLessThanOrEqual(1);
  await expect(page.locator("[data-gallery-opened]"), "a drag opens nothing").toHaveCount(0);
});

test("two fingers pinch it, holding the point between them, and one finger pans it", async ({ page }) => {
  const { viewport, node, level } = await open(page);
  const session = await page.context().newCDPSession(page);
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", points: Array<{ x: number; y: number; id: number }>) =>
    session.send("Input.dispatchTouchEvent", { type, touchPoints: points.map((p) => ({ x: p.x, y: p.y, id: p.id })) });
  const box = (await viewport.boundingBox())!;
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const before = await level();
  const mark = middle(await node("morgan").boundingBox());
  await touch("touchStart", [{ x: cx - 40, y: cy, id: 1 }, { x: cx + 40, y: cy, id: 2 }]);
  for (let step = 1; step <= 8; step += 1) {
    const spread = 40 + step * 14;
    await touch("touchMove", [{ x: cx - spread, y: cy, id: 1 }, { x: cx + spread, y: cy, id: 2 }]);
  }
  await touch("touchEnd", []);
  await expect.poll(level).toBeGreaterThan(before * 1.8);
  const pinched = await level();
  expect(pinched, "the pinch spread 80px to 192px: about 2.4 times, within the ceiling").toBeLessThanOrEqual(2);
  const held = middle(await node("morgan").boundingBox());
  // Morgan was in the middle across, on the pinch's own middle, so it stays there.
  expect(Math.abs(held.x - mark.x), "the point between the fingers stayed put").toBeLessThanOrEqual(3);
  await shoot(page, "org-chart-pinch");

  // One finger pans, as a mouse does.
  // From a point on the board: a press on a node is the node's own, as it is for a mouse.
  const probe = middle(await node("morgan").boundingBox());
  const grip = await boardPoint(viewport);
  await touch("touchStart", [{ x: grip.x, y: grip.y, id: 1 }]);
  for (let step = 1; step <= 5; step += 1) await touch("touchMove", [{ x: grip.x - step * 12, y: grip.y + step * 6, id: 1 }]);
  await touch("touchEnd", []);
  const panned = middle(await node("morgan").boundingBox());
  expect(Math.abs(panned.x - (probe.x - 60)) + Math.abs(panned.y - (probe.y + 30)), "followed the finger").toBeLessThanOrEqual(4);
});

test("Full page zooms the same way, and its own buttons and wheel leave the panel's level alone", async ({ page }) => {
  const { panel, level } = await open(page);
  const resting = await level();
  await panel.getByRole("button", { name: "Full page" }).click();
  const dialog = page.getByRole("dialog", { name: "Platform", exact: true });
  await expect(dialog).toBeVisible();
  const size = page.viewportSize();
  await expect.poll(async () => (await dialog.boundingBox())?.width).toBe(size?.width);
  const full = dialog.locator('[data-org-chart="tree"]');
  const fullLevel = async () => Number(await full.getAttribute("data-pan-zoom"));
  const start = await fullLevel();
  const frame = middle(await full.boundingBox());
  await page.mouse.move(frame.x, frame.y);
  await page.mouse.wheel(0, -200);
  await expect.poll(fullLevel).toBeGreaterThan(start + 0.1);
  await dialog.getByRole("button", { name: "Zoom out" }).click();
  await expect.poll(fullLevel).toBeLessThan(start + 0.2);
  expect(await level(), "the panel under it kept its own level").toBe(resting);
  await shoot(page, "org-chart-full-page-zoom");
});
