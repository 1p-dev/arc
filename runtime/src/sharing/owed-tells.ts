/**
 * The two owes one call settles, sent by the detached sender
 * (`deliveries.ts`) and the sweep: the owner's refusal to an asker (finding
 * 21), and a member's leave to the owner (S2). Each answers how its call came
 * out, for the sweep's counts (the Opus review of the live fixes, R3).
 */

import { createSubsystemLogger } from "../logging/subsystem.js";
import { postShareVerbToAddress } from "./client.js";
import { nextPushAt } from "./decide.js";
import type { ShareDeliveryOutcome } from "./delivery-counts.js";
import { recordShareRefusalAttempt } from "./store-requests.js";
import type { ShareRecord, ShareRequestRecord } from "./store-rows.js";
import { runShareTransaction, updateShareInTransaction } from "./store.js";
import { SHARE_LEAVE_GIVE_UP_MS, SHARE_WIRE_VERSION } from "./types.js";

const log = createSubsystemLogger("sharing");

/**
 * Send one refusal to the asker's address; settled on success or on the last
 * attempt (finding 21), so a failed last attempt is given up and a failed
 * first one is missed.
 */
export async function deliverShareRefusal(
  share: ShareRecord,
  request: ShareRequestRecord,
  now: number,
  lastAttempt: boolean,
): Promise<ShareDeliveryOutcome> {
  const result = await postShareVerbToAddress({
    address: request.askerAddress,
    shareId: share.shareId,
    verb: "roster",
    body: { v: SHARE_WIRE_VERSION, kind: "refused", requestId: request.requestId },
    // The asker chose this address and the person refused it: no one vouched for it (LOG.md 23:55, correction 3).
    personApproved: false,
  });
  await recordShareRefusalAttempt(request.requestId, { settled: result.ok || lastAttempt, now });
  if (result.ok) {
    return "reached";
  }
  if (lastAttempt) {
    log.info(`evt=share-refusal-given-up share=${share.shareId}`);
    return "given_up";
  }
  return "missed";
}

export function isLeaveOwed(share: ShareRecord, now: number): boolean {
  return (
    share.role === "member" &&
    share.state === "left" &&
    share.leaveSettledAt === null &&
    share.leaveNextAt !== null &&
    share.leaveNextAt <= now
  );
}

/**
 * Try the owed leave once more; settled on an answer or after seven days. The
 * owner answering `not_on_roster` holds no roster row for this member any
 * more, so that answer reaches it as an accepted leave does.
 */
export async function deliverOwedLeave(share: ShareRecord, now: number): Promise<ShareDeliveryOutcome> {
  const result = await postShareVerbToAddress({
    address: share.ownerAddress,
    shareId: share.shareId,
    verb: "leave",
    body: { v: SHARE_WIRE_VERSION, at: now },
  });
  const answered = result.ok || result.reason === "not_on_roster";
  const settled = answered || now - (share.endedAt ?? now) >= SHARE_LEAVE_GIVE_UP_MS;
  await runShareTransaction((database) =>
    updateShareInTransaction(
      database,
      share.localId,
      settled
        ? { leaveSettledAt: now, leaveNextAt: null, leaveAttempts: share.leaveAttempts + 1 }
        : { leaveAttempts: share.leaveAttempts + 1, leaveNextAt: nextPushAt(share.leaveAttempts, now) },
      now,
    ),
  );
  if (!answered && settled) {
    log.info(`evt=share-leave-given-up share=${share.shareId}`);
  }
  return answered ? "reached" : settled ? "given_up" : "missed";
}
