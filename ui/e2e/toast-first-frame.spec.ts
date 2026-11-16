/**
 * Where a toast stands, from its very first frame (operator, 2026-11-13: "you can put the toast over the bottom left of
 * the whole page, not just the content area"; on a phone "at the top", "centered").
 *
 * - Desktop: the window's bottom-left corner, 16px in from the left and the bottom, over the sidebar when it is open.
 * - Phone: top centre, at its own width up to the screen less 16px a side, under the safe area and the floating row
 *   (the sidebar icon and the bell, SHELL_PHONE_ROW_PX), so it never covers them, the tab bar or the composer.
 *
 * Both places are fixed and known at render, so nothing is measured and a toast never jumps: each test reads the stack
 * the moment the toast is in the page (after the microtasks queued with its arrival, before any later task, the
 * earliest the browser could paint it) and at every frame for half a second, and expects the stack in one place
 * throughout. Gateway-agnostic: the desktop pages are the shell gallery (ui/dev-cards/gallery-shell.tsx, the real
 * sidebar, page column and composer, with the app's Toaster and a "Toast" control); the phone is the shell-phone
 * gallery (gallery-shell-phone.tsx, the phone lane, the real composer and the tab bar, raised by a `gallery:toast`
 * event). A headless browser has no safe area, so the phone's top is the floating row's. With TEAMS_SHOTS_DIR set, each
 * settled toast is shot, named by TEAMS_SHOTS_TAG. From ui/:
 *
 *   npx playwright test --project=chromium toast-first-frame.spec.ts
 */
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

const EDGE = 16;
/** The phone's floating row (SHELL_PHONE_ROW_PX in ui/src/components/shell/usePhoneShellRow.ts). */
const PHONE_ROW = 44;

type Box = { left: number; top: number; right: number; bottom: number };
type Watched = { first: Box; stacks: Box[]; toast: Box };

/** Starts watching for the next toast: the stack's box when the toast arrives and at each of the next 30 frames. */
async function watchNextToast(page: Page): Promise<void> {
  await page.evaluate(() => {
    const boxOf = (element: Element): Box => {
      const rect = element.getBoundingClientRect();
      return { left: Math.round(rect.left), top: Math.round(rect.top), right: Math.round(rect.right), bottom: Math.round(rect.bottom) };
    };
    const record: { first: Box | null; stacks: Box[]; toast: Box | null } = { first: null, stacks: [], toast: null };
    (window as unknown as { __toastWatch: typeof record }).__toastWatch = record;
    const stack = () => (document.querySelector("[data-sonner-toast]") ? document.querySelector("[data-sonner-toaster]") : null);
    const observer = new MutationObserver(() => {
      // After every microtask queued with this mutation, before any later task.
      queueMicrotask(() => {
        const found = stack();
        if (record.first || !found) return;
        record.first = boxOf(found);
        observer.disconnect();
        const tick = () => {
          const now = stack();
          if (now) record.stacks.push(boxOf(now));
          if (record.stacks.length < 30) {
            requestAnimationFrame(tick);
            return;
          }
          record.toast = boxOf(document.querySelector("[data-sonner-toast]")!);
        };
        requestAnimationFrame(tick);
      });
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
}

async function watched(page: Page): Promise<Watched> {
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __toastWatch: { toast: unknown } }).__toastWatch.toast !== null))
    .toBe(true);
  return page.evaluate(() => (window as unknown as { __toastWatch: Watched }).__toastWatch);
}

async function shoot(page: Page, name: string): Promise<void> {
  const dir = process.env.TEAMS_SHOTS_DIR;
  if (dir) await page.screenshot({ path: path.join(dir, `${name}-${process.env.TEAMS_SHOTS_TAG ?? "now"}.png`) });
}

/** The stack never moves: where it stood when the toast arrived is where it stays. */
function expectOnePlace(seen: Watched): void {
  for (const stack of seen.stacks) expect(stack, "the stack stands where it stood on the toast's first frame").toEqual(seen.first);
}

test.describe("on a desktop", () => {
  for (const page of ["landing", "chat"] as const) {
    test(`on the ${page} page, a toast stands in the window's bottom-left corner over the open sidebar, from its first frame`, async ({
      page: browser,
    }) => {
      await browser.goto(`/dev-cards/gallery-shell.html?page=${page}`);
      const aside = browser.locator("aside[data-sidebar-navigation-scope]");
      await expect(aside).toBeVisible({ timeout: 15_000 });
      const sidebar = (await aside.boundingBox())!;
      expect(sidebar.x + sidebar.width, "the sidebar is open").toBeGreaterThan(200);
      if (page === "chat") await expect(browser.locator(".composer-root").first()).toBeVisible({ timeout: 15_000 });

      await watchNextToast(browser);
      await browser.getByRole("button", { name: "Toast", exact: true }).click();
      const seen = await watched(browser);
      await shoot(browser, `toast-desktop-${page}`);

      const viewport = browser.viewportSize()!;
      expect(seen.toast.left, "16px in from the window's left edge").toBe(EDGE);
      expect(seen.toast.bottom, "16px above the window's bottom edge").toBe(viewport.height - EDGE);
      expectOnePlace(seen);
      // Over the sidebar: the toast is what is drawn where it stands.
      const over = await browser.evaluate(({ x, y }) => Boolean(document.elementFromPoint(x, y)?.closest("[data-sonner-toast]")), {
        x: Math.round((seen.toast.left + seen.toast.right) / 2),
        y: Math.round((seen.toast.top + seen.toast.bottom) / 2),
      });
      expect(seen.toast.left, "it stands over the sidebar").toBeLessThan(sidebar.x + sidebar.width);
      expect(over, "drawn over the sidebar, not under it").toBe(true);
    });
  }
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("a toast stands top centre at its own width, under the floating row, from its first frame", async ({ page }) => {
    await page.goto("/dev-cards/gallery-shell-phone.html?thread=short");
    const composer = page.locator(".composer-root").first();
    await expect(composer).toBeVisible({ timeout: 15_000 });
    const icon = (await page.locator("[data-sidebar-toggle-holder]").boundingBox())!;

    await watchNextToast(page);
    await page.evaluate(() => window.dispatchEvent(new Event("gallery:toast")));
    const seen = await watched(page);
    await shoot(page, "toast-phone-390");

    const width = seen.toast.right - seen.toast.left;
    expect(seen.toast.top, "under the floating row (a headless browser has no safe area)").toBe(PHONE_ROW);
    expect(seen.toast.top, "clear of the sidebar icon").toBeGreaterThan(icon.y + icon.height);
    expect(Math.abs(seen.toast.left - (390 - seen.toast.right)), "centred: equal margins left and right").toBeLessThanOrEqual(1);
    expect(width, "never wider than the screen less 16px a side").toBeLessThanOrEqual(390 - 2 * EDGE);
    expect(width, "its own width, not the stack's").toBeLessThan(390 - 2 * EDGE);
    expect(seen.toast.bottom, "clear of the composer").toBeLessThan((await composer.boundingBox())!.y);
    expectOnePlace(seen);
  });
});
