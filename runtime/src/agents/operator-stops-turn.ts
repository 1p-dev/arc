import { makeAbortReason } from "./abort-reason.js";
import { queuePendingChatAbortPersistence } from "./pi-embedded-runner/chat-abort-persistence.js";
import { abortEmbeddedPiRunFor, operatorMayInterruptEmbeddedRun } from "./pi-embedded-runner/runs.js";

/**
 * Stop the turn that refused the operator's own message, so the message takes a turn of its own at once instead of
 * waiting behind a turn it may not join (a contact-held turn, a scheduled task's run). The caller has checked that the
 * message is the operator's. False when that turn may not be stopped (`operatorMayInterruptEmbeddedRun`) or is gone.
 *
 * Stopped as Stop stops a run, for the reason that a newer message replaced it: the runner reads the reason, so the
 * turn ends as interrupted ("Response interrupted: replaced by a newer message"), not as a failed request.
 */
export function stopTurnForOperatorMessage(sessionId: string, sessionKey?: string): boolean {
  if (!operatorMayInterruptEmbeddedRun(sessionId, sessionKey)) {
    return false;
  }
  const stopped = abortEmbeddedPiRunFor(sessionId, makeAbortReason("superseded"), (stopping) => {
    const stoppingKey = stopping.sessionKey ?? sessionKey;
    if (stopping.runId && stoppingKey) {
      queuePendingChatAbortPersistence({
        runId: stopping.runId,
        sessionId,
        sessionKey: stoppingKey,
        abortOrigin: "rpc",
        abortReason: "superseded",
      });
    }
  });
  return stopped !== undefined;
}
