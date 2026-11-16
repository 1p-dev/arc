/**
 * The error a failed action on an element is told as, with the element's box read once, here on the error
 * path where the page is to hand. `toAIFriendlyError` (pw-tools-core.shared.ts) is pure, because the Sidekick
 * extension vendors it: a box about a pixel wide, or far off the page, is a link only a screen reader can see
 * and not an overlay (the e2e `hiddenlink` fixture, 2026-11-14).
 */

import { type ElementBox, type FriendlyErrorHints, toAIFriendlyError } from "./pw-tools-core.shared.js";

/** Only a click Playwright stopped on something in front of it, or off screen, needs the element's box to be told apart. */
const NEEDS_BOX = /intercepts pointer events|not receiv(?:e|ing) pointer events|outside of the viewport/;
const BOX_TIMEOUT_MS = 1000;

type Size = { width: number; height: number };

type BoxLocator = { boundingBox?: (opts?: { timeout?: number }) => Promise<ElementBox | null> };
type ViewportPage = {
  viewportSize?: () => Size | null;
  evaluate?: <T>(fn: () => T) => Promise<T>;
};

/** The page's viewport: Playwright's own, or the window's when the browser has none emulated (a page attached over CDP). */
async function viewportOf(page: ViewportPage | undefined): Promise<Size | null> {
  const emulated = typeof page?.viewportSize === "function" ? page.viewportSize() : null;
  if (emulated) {
    return emulated;
  }
  if (typeof page?.evaluate !== "function") {
    return null;
  }
  try {
    return await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
  } catch {
    return null;
  }
}

export async function friendlyError(
  err: unknown,
  label: string,
  locator: BoxLocator | undefined,
  page: ViewportPage | undefined,
): Promise<Error> {
  const message = err instanceof Error ? err.message : String(err);
  const hints: FriendlyErrorHints = {};
  if (NEEDS_BOX.test(message)) {
    try {
      if (typeof locator?.boundingBox === "function") {
        hints.box = await locator.boundingBox({ timeout: BOX_TIMEOUT_MS });
      }
    } catch {
      // The element went, or the page did: nobody looked, and the answer stays careful.
    }
    hints.viewport = await viewportOf(page);
  }
  return toAIFriendlyError(err, label, hints);
}
