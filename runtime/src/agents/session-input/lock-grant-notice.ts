/**
 * What is said when the queue gave up on telling a session that a lock is its own, and the lock was passed on
 * (`locks/undelivered-grant.ts`): a line in the session's chat, and a notice to its lead. Both name the lock.
 */

import type { AgentRunWorkKind } from "../../infra/agent-run-work.js";
import { lockGrantClaimId, passedOnLockText } from "../../locks/notice.js";
import { readLockRow } from "../../locks/store.js";
import { grantWasNotDelivered, type LockRow } from "../../locks/types.js";
import { cleanTagLabel } from "../../sessions/session-label.js";
import { SENDER_NOTICE_ENTRY_TYPE } from "./sender-notice.js";
import { stoppedAfterPhrase } from "./stopped-partway-notice.js";
import type { DeliverSessionInputParams, QueuedSessionInput } from "./types.js";

/** The lock claim this item's grant was for, regardless of whether it was passed on. */
export function lockClaimOf(item: QueuedSessionInput): LockRow | undefined {
  try {
    const claimId = lockGrantClaimId(item.payload.input);
    return claimId ? readLockRow(claimId) : undefined;
  } catch {
    return undefined;
  }
}

/** The claim this item's grant was for, when the lock was passed on because the grant could not be delivered. */
export function passedOnLockOf(item: QueuedSessionInput): LockRow | undefined {
  const row = lockClaimOf(item);
  return row && grantWasNotDelivered(row) ? row : undefined;
}

/** The line for the chat of the session that was next. */
export function passedOnLockChatText(claim: LockRow): string {
  return passedOnLockText([claim.resource]);
}

/**
 * The lead's notice. The error stays out of it, since a harness's words may come from anywhere; the chat it names has
 * it. It carries no lock data, so its own failure passes no lock on.
 */
export function passedOnLockLeadNotice(params: {
  item: QueuedSessionInput;
  claim: LockRow;
  attempts: number;
  leadSessionKey: string;
  sessionLabel?: string;
}): DeliverSessionInputParams {
  const { item, claim, attempts } = params;
  const who = cleanTagLabel(params.sessionLabel) || item.sessionKey;
  return {
    sessionKey: params.leadSessionKey,
    idempotencyKey: `${item.deliveryId}:lock-passed-on`,
    input: {
      kind: "system",
      type: SENDER_NOTICE_ENTRY_TYPE,
      severity: "warn",
      text:
        `The lock ${JSON.stringify(claim.resource)} came free for ${who} (session ${item.sessionKey}), but it could ` +
        `not be told after ${attempts} ${attempts === 1 ? "try" : "tries"}, so the lock was passed on. It does not ` +
        "hold the lock and no longer waits for it. Its chat has the error. Once it can be reached, have it queue " +
        "again if it still needs the lock.",
      data: {
        source: "lock",
        deliveryId: item.deliveryId,
        targetSessionKey: item.sessionKey,
        resource: claim.resource,
        attempts,
      },
    },
  };
}

/** Target-chat line when a lock-grant turn stopped partway so the lock was not passed on automatically. */
export function stoppedPartwayLockChatText(claim: LockRow, work: AgentRunWorkKind): string {
  return (
    `The turn for lock ${JSON.stringify(claim.resource)} stopped partway ${stoppedAfterPhrase(work)}. ` +
    "Arc won't run it again or pass the lock on automatically; check whether the work finished and release the lock when done."
  );
}

/** Lead notice when a lock-grant turn stopped partway so the lock may still be held until released or expired. */
export function stoppedPartwayLockLeadNotice(params: {
  item: QueuedSessionInput;
  claim: LockRow;
  attempts: number;
  leadSessionKey: string;
  sessionLabel?: string;
  work: AgentRunWorkKind;
}): DeliverSessionInputParams {
  const { item, claim, attempts, work } = params;
  const who = cleanTagLabel(params.sessionLabel) || item.sessionKey;
  return {
    sessionKey: params.leadSessionKey,
    idempotencyKey: `${item.deliveryId}:lock-stopped-partway`,
    input: {
      kind: "system",
      type: SENDER_NOTICE_ENTRY_TYPE,
      severity: "warn",
      text:
        `The lock ${JSON.stringify(claim.resource)} was granted to ${who} (session ${item.sessionKey}), ` +
        `and its turn stopped partway ${stoppedAfterPhrase(work)}. Arc did not repeat the turn or pass the lock on ` +
        "automatically, so that session may still hold the lock until it releases it or the lease expires. " +
        "Check that session or release/break the lock if waiters are blocked.",
      data: {
        source: "lock",
        deliveryId: item.deliveryId,
        targetSessionKey: item.sessionKey,
        resource: claim.resource,
        stoppedPartway: work,
        attempts,
      },
    },
  };
}
