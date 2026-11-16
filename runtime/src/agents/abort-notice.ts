/**
 * The typed marker on a "[Response interrupted ...]" transcript notice.
 *
 * Two writers leave that assistant-role row: the Stop path
 * (`pi-embedded-runner/chat-abort-persistence.ts`) and the interrupted-turn
 * closer (`pi-embedded-runner/run/interrupted-turn.ts`). The row's text is for
 * the model. The chat draws its own short line from this marker, so the model's
 * wording never reaches the person reading the chat, and rewording it cannot
 * change what they see.
 *
 * The UI cannot import this module. Its copy of the reasons is
 * `ui/src/lib/abort-notice.ts`, pinned by `abort-notice.ui-parity.test.ts`.
 */

import { type SystemEntryMeta, type SystemSeverity, systemForwardingPolicy } from "../sessions/system-entry.js";
import { ABORT_REASONS, type AbortReason } from "./abort-reason.js";

/**
 * Why the closer found a turn with no reply. `gateway_restart`: a
 * gateway-restart entry sits between the unanswered message and the closer.
 * `run_ended`: nothing in the transcript says why the run ended.
 */
export const INTERRUPTED_TURN_REASONS = ["gateway_restart", "run_ended"] as const;
export type InterruptedTurnReason = (typeof INTERRUPTED_TURN_REASONS)[number];

export type AbortNoticeReason = AbortReason | InterruptedTurnReason;

/** Every reason a notice can carry, for the UI's lines to be pinned against. */
export const ABORT_NOTICE_REASONS: readonly AbortNoticeReason[] = [...ABORT_REASONS, ...INTERRUPTED_TURN_REASONS];

/**
 * The closer's rollup key. A closer written before the marker existed carries
 * this key and no `data`, so the chat reads it to recognize those rows.
 */
export const INTERRUPTED_TURN_ROLLUP_KEY = "interrupted-turn";

export function buildAbortNoticeSystemMeta(params: {
  reason: AbortNoticeReason;
  severity: SystemSeverity;
  /** When the response was cut off, in epoch milliseconds. Left out when nothing recorded it. */
  interruptedAt?: number;
  rollupKey?: string;
}): SystemEntryMeta {
  return {
    type: "abort",
    severity: params.severity,
    forwardToModel: systemForwardingPolicy("abort").forwardToModel,
    ...(params.rollupKey ? { rollupKey: params.rollupKey } : {}),
    data: {
      reason: params.reason,
      ...(params.interruptedAt !== undefined ? { interruptedAt: params.interruptedAt } : {}),
    },
  };
}
