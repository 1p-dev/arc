/**
 * A machine seat key as the API keys page shows it beside its key (`apikeys.list`): which machine, whose seat, for
 * which team and task, and whether and why it ended. Only keys an older build made are shown, and each is ended
 * (`standing.ts`, `retired`); a harness session's own key is not listed. Ids and names only; there is no secret here
 * to leave out, since the page never had one.
 */

import { machineNameOfSeat } from "../canon/machine-seat.js";
import { SEAT_KEY_LIMITS, type SeatKeyEndReason, type SeatKeyRow } from "./types.js";

export type SeatKeyView = {
  resource: string;
  machine: string;
  claimId: string;
  sessionKey: string;
  agentId: string;
  /** The arc division the holder was in (the claim's stored `arcTeam`). */
  division?: string;
  task?: string;
  endedAt?: number;
  endReason?: SeatKeyEndReason;
};

export function seatKeyView(seat: SeatKeyRow): SeatKeyView {
  return {
    resource: seat.resource,
    machine: machineNameOfSeat(seat.resource) ?? seat.resource,
    claimId: seat.claimId,
    sessionKey: seat.sessionKey,
    agentId: seat.agentId,
    ...(seat.arcTeam ? { division: seat.arcTeam } : {}),
    ...(seat.task ? { task: seat.task } : {}),
    ...(seat.endedAt === undefined ? {} : { endedAt: seat.endedAt, endReason: seat.endReason }),
  };
}

/**
 * Whether a seat key is still listed on the API keys page: while it works, and
 * for `SEAT_KEY_LIMITS.listedAfterEndMs` after it stopped, so the page says why
 * it ended and then lets it go. Its rows stay, so the call log keeps naming
 * the key.
 */
export function seatKeyListed(
  seat: SeatKeyRow,
  key: { revokedAt: number | null; expiresAt: number | null },
  now: number,
): boolean {
  const lapsedAt = key.expiresAt !== null && key.expiresAt <= now ? key.expiresAt : undefined;
  const stoppedAt = seat.endedAt ?? key.revokedAt ?? lapsedAt;
  return stoppedAt === undefined || now - stoppedAt < SEAT_KEY_LIMITS.listedAfterEndMs;
}
