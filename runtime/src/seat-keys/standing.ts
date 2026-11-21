/**
 * The check the gate calls on every request a seat key makes (`gate.ts`), and the sweep's at boot and every minute
 * (`boot.ts`). A harness session's key stands on its session and on this gateway holding its token
 * (`harness-session-seat.ts`), read live each time. Every other seat key is a machine seat's an older build made, and
 * that route is gone (harness agents plan, "Today's routes"): it never stands again, and is ended as `retired`.
 * A definite no ends the key for good (`end.ts`), so the next request is refused by the gate's one-row read without
 * asking again. A read that fails refuses this request and ends nothing: a harness is not cut off for good by a
 * storage hiccup, and is not let through by one either.
 */

import { createSubsystemLogger } from "../logging/subsystem.js";
import { seatKeyDeps } from "./deps.js";
import { endSeatKey } from "./end.js";
import { holdsHarnessSessionKey, releaseHarnessSessionKeyById } from "./harness-session-registry.js";
import {
  decideHarnessSessionSeatStanding,
  type HarnessSessionSeatStanding,
  isHarnessSessionSeat,
} from "./harness-session-seat.js";
import type { SeatKeyRow } from "./types.js";

const log = createSubsystemLogger("seat-keys");

export type SeatKeyStanding = HarnessSessionSeatStanding;

/** The verdict on one seat key at `now`, from live reads. Throws when a read fails. */
export function readSeatKeyStanding(seat: SeatKeyRow, now: number): SeatKeyStanding {
  if (!isHarnessSessionSeat(seat)) {
    // Decided on the row alone, before any read: a machine seat's key is refused whatever its seat and holder say.
    return seat.endedAt !== undefined
      ? { stands: false, reason: seat.endReason ?? "seat-gone" }
      : { stands: false, reason: "retired" };
  }
  const session = seatKeyDeps().session(seat.sessionKey);
  return decideHarnessSessionSeatStanding({
    seat,
    now,
    held: holdsHarnessSessionKey(seat.keyId),
    sessionExists: session.exists,
    haltedAt: session.haltedAt,
    acpAgent: session.acpAgent,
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
  void endSeatKey(seat.keyId, verdict.reason).catch((error: unknown) => {
    log.warn(`evt=seat-key-end-failed key=${seat.keyId} error=${String(error)}`);
  });
  return false;
}
