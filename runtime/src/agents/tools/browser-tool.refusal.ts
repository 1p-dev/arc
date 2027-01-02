/**
 * What a Sidekick refusal means to the browser tools: read by its `SIDEKICK_*` code and details, never by
 * its wording. The goal loop's hands and the locate path (`find` and `steps`) both read the browser's
 * refusals here, so a cut-off is the same fact in both.
 */

import { GoalBrowserError, type GoalRefusalKind } from "../../browser/goal/refusal.js";
import { sidekickCodeInMessage, sidekickDetailInMessage, sidekickRefusalCode } from "./nodes-screen-capture.js";

const KIND_BY_CODE: Record<string, GoalRefusalKind> = {
  SIDEKICK_PAUSED_BY_USER: "paused",
  SIDEKICK_PAGE_NOT_ATTACHABLE: "not-attachable",
  SIDEKICK_STALE_ELEMENT: "stale",
};

/** A value for a key in an object or the `details` and `nodeError` objects under it, a few levels down. */
function detailValue(error: unknown, key: string, depth = 0): unknown {
  if (depth > 3 || typeof error !== "object" || error === null) {
    return undefined;
  }
  const record = error as Record<string, unknown>;
  if (record[key] !== undefined) {
    return record[key];
  }
  for (const next of [record.details, record.nodeError]) {
    const found = detailValue(next, key, depth + 1);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

function codeOf(error: unknown): { code?: string; reason: string } {
  const text = error instanceof Error ? error.message : String(error);
  const structured = detailValue(error, "code");
  const fromMessage = sidekickCodeInMessage(text);
  const code =
    sidekickRefusalCode(typeof structured === "string" ? structured : undefined) ??
    sidekickRefusalCode(fromMessage?.[0]);
  const reason = fromMessage ? (sidekickDetailInMessage(text, fromMessage) ?? text) : text;
  return { ...(code ? { code } : {}), reason };
}

/**
 * The loop's own error for a Sidekick refusal; anything else comes back as it
 * was. `SIDEKICK_REOBSERVE_REQUIRED` with `details.tabId` is the browser cutting
 * Player One off during the request; with none, the person took control and
 * handed back. The extension is to send an explicit `details.cause: "cut-off"`
 * in its next release, and both are read until then.
 */
export function toGoalError(error: unknown): unknown {
  const { code, reason } = codeOf(error);
  if (!code) {
    return error;
  }
  if (code === "SIDEKICK_REOBSERVE_REQUIRED") {
    // Under `details` only: an Error's own `cause` is its chain, not the extension's.
    const details = (error as { details?: unknown } | null)?.details;
    const cause = detailValue(details, "cause");
    const cutOff = cause === "cut-off" || (cause === undefined && detailValue(details, "tabId") !== undefined);
    return new GoalBrowserError(cutOff ? "cut-off" : "handed-back", reason);
  }
  return new GoalBrowserError(KIND_BY_CODE[code] ?? "other", `${code}: ${reason}`);
}

/** Whether an error is the browser cutting Player One off during a request (by its code and details, never its wording). */
export function isCutOff(error: unknown): boolean {
  const read = toGoalError(error);
  return read instanceof GoalBrowserError && read.kind === "cut-off";
}

/** Whether an error is `SIDEKICK_STALE_ELEMENT`, by its structured code or message. */
export function isStaleElementError(error: unknown): boolean {
  const read = toGoalError(error);
  return read instanceof GoalBrowserError && read.kind === "stale";
}

/** Whether an error is `SIDEKICK_TAKEOVER_REQUIRED`, by its structured code or message. */
export function isTakeoverRequiredError(error: unknown): boolean {
  return codeOf(error).code === "SIDEKICK_TAKEOVER_REQUIRED";
}

/**
 * Whether an error is a Sidekick re-attach stale refusal raised *before* any
 * Playwright action ran (`PageSession.requireRefsFromThisAttachment` in the
 * extension). Because the check runs before `runAct`, nothing was clicked or
 * typed on the page and retrying after a fresh verified look cannot double-act.
 * Anchored on "since that snapshot was taken" so mid-action refusals such as
 * `PAGE_CHANGED_MESSAGE` ("The page navigated or changed while Arc was working
 * on it") and mid-batch `continueOn` ("Arc let go of this tab, or attached to
 * it again, partway through the batch") are never retried.
 */
export function isPreActionReattachStaleError(error: unknown): boolean {
  if (!isStaleElementError(error)) {
    return false;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /attached to (?:this tab|it) again since that snapshot was taken|from before the page was attached again/i.test(
    message,
  );
}
