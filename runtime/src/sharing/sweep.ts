/**
 * The `share-expiry` maintenance job, every ten minutes (D14; findings 3, 14,
 * 20, 21). One pass:
 *
 * - owner shares past their expiry end as `expired`, with their pending
 *   requests, and the final roster goes to everyone; member rows past theirs
 *   read as expired locally; a local ask the owner never answered in thirty
 *   days drops to expired;
 * - every owed roster to a live member is pushed again with the backoff, never
 *   given up while the share lives (finding 3); a newcomer's first ack
 *   finishes its approval; the final roster of an ended or expired share is
 *   given up seven days after it closed, as an owed leave is (S2);
 * - each refusal owed one more attempt gets it, and is then settled whatever
 *   the outcome (finding 21);
 * - an owed leave is tried again, given up after seven days.
 *
 * The `chat` kind expires by state alone, with no roster (U9). A failed pass
 * throws, so Background Tasks counts it.
 */

import { db, type Row } from "../a2a/store/rows.js";
import { registerMaintenanceJob } from "../gateway/maintenance-scheduler.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { deliverShareRefusal, onNewMemberAcked } from "./answer.js";
import { decideExpiry } from "./decide.js";
import { emitSharesChanged } from "./events.js";
import { closeOwnedShare, deliverOwedLeave } from "./membership.js";
import { giveUpRosterPush, pushRosterTo } from "./roster-push.js";
import { listOwedShareRefusals } from "./store-requests.js";
import { listOwedRosterPushes } from "./store-roster.js";
import { rowToShare, type ShareRecord } from "./store-rows.js";
import { getShareByLocalId, runShareTransaction, updateShareInTransaction } from "./store.js";
import { SHARE_LEAVE_GIVE_UP_MS, SHARE_REFUSAL_MAX_ATTEMPTS, SHARE_SWEEP_INTERVAL_MS } from "./types.js";

const log = createSubsystemLogger("sharing");

function liveRows(): ShareRecord[] {
  return (db().prepare("SELECT * FROM shares WHERE state IN ('active', 'asked')").all() as Row[])
    .map(rowToShare)
    .filter((share): share is ShareRecord => share !== null);
}

function owedLeaves(now: number): ShareRecord[] {
  return (
    db()
      .prepare(
        "SELECT * FROM shares WHERE role = 'member' AND state = 'left' AND leave_settled_at IS NULL AND leave_next_at IS NOT NULL AND leave_next_at <= ?",
      )
      .all(now) as Row[]
  )
    .map(rowToShare)
    .filter((share): share is ShareRecord => share !== null);
}

export async function runShareSweep(
  now: number = Date.now(),
): Promise<{ expired: number; pushed: number; refusals: number; leaves: number }> {
  const counts = { expired: 0, pushed: 0, refusals: 0, leaves: 0 };
  const decision = decideExpiry(liveRows(), now);
  for (const localId of decision.expireOwned) {
    const share = getShareByLocalId(localId);
    if (share) {
      await closeOwnedShare(share, "expired", "system", now);
      counts.expired += 1;
    }
  }
  for (const localId of [...decision.expireMember, ...decision.expireAsked]) {
    await runShareTransaction((database) =>
      updateShareInTransaction(database, localId, { state: "expired", endedAt: now }, now),
    );
    const share = getShareByLocalId(localId);
    emitSharesChanged({ shareId: share?.shareId, sessionKey: share?.localSessionKey ?? share?.askedFromSessionKey });
    counts.expired += 1;
  }
  for (const member of listOwedRosterPushes(now)) {
    const share = getShareByLocalId(member.shareLocalId);
    if (!share || (share.state !== "active" && share.state !== "ended" && share.state !== "expired")) {
      continue;
    }
    if (share.state !== "active" && now - (share.endedAt ?? now) >= SHARE_LEAVE_GIVE_UP_MS) {
      await giveUpRosterPush(share, member.participantId);
      continue;
    }
    const firstAck = member.ackedRosterNumber === 0;
    if ((await pushRosterTo(share, member, { now })) && firstAck && share.state === "active") {
      await onNewMemberAcked(share, member.participantId, now);
    }
    counts.pushed += 1;
  }
  for (const request of listOwedShareRefusals(SHARE_REFUSAL_MAX_ATTEMPTS)) {
    const share = getShareByLocalId(request.shareLocalId);
    if (share && request.refusalAttempts >= 1) {
      await deliverShareRefusal(share, request, now, true);
      counts.refusals += 1;
    }
  }
  for (const share of owedLeaves(now)) {
    await deliverOwedLeave(share, now);
    counts.leaves += 1;
  }
  if (counts.expired + counts.pushed + counts.refusals + counts.leaves > 0) {
    log.info(
      `evt=share-sweep expired=${counts.expired} pushed=${counts.pushed} refusals=${counts.refusals} leaves=${counts.leaves}`,
    );
  }
  return counts;
}

export function registerShareSweep(): () => void {
  return registerMaintenanceJob({
    name: "share-expiry",
    label: "Shared files upkeep",
    description:
      "Ends shares past their expiry, re-sends rosters members missed, and settles owed refusals and leaves.",
    intervalMs: SHARE_SWEEP_INTERVAL_MS,
    run: async () => {
      await runShareSweep();
    },
  });
}
