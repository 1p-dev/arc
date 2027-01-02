/**
 * The error a failed action on an element is told as, with the element's box read once, here on the error
 * path where the page is to hand. `toAIFriendlyError` (pw-tools-core.shared.ts) is pure, because the Sidekick
 * extension vendors it: a box about a pixel wide, or far off the page, is a link only a screen reader can see
 * and not an overlay (the e2e `hiddenlink` fixture, 2026-11-14).
 */

import { type ElementBox, type FriendlyErrorHints, toAIFriendlyError } from "./pw-tools-core.shared.js";

/** Only a click Playwright stopped on something in front of it, or off screen, needs the element's box to be told apart. */
const NEEDS_BOX = /intercepts pointer events|not receiv(?:e|ing) pointer events|outside of the viewport/;
const NEEDS_PAGE_STATE = /Timeout|waiting for|not visible/;
const BOX_TIMEOUT_MS = 1000;

type Size = { width: number; height: number };
type PageState = { viewport: Size | null; tabHidden?: boolean };

type BoxLocator = { boundingBox?: (opts?: { timeout?: number }) => Promise<ElementBox | null> };
type ViewportPage = {
  viewportSize?: () => Size | null;
  evaluate?: <T>(fn: () => T) => Promise<T>;
};

/** The page's viewport and whether its tab is hidden, read once on the error path with a short bound. */
async function pageStateOf(page: ViewportPage | undefined): Promise<PageState> {
  let emulated: Size | null = null;
  try {
    emulated = typeof page?.viewportSize === "function" ? page.viewportSize() : null;
  } catch {
    emulated = null;
  }
  if (typeof page?.evaluate !== "function") {
    return { viewport: emulated };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const evalPromise = page.evaluate(() => ({
      width: window.innerWidth,
      height: window.innerHeight,
      hidden: document.visibilityState === "hidden",
    }));
    void evalPromise.catch(() => {});
    const raw = await Promise.race([
      evalPromise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), BOX_TIMEOUT_MS);
      }),
    ]);
    if (!raw || typeof raw !== "object") {
      return { viewport: emulated };
    }
    const r = raw as { width?: unknown; height?: unknown; hidden?: unknown };
    const measured =
      typeof r.width === "number" && typeof r.height === "number" ? { width: r.width, height: r.height } : null;
    const viewport = measured && (measured.height <= 0 || !emulated) ? measured : emulated;
    return { viewport, ...(r.hidden === true ? { tabHidden: true } : {}) };
  } catch {
    return { viewport: emulated };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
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
  const needsBox = NEEDS_BOX.test(message);
  const readBox =
    needsBox && typeof locator?.boundingBox === "function"
      ? Promise.resolve()
          .then(() => locator.boundingBox!({ timeout: BOX_TIMEOUT_MS }))
          .catch(() => undefined)
      : Promise.resolve(undefined);
  const readState = needsBox || NEEDS_PAGE_STATE.test(message) ? pageStateOf(page) : Promise.resolve(undefined);
  const [box, state] = await Promise.all([readBox, readState]);
  if (box !== undefined) {
    hints.box = box;
  }
  if (state) {
    hints.viewport = state.viewport;
    if (state.tabHidden) {
      hints.tabHidden = true;
    }
  }
  return toAIFriendlyError(err, label, hints);
}
