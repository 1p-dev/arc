/**
 * A lock granted to a session that could not be told (`agents/session-input/service.ts` gives an input up after its
 * tries: a harness whose computer stays away, a chat whose every model fails).
 *
 * The session does not know that it holds the lock, so the claim ends here and the next in line is served, instead of
 * everyone waiting for the time-out. The row says why it ended (`GRANT_NOT_DELIVERED`), which is what the session and
 * its lead are told from.
 *
 * A claim its session has renewed since the grant is left alone: a session that claims again is told that it holds the
 * lock by the answer.
 */

import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveMachineSeatLimitForResource } from "../machines/seat-limit.js";
import { releaseRow, settleResource } from "./decide.js";
import { lockServiceState as state } from "./service-state.js";
import { changeResource, readLockRow } from "./store.js";
import { afterLockChange, type EndedHeldLockClaim } from "./sweeper.js";
import { GRANT_NOT_DELIVERED } from "./types.js";

const log = createSubsystemLogger("locks");

/** End the claim `claimId` if its session was never told of it, and serve the queue. True when it was ended here. */
export async function giveUpUndeliveredGrant(claimId: string): Promise<boolean> {
  const claim = readLockRow(claimId);
  if (claim?.state !== "held") {
    return false;
  }
  const now = state.deps.now();
  const { endedIt, expired } = await changeResource<{ endedIt: boolean; expired: EndedHeldLockClaim[] }>(
    claim.resource,
    (rows) => {
      // Read again under the change: the claim may have ended or been renewed since.
      const own = rows.find((row) => row.id === claimId && row.state === "held" && row.updatedAt === row.grantedAt);
      if (!own || own.expiresAt <= now) {
        return { write: {}, result: { endedIt: false, expired: [] } };
      }
      const settled = settleResource(
        rows.filter((row) => row.id !== claimId),
        now,
        undefined,
        resolveMachineSeatLimitForResource(claim.resource),
      );
      return {
        write: { update: [{ ...releaseRow(own, now), endNote: GRANT_NOT_DELIVERED }, ...settled] },
        result: {
          endedIt: true,
          expired: settled
            .filter((row) => row.state === "ended" && row.endReason === "expired")
            .map((row) => ({ id: row.id, sessionKey: row.sessionKey })),
        },
      };
    },
  );
  if (!endedIt) {
    return false;
  }
  log.info(`evt=lock-grant-given-up resource=${claim.resource} claim=${claimId} session=${claim.sessionKey}`);
  // The grant's own delivery is being discarded by the caller, so there is none to cancel for this claim.
  await afterLockChange(expired, [claim.resource]);
  return true;
}
