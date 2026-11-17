/**
 * The check the gate calls on every request a seat key makes (`gate.ts`):
 * the operator's switch, the key's own expiry, its claim (held, shared, by its
 * own holder, not timed out), a halt on its holder, that the holder's session
 * still exists, and that its agent is still a local one here (not jailed,
 * deleted or a peer's), read live each time.
 * A definite no ends the key for good (`end.ts`), so the next request is
 * refused by the gate's one-row read without asking again. A read that fails
 * refuses this request and ends nothing: a harness is not cut off for good by
 * a storage hiccup, and is not let through by one either.
 */

import { createSubsystemLogger } from "../logging/subsystem.js";
import { decideSeatKeyStanding, type SeatKeyStanding } from "./decide.js";
import { seatKeyDeps } from "./deps.js";
import { endAllSeatKeys, endSeatKey } from "./end.js";
import { holdsHarnessSessionKey, releaseHarnessSessionKeyById } from "./harness-session-registry.js";
import { decideHarnessSessionSeatStanding, isHarnessSessionSeat } from "./harness-session-seat.js";
import { seatKeysAllowed } from "./switch.js";
import type { SeatKeyRow } from "./types.js";

const log = createSubsystemLogger("seat-keys");

/** The verdict on one seat key at `now`, from live reads. Throws when a read fails. */
export function readSeatKeyStanding(seat: SeatKeyRow, now: number): SeatKeyStanding {
  const deps = seatKeyDeps();
  const session = deps.session(seat.sessionKey);
  if (isHarnessSessionSeat(seat)) {
    // A harness session's own seat stands on the session and on this gateway holding its token, not on a claim.
    return decideHarnessSessionSeatStanding({
      seat,
      now,
      held: holdsHarnessSessionKey(seat.keyId),
      sessionExists: session.exists,
      haltedAt: session.haltedAt,
      acpAgent: session.acpAgent,
    });
  }
  return decideSeatKeyStanding({
    seat,
    now,
    switchOn: seatKeysAllowed(deps.loadConfig()),
    claim: deps.claimsOn(seat.resource).find((row) => row.id === seat.claimId),
    haltedAt: session.haltedAt,
    sessionExists: session.exists,
    agent: deps.agentStatus(seat.agentId),
  });
}

export function checkSeatKeyStanding(seat: SeatKeyRow, now: number): boolean {
  let verdict: SeatKeyStanding;
  try {
    verdict = readSeatKeyStanding(seat, now);
  } catch (error) {
    log.warn(`evt=seat-key-check-failed key=${seat.keyId} error=${String(error)}`);
    return false;
  }
  if (verdict.stands) {
    return true;
  }
  log.info(`evt=seat-key-refused key=${seat.keyId} resource=${seat.resource} reason=${verdict.reason}`);
  // A harness session's ended key is not handed to its next process: the session's next start makes a new one.
  if (isHarnessSessionSeat(seat)) {
    releaseHarnessSessionKeyById(seat.keyId);
  }
  // The switch is the installation's, not this key's: seeing it off once ends
  // every seat key, so none survives to work again if it is turned back on.
  const ending =
    verdict.reason === "switch-off" ? endAllSeatKeys("switch-off") : endSeatKey(seat.keyId, verdict.reason);
  void ending.catch((error: unknown) => {
    log.warn(`evt=seat-key-end-failed key=${seat.keyId} error=${String(error)}`);
  });
  return false;
}
