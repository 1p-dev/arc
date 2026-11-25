/**
 * A chart drawn inline in a page that scrolls, such as a chat reply, must not trap the wheel (the P3 of the 24 November
 * review of the wheel zoom): with `wheelZoom="modifier"` a plain wheel over it is left to the browser (it scrolls the
 * chart's own box, and the page once the box is at its end), a ctrl + wheel (the trackpad pinch is the same event) zooms
 * it and leaves the page where it is, and without the setting the chart takes the plain wheel as before, so the full
 * page and an app's own tab keep Frank's "wheel-zoomed like our other maps".
 *
 * Whether the chart took a wheel is read where the page can see it: a listener on the window, which runs after the
 * chart's own, records `defaultPrevented`. The page is the org chart gallery's inline view, a column with room below the
 * chart (`data-gallery-spacer`). From ui/:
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
  // The last wheel event the window saw, after the chart's own handler ran: did anyone cancel it?
  await page.evaluate(() => {
    window.addEventListener("wheel", (event) => ((window as unknown as { __wheelTaken: boolean }).__wheelTaken = event.defaultPrevented), { passive: true });
  });
  const taken = () => page.evaluate(() => (window as unknown as { __wheelTaken?: boolean }).__wheelTaken);
  const box = middle(await viewport.boundingBox());
  await page.mouse.move(box.x, box.y);
  return { level, scrollY, taken, viewport };
}

test("a plain wheel over the chart is left to the browser: not cancelled, and the chart's zoom stays", async ({ page }) => {
  const { level, taken, viewport } = await open(page, "modifier");
  const zoom = await level();
  await page.mouse.wheel(0, 300);
  await expect.poll(taken).toBe(false);
  // The browser used it: the chart's own box scrolled, or the page did.
  await expect
    .poll(async () => (await viewport.evaluate((el) => el.scrollTop)) + (await page.evaluate(() => window.scrollY)))
    .toBeGreaterThan(0);
  expect(await level()).toBe(zoom);
});

test("ctrl + wheel over the chart zooms it at the cursor, and the page does not scroll", async ({ page }) => {
  const { level, scrollY, taken } = await open(page, "modifier");
  const zoom = await level();
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -100);
  await page.keyboard.up("Control");
  await expect.poll(level).toBeGreaterThan(zoom + 0.03);
  expect(await taken()).toBe(true);
  expect(await scrollY()).toBe(0);
});

test("without the modifier setting the chart takes the plain wheel, as the full page and an app's tab do", async ({ page }) => {
  const { level, scrollY, taken } = await open(page, "always");
  const zoom = await level();
  await page.mouse.wheel(0, -100);
  await expect.poll(level).toBeGreaterThan(zoom + 0.03);
  expect(await taken()).toBe(true);
  expect(await scrollY()).toBe(0);
});
