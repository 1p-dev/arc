/**
 * A toast stands where it settles from its very first frame (live check, 2026-11-13: on the Teams page a toast's
 * first frame stood at x 16, over the pinned sidebar, before it moved to x 288).
 *
 * The Toaster keeps the stack clear of the pinned sidebar, the composer and the phone's tab bar by measuring the page
 * when Sonner puts a toast in it (components/ui/toast-clearance.ts). The measure ran in time, in the observer before
 * the browser paints, but its result was an ordinary state update that rendered a task later, so a new toast first
 * stood wherever the last measure had left the stack: x 16 after a load, the old place after the sidebar was hidden.
 * Which page it was on did not matter; whether a frame was painted in between did.
 *
 * Each test reads the stack the moment the toast is in the page, after the microtasks queued with its arrival and
 * before any later task (the earliest the browser could paint it), then every frame for half a second, and expects
 * one place throughout. Gateway-agnostic: the page is the shell gallery (ui/dev-cards/gallery-shell.tsx), the real
 * sidebar, page column and composer, with the app's Toaster and a "Toast" control. With TEAMS_SHOTS_DIR set, each
 * settled toast is shot with a dashed outline where its first frame stood, named by TEAMS_SHOTS_TAG. From ui/:
 *
 *   npx playwright test --project=chromium toast-first-frame.spec.ts
 */
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

const GALLERY = "/dev-cards/gallery-shell.html";
const EDGE = 16;

type Place = { left: number; bottom: number };
type Frames = { first: Place; frames: Place[]; size: { width: number; height: number } };

/**
 * Starts watching for the next toast: where the stack stands when the toast arrives, and at each of the next 30
 * frames. Read with `framesOf`.
 */
async function watchNextToast(page: Page): Promise<void> {
  await page.evaluate(() => {
    const record: { first: Place | null; frames: Place[]; size: { width: number; height: number } | null } = {
      first: null,
      frames: [],
      size: null,
    };
    (window as unknown as { __toastWatch: typeof record }).__toastWatch = record;
    const place = (): Place | null => {
      const stack = document.querySelector("[data-sonner-toaster]");
      const toast = document.querySelector("[data-sonner-toast]");
      if (!stack || !toast) return null;
      const box = stack.getBoundingClientRect();
      return { left: Math.round(toast.getBoundingClientRect().left), bottom: Math.round(window.innerHeight - box.bottom) };
    };
    const observer = new MutationObserver(() => {
      // After every microtask queued with this mutation (the app's own observer among them), before any later task.
      queueMicrotask(() => {
        if (record.first) return;
        const first = place();
        if (!first) return;
        record.first = first;
        const toast = document.querySelector("[data-sonner-toast]")!.getBoundingClientRect();
        record.size = { width: Math.round(toast.width), height: Math.round(toast.height) };
        observer.disconnect();
        const tick = () => {
          const now = place();
          if (now) record.frames.push(now);
          if (record.frames.length < 30) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
}

async function framesOf(page: Page): Promise<Frames> {
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __toastWatch: { frames: unknown[] } }).__toastWatch.frames.length))
    .toBeGreaterThanOrEqual(30);
  return page.evaluate(() => (window as unknown as { __toastWatch: Frames }).__toastWatch);
}

/** Shoots the bottom-left corner with a dashed outline where the toast's first frame stood. */
async function shootFirstFrame(page: Page, watched: Frames, name: string): Promise<void> {
  const dir = process.env.TEAMS_SHOTS_DIR;
  if (!dir) return;
  await page.evaluate(({ first, size }) => {
    const outline = document.createElement("div");
    outline.setAttribute("data-first-frame-outline", "");
    Object.assign(outline.style, {
      position: "fixed",
      left: `${first.left}px`,
      bottom: `${first.bottom}px`,
      width: `${size.width}px`,
      height: `${size.height}px`,
      outline: "2px dashed #d00",
      pointerEvents: "none",
      zIndex: "2147483647",
    });
    document.body.appendChild(outline);
  }, watched);
  const viewport = page.viewportSize()!;
  await page.screenshot({
    path: path.join(dir, `${name}-${process.env.TEAMS_SHOTS_TAG ?? "now"}.png`),
    clip: { x: 0, y: viewport.height - 360, width: 760, height: 360 },
  });
  await page.evaluate(() => document.querySelector("[data-first-frame-outline]")?.remove());
}

async function raiseToast(page: Page): Promise<Frames> {
  await watchNextToast(page);
  await page.getByRole("button", { name: "Toast", exact: true }).click();
  return framesOf(page);
}

function expectOnePlace(watched: Frames, expected: Place): void {
  const settled = watched.frames[watched.frames.length - 1];
  expect(settled, "where the toast settles").toEqual(expected);
  expect(watched.first, "the toast's first frame is where it settles").toEqual(settled);
  for (const frame of watched.frames) expect(frame, "it never moves on the way").toEqual(settled);
}

async function sidebarRight(page: Page): Promise<number> {
  const aside = page.locator("aside[data-sidebar-navigation-scope]");
  await expect(aside).toBeVisible({ timeout: 15_000 });
  const box = (await aside.boundingBox())!;
  return Math.round(box.x + box.width);
}

test.describe("a toast's first frame", () => {
  test("on the landing page, the first toast stands clear of the pinned sidebar from its first frame", async ({ page }) => {
    await page.goto(`${GALLERY}?page=landing`);
    const right = await sidebarRight(page);
    expect(right, "the sidebar is pinned").toBeGreaterThan(200);

    const watched = await raiseToast(page);
    await shootFirstFrame(page, watched, "toast-landing-first-frame");
    expectOnePlace(watched, { left: right + EDGE, bottom: EDGE });
  });

  test("on a chat, the first toast stands above the composer from its first frame", async ({ page }) => {
    await page.goto(`${GALLERY}?page=chat`);
    const right = await sidebarRight(page);
    const composer = page.locator(".composer-root").first();
    await expect(composer).toBeVisible({ timeout: 15_000 });

    const watched = await raiseToast(page);
    await shootFirstFrame(page, watched, "toast-chat-first-frame");
    const settled = watched.frames[watched.frames.length - 1];
    const composerTop = (await composer.boundingBox())!.y;
    const viewport = page.viewportSize()!;
    // Clear of the composer: the stack's foot 12px above its top.
    expect(viewport.height - settled.bottom, "the toast stands above the composer").toBeLessThanOrEqual(Math.round(composerTop) - 12 + 1);
    expectOnePlace(watched, { left: right + EDGE, bottom: settled.bottom });
  });

  test("once the sidebar is hidden, the next toast starts at the window's edge, not where the last one stood", async ({ page }) => {
    await page.goto(`${GALLERY}?page=landing`);
    const right = await sidebarRight(page);
    const first = await raiseToast(page);
    expectOnePlace(first, { left: right + EDGE, bottom: EDGE });
    await page.getByRole("button", { name: "Close toast" }).click();
    await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);

    await page.getByRole("button", { name: "Hidden", exact: true }).click();
    const aside = page.locator("aside[data-sidebar-navigation-scope]");
    await expect.poll(async () => {
      const box = await aside.boundingBox();
      return box ? Math.round(box.x + box.width) : 0;
    }).toBeLessThanOrEqual(0);

    const watched = await raiseToast(page);
    await shootFirstFrame(page, watched, "toast-after-hiding-first-frame");
    expectOnePlace(watched, { left: EDGE, bottom: EDGE });
  });
});
