/**
 * A chart drawn inline in a page that scrolls, such as a chat reply, must not trap the page (the P3 of the 24 November
 * review of the wheel zoom): with `wheelZoom="modifier"` a plain wheel over it scrolls the page past, a ctrl + wheel
 * (the trackpad pinch is the same event) zooms it and leaves the page where it is, and without it the chart takes the
 * plain wheel as before, so the full page and an app's own tab keep Frank's "wheel-zoomed like our other maps".
 *
 * The page is the org chart gallery's inline view, a column with room below the chart (`data-gallery-spacer`). From ui/:
 *
 *   npx playwright test --project=chromium org-chart-inline-wheel.spec.ts
 */
import { expect, test, type Page } from "@playwright/test";
import { middle } from "./pan-viewport";

test.use({ viewport: { width: 1440, height: 900 } });

async function open(page: Page, wheel: "modifier" | "always") {
  await page.goto(`/dev-cards/gallery-org-chart.html?tree=platform&view=inline${wheel === "modifier" ? "&wheel=modifier" : ""}`);
  const viewport = page.locator('[data-org-chart-panel] [data-org-chart="tree"]');
  await expect.poll(async () => viewport.getAttribute("data-pan-zoom")).not.toBeNull();
  const level = async () => Number(await viewport.getAttribute("data-pan-zoom"));
  const scrollY = () => page.evaluate(() => window.scrollY);
  const box = middle(await viewport.boundingBox());
  await page.mouse.move(box.x, box.y);
  return { level, scrollY };
}

test("a plain wheel over the chart scrolls the page and leaves the chart's zoom alone", async ({ page }) => {
  const { level, scrollY } = await open(page, "modifier");
  const zoom = await level();
  expect(await scrollY()).toBe(0);
  await page.mouse.wheel(0, 300);
  await expect.poll(scrollY).toBeGreaterThan(100);
  expect(await level()).toBe(zoom);
});

test("ctrl + wheel over the chart zooms it at the cursor, and the page does not scroll", async ({ page }) => {
  const { level, scrollY } = await open(page, "modifier");
  const zoom = await level();
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -100);
  await page.keyboard.up("Control");
  await expect.poll(level).toBeGreaterThan(zoom + 0.03);
  expect(await scrollY()).toBe(0);
});

test("without the modifier setting the chart takes the plain wheel, as the full page and an app's tab do", async ({ page }) => {
  const { level, scrollY } = await open(page, "always");
  const zoom = await level();
  await page.mouse.wheel(0, -100);
  await expect.poll(level).toBeGreaterThan(zoom + 0.03);
  expect(await scrollY()).toBe(0);
});
