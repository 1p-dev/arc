/**
 * The `share-expiry` maintenance job, every ten minutes (D14; findings 3, 14,
 * 20, 21). One pass:
 *
 * - owner shares past their expiry end as `expired`, with their pending
 *   requests, and the final roster goes to everyone; member rows past theirs
 *   read as expired locally, with the files hook's close; a local ask the
 *   owner never answered in thirty days drops to expired;
 * - every owed roster to a live member is pushed again with the backoff, never
 *   given up while the share lives (finding 3); a newcomer's first ack
 *   finishes its approval; the final roster of an ended or expired share is
 *   given up seven days after it closed, as an owed leave is (S2);
 * - each refusal owed one more attempt gets it, and is then settled whatever
 *   the outcome (finding 21); a first attempt a restart lost is made;
 * - an owed leave is tried again, given up after seven days.
 *
 * The owed calls go through the same detached sender the acts start
 * (`deliveries.ts`), one run per share, queued behind a run already going.
 *
 * The `chat` kind expires by state alone, with no roster (U9). A read-only
 * copy past its expiry is deleted with its snapshot. A failed pass
 * throws, so Background Tasks counts it.
 */

import { db, type Row } from "../a2a/store/rows.js";
import { registerMaintenanceJob } from "../gateway/maintenance-scheduler.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { decideExpiry } from "./decide.js";
import { runShareDeliveries } from "./deliveries.js";
import {
  addShareDeliveryCounts,
  emptyShareDeliveryCounts,
  shareDeliveryCountFields,
  shareDeliveryCountTotal,
  type ShareDeliveryCounts,
} from "./delivery-counts.js";
import { emitSharesChanged } from "./events.js";
import { shareFilesHooks } from "./files-hooks.js";
import { closeOwnedShare } from "./membership.js";
import { sweepExpiredReadonlyCopies } from "./readonly/arm.js";
import { listOwedShareRefusals } from "./store-requests.js";
import { listOwedRosterPushes } from "./store-roster.js";
import { rowToShare, type ShareRecord } from "./store-rows.js";
import { getShareByLocalId, runShareTransaction, updateShareInTransaction } from "./store.js";
import { SHARE_REFUSAL_MAX_ATTEMPTS, SHARE_SWEEP_INTERVAL_MS } from "./types.js";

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

/** What one pass did: the shares it expired, and every owed call by how it came out. */
export type ShareSweepCounts = { expired: number } & ShareDeliveryCounts;

export async function runShareSweep(now: number = Date.now()): Promise<ShareSweepCounts> {
  const counts: ShareSweepCounts = { expired: 0, ...emptyShareDeliveryCounts() };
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
    // A share closed here by the clock gets what any other close does: its
    // transfers revoked, Always cleared, its waiting cards and their bells down.
    // The owner's final roster, when it comes, finds the row closed and changes
    // nothing, so this is the one chance (the Opus review of the live fixes, R1).
    await shareFilesHooks().onShareEnded({ shareLocalId: localId });
    const share = getShareByLocalId(localId);
    emitSharesChanged({ shareId: share?.shareId, sessionKey: share?.localSessionKey ?? share?.askedFromSessionKey });
    counts.expired += 1;
  }
  // A read-only copy past its expiry is deleted, snapshot and row, as End does.
  counts.expired += await sweepExpiredReadonlyCopies(now);
  // Every share that owes something, delivered by the same sender the acts
  // start, queued behind any run of theirs still going (deliveries.ts).
  const owing = new Set<string>([
    ...listOwedRosterPushes(now).map((member) => member.shareLocalId),
    ...listOwedShareRefusals(SHARE_REFUSAL_MAX_ATTEMPTS).map((request) => request.shareLocalId),
    ...owedLeaves(now).map((share) => share.localId),
  ]);
  for (const shareLocalId of owing) {
    addShareDeliveryCounts(counts, await runShareDeliveries(shareLocalId, now, { sweep: true }));
  }
  if (counts.expired + shareDeliveryCountTotal(counts) > 0) {
    // Each owed call by how it came out, never by having been tried (the
    // second live journey, O3; the Opus review of the live fixes, R3).
    log.info(`evt=share-sweep expired=${counts.expired} ${shareDeliveryCountFields(counts)}`);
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
