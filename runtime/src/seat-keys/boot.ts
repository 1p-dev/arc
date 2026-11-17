/**
 * What the gateway wires at boot for the seat keys, and takes away at
 * shutdown: the per-request check (`gate.ts`), the vault remover (`end.ts`),
 * the lock pool's claim-ended hook (`locks/claim-ended.ts`), so a key ends the
 * moment its seat does, and a sweep every `SEAT_KEY_LIMITS.sweepEveryMs`.
 *
 * The sweep ends every live key that no longer stands with no request needed:
 * the one case nothing else hears is the operator's switch turned off by a
 * plain config write (or a hand edit) and back on before any key was used,
 * which would otherwise leave those keys working. The first sweep, at boot,
 * also ends a key a crash left half made (no vault item), and removes the
 * vault items a restart left behind. Started before the lock service, so the
 * time-outs its first tick settles are heard.
 */

import { onLockClaimEnded } from "../locks/claim-ended.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { seatKeyDeps } from "./deps.js";
import { drainSeatKeyVaultRemovals, endSeatKey, endSeatKeysOfClaim, setSeatKeyVaultRemover } from "./end.js";
import { setSeatKeyStandingCheck } from "./gate.js";
import { isHarnessSessionSeat } from "./harness-session-seat.js";
import { checkSeatKeyStanding, readSeatKeyStanding } from "./standing.js";
import { listLiveSeatKeys } from "./store.js";
import { SEAT_KEY_LIMITS, type SeatKeyRow } from "./types.js";

const log = createSubsystemLogger("seat-keys");

/** Check one live key and end it if it no longer stands. Never throws. */
async function sweepOne(seat: SeatKeyRow, now: number, atBoot: boolean): Promise<boolean> {
  try {
    // A machine seat's key with no vault item was left half made. A harness session's key never has one: at boot its
    // token is gone with the gateway that held it, and the standing check below ends it for that.
    if (atBoot && seat.vaultItemId === "" && !isHarnessSessionSeat(seat)) {
      return await endSeatKey(seat.keyId, "failed", now);
    }
    const verdict = readSeatKeyStanding(seat, now);
    return !verdict.stands && (await endSeatKey(seat.keyId, verdict.reason, now));
  } catch (error) {
    log.warn(`evt=seat-key-sweep-failed key=${seat.keyId} error=${String(error)}`);
    return false;
  }
}

/**
 * End every live key that no longer stands, then drain the vault removals.
 * `atBoot` also ends the keys a crash left half made: at boot no making is in
 * flight. Never throws.
 */
export async function sweepSeatKeys(opts: { atBoot?: boolean } = {}): Promise<number> {
  let ended = 0;
  try {
    const now = seatKeyDeps().now();
    for (const seat of listLiveSeatKeys()) {
      if (await sweepOne(seat, now, opts.atBoot === true)) {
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
  const offClaimEnded = onLockClaimEnded(async (claim) => {
    await endSeatKeysOfClaim(claim);
  });
  void sweepSeatKeys({ atBoot: true });
  const timer = setInterval(() => {
    void sweepSeatKeys();
  }, SEAT_KEY_LIMITS.sweepEveryMs);
  timer.unref?.();
  return () => {
    clearInterval(timer);
    offClaimEnded();
    setSeatKeyStandingCheck(undefined);
    setSeatKeyVaultRemover(undefined);
  };
}
