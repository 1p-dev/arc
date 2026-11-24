/**
 * Nothing moves under the cursor (Frank, 24 November): a wheel that zooms keeps the picture point under the cursor under it, at the
 * edges of the scroll range too. The chart pans by scrolling, and a scroll position cannot go below 0 or past the end, so
 * a zoom out at the top (the resting view) or at the far corner needs room the page does not have: before the fix, one
 * notch out from rest moved a node about 25px under a still cursor (review of #193). The point is held by giving the
 * picture room round it (`usePanZoom`). Each case measures the picture's own corner on screen, so it does not depend on a
 * node being at the edge it tests (the far corner of this chart is empty).
 *
 * The page is the org chart gallery in its 22rem by 28rem box (`view=box`), where the chart is larger than the box both
 * ways, at 1440 by 900. From ui/:
 *
 *   npx playwright test --project=chromium org-chart-zoom-edges.spec.ts
 */
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { scrollOf } from "./pan-viewport";

test.use({ viewport: { width: 1440, height: 900 } });

/** The pixels the picture may sit off the place that holding the point under the cursor would leave it at. */
const HELD_WITHIN_PX = 2;

async function shoot(page: Page, name: string): Promise<void> {
  const dir = process.env.ORG_CHART_SHOTS_DIR;
  if (dir) await page.screenshot({ path: path.join(dir, `${name}-${process.env.ORG_CHART_SHOTS_TAG ?? "now"}.png`) });
}

async function open(page: Page) {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.goto("/dev-cards/gallery-org-chart.html?tree=platform&view=box");
  const panel = page.locator("[data-org-chart-panel]");
  const viewport = panel.locator('[data-org-chart="tree"]');
  await expect(panel.locator('[data-org-chart-node="morgan"]')).toContainText("Morgan");
  await expect.poll(async () => viewport.getAttribute("data-pan-zoom")).not.toBeNull();
  const level = async () => Number(await viewport.getAttribute("data-pan-zoom"));
  return { panel, viewport, level, errors };
}

/** A point of the viewport's box, `x` and `y` in from its top left, clear of the corner controls (which sit on the right). */
const cursorIn = async (viewport: Locator, from: "top-left" | "bottom-right") => {
  const box = (await viewport.boundingBox())!;
  return from === "top-left" ? { x: box.x + 30, y: box.y + 30 } : { x: box.x + box.width - 90, y: box.y + box.height - 30 };
};

/** Where the picture starts on screen: its layer's top left corner, whatever scroll, room and zoom put it there. */
const originOf = (viewport: Locator) =>
  viewport.evaluate((el) => {
    const box = el.firstElementChild!.firstElementChild!.getBoundingClientRect();
    return { x: box.left, y: box.top };
  });

/**
 * One wheel event with the cursor at `cursor`: how far the picture's corner ended from where the point under the cursor,
 * held, has it. The corner is the picture's own, so the case needs no node at the corner of the view it is testing.
 */
async function drift(page: Page, viewport: Locator, level: () => Promise<number>, cursor: { x: number; y: number }, deltaY: number) {
  const before = await level();
  const origin = await originOf(viewport);
  await page.mouse.move(cursor.x, cursor.y);
  await page.mouse.wheel(0, deltaY);
  await expect.poll(level, { message: "the wheel zoomed" }).not.toBeCloseTo(before, 3);
  const after = await level();
  const now = await originOf(viewport);
  const held = { x: cursor.x + (origin.x - cursor.x) * (after / before), y: cursor.y + (origin.y - cursor.y) * (after / before) };
  return { x: now.x - held.x, y: now.y - held.y, before, after };
}

const expectHeld = (moved: { x: number; y: number }, where: string) => {
  expect(Math.abs(moved.x), `${where}: across`).toBeLessThanOrEqual(HELD_WITHIN_PX);
  expect(Math.abs(moved.y), `${where}: down`).toBeLessThanOrEqual(HELD_WITHIN_PX);
};

const WAYS = [
  { way: "out", deltaY: 100 },
  { way: "in", deltaY: -100 },
] as const;

