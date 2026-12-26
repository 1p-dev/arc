/**
 * Why a run failed, for the code in this process that waits for it.
 *
 * `agent.wait` answers everybody without the owner's rights with the neutral sentence, Arc's own connections included:
 * nothing a connection sends or is marked with asks for more. The full reason stays here, in memory, and Arc's own
 * waiting code reads it with a function call. It is as short-lived as the answers `agent.wait` gives from: after a
 * restart, or in another process, a waiter has the sentence it was answered with.
 */

import { hasModelWalkErrorText } from "../sessions/owner-failure-redaction.js";
import { leadOwnerFailure } from "../sessions/owner-failure-text.js";
import { resolveGlobalMap } from "../shared/global-singleton.js";

const KEPT_MS = 10 * 60_000;
const MAX_KEPT = 1_000;

/** Shared by every copy of this module a bundle holds. */
const reasons = resolveGlobalMap<string, { reason: string; at: number }>(Symbol.for("player-one.runFailureReasons"));

/** Called where `agent.wait` answers, with how the run ended. */
export function keepRunFailureReason(
  runId: string,
  run: { status: string; error?: string; ownerFailure?: boolean },
): void {
  reasons.delete(runId);
  if (run.status !== "error" || !run.error || (run.ownerFailure !== true && !hasModelWalkErrorText(run.error))) {
    return;
  }
  const now = Date.now();
  // In the order they were kept, so the first one young enough ends the search.
  for (const [id, kept] of reasons) {
    if (now - kept.at <= KEPT_MS && reasons.size < MAX_KEPT) {
      break;
    }
    reasons.delete(id);
  }
  reasons.set(runId, { reason: run.error, at: now });
}

/**
 * The full reason a run failed, led (`leadOwnerFailure`) so that a reader without the owner's rights is given the
 * neutral sentence later; else the error the waiter was answered with. For text only the owner, or an inside chat, reads.
 */
export function ownRunFailureReason(runId: string, answered: string | undefined): string | undefined {
  const kept = reasons.get(runId);
  return kept ? leadOwnerFailure(kept.reason) : answered;
}
