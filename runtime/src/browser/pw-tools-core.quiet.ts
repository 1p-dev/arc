import { ensurePageState, getPageForTargetId } from "./pw-session.js";
import { clampQuiet, type QuietResult, quietProbeInPage } from "./quiet.js";

/** Slack past the page's own cap before the wait is given up on from here. */
const CALL_SLACK_MS = 1000;

/**
 * Waits until the page's DOM has been quiet for a short while, or the cap (see ./quiet.ts). A page that
 * navigates away while waiting has nothing left to wait for, so that is an answer too, not an error.
 */
export async function quietViaPlaywright(opts: {
  cdpUrl: string;
  targetId?: string;
  quietMs?: number;
  maxMs?: number;
}): Promise<QuietResult> {
  const options = clampQuiet(opts);
  const page = await getPageForTargetId({ cdpUrl: opts.cdpUrl, targetId: opts.targetId });
  ensurePageState(page);
  const started = Date.now();
  let giveUp: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      page.evaluate(quietProbeInPage, options),
      new Promise<QuietResult>((resolve) => {
        giveUp = setTimeout(
          () => resolve({ quiet: false, waitedMs: Date.now() - started }),
          options.maxMs + CALL_SLACK_MS,
        );
      }),
    ]);
  } catch {
    return { quiet: false, waitedMs: Date.now() - started };
  } finally {
    clearTimeout(giveUp);
  }
}