for (const { way, deltaY } of WAYS) {
  // The cursor goes where the miss is largest: a zoom out at the start misses most with the cursor far from the start, and at
  // the end with the cursor near the start.
  test(`as the chart opens (scrolled to the top), the wheel zooming ${way} holds the point under the cursor`, async ({ page }) => {
    const { viewport, level, errors } = await open(page);
    const rest = await scrollOf(viewport);
    expect(rest.top, "the resting view opens at the top edge down").toBe(0);
    expect(Math.min(rest.rangeX, rest.rangeY), "the chart is larger than its box both ways").toBeGreaterThan(40);
    const moved = await drift(page, viewport, level, await cursorIn(viewport, "bottom-right"), deltaY);
    expect(moved.after > moved.before, `one notch ${way}`).toBe(way === "in");
    expectHeld(moved, `zooming ${way} as it opens`);
    await shoot(page, `edge-open-${way}`);
    expect(errors, "no console error or warning").toEqual([]);
  });

  test(`at scroll 0 across and down, the wheel zooming ${way} holds the point under the cursor`, async ({ page }) => {
    const { viewport, level, errors } = await open(page);
    await viewport.evaluate((el) => el.scrollTo(0, 0));
    const rest = await scrollOf(viewport);
    expect([rest.left, rest.top], "scrolled to the corner").toEqual([0, 0]);
    const moved = await drift(page, viewport, level, await cursorIn(viewport, "bottom-right"), deltaY);
    expect(moved.after > moved.before, `one notch ${way}`).toBe(way === "in");
    expectHeld(moved, `zooming ${way} at scroll 0`);
    await shoot(page, `edge-start-${way}`);
    expect(errors, "no console error or warning").toEqual([]);
  });

  test(`at the scroll maximum across and down, the wheel zooming ${way} holds the point under the cursor`, async ({ page }) => {
    const { viewport, level, errors } = await open(page);
    // Zoomed in first, so there is a range to scroll to the end of at any size of box.
    await page.getByRole("button", { name: "Zoom in" }).click();
    await page.getByRole("button", { name: "Zoom in" }).click();
    await viewport.evaluate((el) => el.scrollTo(el.scrollWidth, el.scrollHeight));
    const end = await scrollOf(viewport);
    expect(Math.abs(end.left - end.rangeX) + Math.abs(end.top - end.rangeY), "at the far corner").toBeLessThanOrEqual(1);
    expect(Math.min(end.rangeX, end.rangeY), "with room to have scrolled").toBeGreaterThan(40);
    const moved = await drift(page, viewport, level, await cursorIn(viewport, "top-left"), deltaY);
    expect(moved.after > moved.before, `one notch ${way}`).toBe(way === "in");
    expectHeld(moved, `zooming ${way} at the scroll maximum`);
    await shoot(page, `edge-end-${way}`);
    expect(errors, "no console error or warning").toEqual([]);
  });
}

test("out from rest to the floor, where the chart is smaller than its box, and back in to the ceiling, every notch holds", async ({ page }) => {
  const { viewport, level, errors } = await open(page);
  const cursor = await cursorIn(viewport, "bottom-right");
  const worst = { out: 0, in: 0 };
  for (let guard = 0; guard < 40 && (await level()) > 0.21; guard += 1) {
    const moved = await drift(page, viewport, level, cursor, 100);
    worst.out = Math.max(worst.out, Math.abs(moved.x), Math.abs(moved.y));
  }
  expect(await level(), "out to the floor").toBeCloseTo(0.2, 2);
  expect(worst.out, "no notch out moved the picture under the cursor").toBeLessThanOrEqual(HELD_WITHIN_PX);
  await shoot(page, "edge-floor");
  for (let guard = 0; guard < 60 && (await level()) < 1.99; guard += 1) {
    const moved = await drift(page, viewport, level, cursor, -100);
    worst.in = Math.max(worst.in, Math.abs(moved.x), Math.abs(moved.y));
  }
  expect(await level(), "in to the ceiling").toBeCloseTo(2, 2);
  expect(worst.in, "no notch in moved the picture under the cursor").toBeLessThanOrEqual(HELD_WITHIN_PX);
  await shoot(page, "edge-ceiling");
  expect(errors, "no console error or warning").toEqual([]);
});
