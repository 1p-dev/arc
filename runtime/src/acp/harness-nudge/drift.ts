/**
 * Periodic drift reminder for coding harness workers in an arc (Frank, 2 Dec 2026): every `DRIFT_EVERY_STEPS`
 * assistant steps (tool calls or replies) across a session, steer a short fixed reminder without quoting, restating,
 * or linking the task. Kept separate from the memory-search nudges (`rules.ts`): own counter, own ledger, own message,
 * and never sent at the same seam as a memory or compaction nudge.
 */

import { isAcpSessionKey } from "../../routing/session-key.js";
import { buildHarnessSystemNoticeMarker } from "../harness-system-notice.js";

/** Assistant steps (tool calls or replies) between drift reminders, repeating. */
export const DRIFT_EVERY_STEPS = 200;

/** Rule identifier used in logs and the chat notice row's metadata. */
export const DRIFT_NUDGE_RULE_ID = "drift" as const;

/** Notice type in Arc's system-notice tag (`buildHarnessSystemNoticeMarker`). */
export const DRIFT_NUDGE_NOTICE = "drift-check";

/** Exact drift reminder text (Frank, 2 Dec 2026); never quotes, restates, or links the task. */
export const DRIFT_NUDGE_TEXT =
  "LLMs often drift off target after long periods of work, forget their original task, have you done that? If so, please correct";

/** Persisted/live drift progress for one harness session. */
export type HarnessDriftState = {
  /** Cumulative assistant steps (tool calls and reply segments) recorded for this session. */
  steps: number;
  /** Highest `DRIFT_EVERY_STEPS` bucket (`Math.floor(steps / DRIFT_EVERY_STEPS)`) already nudged. */
  bucket: number;
};

/** Whether a session may receive drift reminders: an ACP harness session belonging to an arc, never an agent session. */
export function isDriftNudgeEligible(sessionKey: string, inArc: boolean): boolean {
  return inArc && isAcpSessionKey(sessionKey);
}

/** The 200-step bucket that `steps` has reached (0 below 200, 1 at 200..399, 2 at 400..599, ...). */
export function driftBucketForSteps(steps: number): number {
  return steps >= DRIFT_EVERY_STEPS ? Math.floor(steps / DRIFT_EVERY_STEPS) : 0;
}

/** Whether a drift reminder is due now for a session's cumulative steps and last nudged bucket. */
export function isDriftNudgeDue(steps: number, nudgedBucket: number): boolean {
  return driftBucketForSteps(steps) > nudgedBucket;
}

/** What the harness reads: exact `DRIFT_NUDGE_TEXT` under Arc's standard system-notice tag. */
export function harnessDriftNudgeText(): string {
  return `${buildHarnessSystemNoticeMarker(DRIFT_NUDGE_NOTICE)} ${DRIFT_NUDGE_TEXT}`;
}
