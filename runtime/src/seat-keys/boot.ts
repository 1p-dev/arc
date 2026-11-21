/**
 * What the gateway wires at boot for the seat keys, and takes away at shutdown: the per-request check (`gate.ts`),
 * the vault remover (`end.ts`), and a sweep every `SEAT_KEY_LIMITS.sweepEveryMs`.
 *
 * The sweep ends every live key that no longer stands with no request needed. The first, at boot, ends the harness
 * session keys the last gateway held (their tokens went with it), and every machine seat key an older build left live,
 * as `retired`, so the API keys page shows each one ended and why; then it removes the vault items those leave behind.
 */

import { createSubsystemLogger } from "../logging/subsystem.js";
import { seatKeyDeps } from "./deps.js";
import { drainSeatKeyVaultRemovals, endSeatKey, setSeatKeyVaultRemover } from "./end.js";
import { setSeatKeyStandingCheck } from "./gate.js";
import { checkSeatKeyStanding, readSeatKeyStanding } from "./standing.js";
import { listLiveSeatKeys } from "./store.js";
import { SEAT_KEY_LIMITS, type SeatKeyRow } from "./types.js";

const log = createSubsystemLogger("seat-keys");

/** Check one live key and end it if it no longer stands. Never throws. */
async function sweepOne(seat: SeatKeyRow, now: number): Promise<boolean> {
  try {
    const verdict = readSeatKeyStanding(seat, now);
    return !verdict.stands && (await endSeatKey(seat.keyId, verdict.reason, now));
  } catch (error) {
    log.warn(`evt=seat-key-sweep-failed key=${seat.keyId} error=${String(error)}`);
    return false;
  }
}

/** End every live key that no longer stands, then drain the vault removals. Never throws. */
export async function sweepSeatKeys(): Promise<number> {
  let ended = 0;
  try {
    const now = seatKeyDeps().now();
    for (const seat of listLiveSeatKeys()) {
      if (await sweepOne(seat, now)) {
        ended += 1;
      }
    }
  } catch (error) {
    log.warn(`evt=seat-key-sweep-failed error=${String(error)}`);
  }
  await drainSeatKeyVaultRemovals();
  return ended;
}

/** Wire the seat keys into this gateway. Returns the teardown. */
export function startSeatKeys(): () => void {
  setSeatKeyStandingCheck(checkSeatKeyStanding);
  setSeatKeyVaultRemover((seat) => seatKeyDeps().removeSecret(seat));
  void sweepSeatKeys();
  const timer = setInterval(() => {
    void sweepSeatKeys();
  }, SEAT_KEY_LIMITS.sweepEveryMs);
  timer.unref?.();
  return () => {
    clearInterval(timer);
    setSeatKeyStandingCheck(undefined);
    setSeatKeyVaultRemover(undefined);
  };
}
