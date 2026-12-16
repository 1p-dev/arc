import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { lockGrantClaimIdFromMessage } from "../../../locks/notice.js";
import { isLockClaimHeld } from "../../../locks/store.js";
import { dropPendingMidTurnSteerByRef, failPendingMidTurnSteerByRef } from "../../steering-pending.js";
import { log } from "../logger.js";

type PendingMessageQueueLike = {
  drain?: () => AgentMessage[];
};

type SteeringDrainAgent = {
  steeringQueue?: PendingMessageQueueLike;
};

/**
 * Filter stale `lock` `granted` messages out of pi's `steeringQueue.drain()`
 * right at the tool-call seam before they enter the model's context or the
 * transcript (T-1210).
 *
 * Installed innermost (before `reply-time-context`, `attachPinnedFiles`, and
 * `attachTrailingModelContext`) so that:
 * - dropping a stale grant never stalls or alters other steers in the same
 *   drain (exact order preserved);
 * - when a stale grant was the only queued steer, downstream wrappers see `[]`
 *   and emit nothing spurious;
 * - each dropped grant settles its pending steer cleanly (`onDropped` ->
 *   `dropped` receipt), and a DB check failure fails closed (`onLost` ->
 *   retry) without ever delivering an unverified grant.
 */
export function installStaleLockGrantDrainGuard(
  agent: unknown,
  opts?: {
    isLockClaimHeld?: (claimId: string, nowMs: number) => boolean;
    now?: () => number;
  },
): () => void {
  const steeringQueue = (agent as SteeringDrainAgent | null | undefined)?.steeringQueue;
  if (!steeringQueue || typeof steeringQueue.drain !== "function") {
    return () => {};
  }
  const originalDrain = steeringQueue.drain;
  const checkClaimHeld = opts?.isLockClaimHeld ?? isLockClaimHeld;
  const now = opts?.now ?? Date.now;

  const wrappedDrain = (): AgentMessage[] => {
    const messages = originalDrain.call(steeringQueue);
    if (messages.length === 0) {
      return messages;
    }
    let kept: AgentMessage[] | undefined;
    for (let i = 0; i < messages.length; i += 1) {
      const message = messages[i];
      const claimId = lockGrantClaimIdFromMessage(message);
      if (!claimId) {
        kept?.push(message);
        continue;
      }
      let held: boolean;
      try {
        held = checkClaimHeld(claimId, now());
      } catch (error) {
        // Fail closed: never hand an unverified lock grant to the model.
        // Settle the pending steer as lost so session-input retries after backoff.
        kept ??= messages.slice(0, i);
        log.warn(
          `evt=embedded-steer-lock-check-failed claim=${claimId} error=${error instanceof Error ? error.message : String(error)}`,
        );
        failPendingMidTurnSteerByRef(message, "ended");
        continue;
      }
      if (held) {
        kept?.push(message);
        continue;
      }
      kept ??= messages.slice(0, i);
      log.info(`evt=embedded-steer-dropped reason=stale-lock-grant claim=${claimId}`);
      dropPendingMidTurnSteerByRef(message);
    }
    return kept ?? messages;
  };

  steeringQueue.drain = wrappedDrain;
  return () => {
    if (steeringQueue.drain === wrappedDrain) {
      steeringQueue.drain = originalDrain;
    }
  };
}
