import { COVER_ATTRIBUTE, type CoverProbeResult, coverProbeInPage } from "./cover.js";
import { ensurePageState, getPageForTargetId, refLocator, restoreRoleRefsForTarget } from "./pw-session.js";

const SNAPSHOT_TIMEOUT_MS = 8000;
const PROBE_TIMEOUT_MS = 2000;

export type CoverAnswer = { covered: false } | { covered: true; dialog: boolean; snapshot: string };

/**
 * Whether something covers the control a ref names, and if so the covering
 * element's own AI snapshot (its refs resolve against the page like any other),
 * from the frame's body when the covering element is a frame. See ./cover.ts.
 */
export async function coverViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  ref: string;
}): Promise<CoverAnswer> {
  const page = await getPageForTargetId({ cdpUrl: opts.cdpUrl, targetId: opts.targetId });
  ensurePageState(page);
  restoreRoleRefsForTarget({ cdpUrl: opts.cdpUrl, targetId: opts.targetId, page });
  const control = refLocator(page, opts.ref);
  try {
    await control.scrollIntoViewIfNeeded({ timeout: PROBE_TIMEOUT_MS });
  } catch {
    return { covered: false };
  }
  let found: CoverProbeResult;
  try {
    found = await control.evaluate(coverProbeInPage, COVER_ATTRIBUTE, { timeout: PROBE_TIMEOUT_MS });
  } catch {
    return { covered: false };
  }
  if (!found) {
    return { covered: false };
  }
  // The covering element was tagged in the control's own frame, which is the page unless the control is in a frame.
  const owner = await (await control.elementHandle({ timeout: PROBE_TIMEOUT_MS }).catch(() => null))?.ownerFrame();
  const scope = owner ?? page;
  const cover = scope.locator(`[${COVER_ATTRIBUTE}]`).first();
  try {
    const handle = await cover.elementHandle({ timeout: PROBE_TIMEOUT_MS });
    const tag = handle ? await handle.evaluate((node) => node.tagName) : "";
    const frame = tag === "IFRAME" && handle ? await handle.contentFrame() : null;
    const snapshot = await (frame ? frame.locator("body") : cover).ariaSnapshot({
      mode: "ai",
      timeout: SNAPSHOT_TIMEOUT_MS,
    });
    return { covered: true, dialog: found.dialog, snapshot };
  } catch {
    return { covered: false };
  } finally {
    await page
      .evaluate((attribute) => {
        document.querySelectorAll(`[${attribute}]`).forEach((node) => node.removeAttribute(attribute));
      }, COVER_ATTRIBUTE)
      .catch(() => {});
  }
}
