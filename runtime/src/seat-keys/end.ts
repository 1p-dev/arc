/**
 * The one way a seat key ends: its `api_keys` row revoked first, so the secret
 * stops resolving at once whatever happens next, then its `seat_keys` row
 * ended with the reason, then its vault item removed. Safe to repeat: an
 * ended key is not ended again, and its item is removed once.
 *
 * Light on purpose, since the halt path imports it (`agents/subagent-
 * control.ts`): the vault is reached through the remover the gateway wired at
 * boot (`boot.ts`). With none wired, or when a removal fails, the item waits
 * in `seat_keys` (`vault_removed_at` unset) for the next drain or boot. The
 * secret in it is already a revoked key by then.
 */

import { revokeApiKey } from "../gateway/api-keys-store.js";
import type { LockRow } from "../locks/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { seatEndReasonOfClaim } from "./decide.js";
import { isHarnessSessionSeat } from "./harness-session-seat.js";
import { endSeatKeyRow, listLiveSeatKeys, listSeatKeysAwaitingVaultRemoval, markSeatKeyVaultRemoved } from "./store.js";
import type { SeatKeyEndReason, SeatKeyRow } from "./types.js";

const log = createSubsystemLogger("seat-keys");

export type SeatKeyVaultRemover = (seat: SeatKeyRow) => Promise<void>;

type EndSlot = { remover?: SeatKeyVaultRemover; draining: Promise<void> };

const slot = resolveGlobalSingleton<EndSlot>(Symbol.for("player-one.seat-keys.end"), () => ({
  draining: Promise.resolve(),
}));

/** Wire the vault remover (boot), or take it away (shutdown, tests). */
export function setSeatKeyVaultRemover(remover: SeatKeyVaultRemover | undefined): void {
  slot.remover = remover;
}

/**
 * Remove the vault items of every ended key that still has one, one pass at a
 * time. A failed removal is logged and left for the next pass. Never throws.
 */
export function drainSeatKeyVaultRemovals(now: () => number = Date.now): Promise<void> {
  slot.draining = slot.draining
    .then(async () => {
      const remover = slot.remover;
      if (!remover) {
        return;
      }
      for (const seat of listSeatKeysAwaitingVaultRemoval()) {
        try {
          await remover(seat);
          await markSeatKeyVaultRemoved(seat.keyId, now());
        } catch (error) {
          log.warn(
            `evt=seat-key-vault-remove-failed key=${seat.keyId} item=${seat.vaultItemId} error=${String(error)}`,
          );
        }
      }
    })
    .catch((error: unknown) => {
      log.warn(`evt=seat-key-vault-drain-failed error=${String(error)}`);
    });
  return slot.draining;
}

/** End one seat key for good. True when this call ended it. */
export async function endSeatKey(keyId: string, reason: SeatKeyEndReason, now: number = Date.now()): Promise<boolean> {
  try {
    revokeApiKey(keyId);
  } catch (error) {
    // The row below still ends it: the gate refuses an ended seat whatever api_keys says.
    log.warn(`evt=seat-key-revoke-failed key=${keyId} error=${String(error)}`);
  }
  const ended = await endSeatKeyRow(keyId, reason, now);
  if (ended) {
    log.info(`evt=seat-key-ended key=${keyId} reason=${reason}`);
  }
  void drainSeatKeyVaultRemovals();
  return ended;
}

/**
 * End every live key `select` lists. Never throws: a key it could not end is
 * logged, and the gate refuses it anyway on the next request, since the
 * reason it was being ended (its seat, a halt, the switch) is read there too.
 */
async function endEach(scope: string, select: () => readonly SeatKeyRow[], reason: SeatKeyEndReason): Promise<number> {
  let ended = 0;
  try {
    const now = Date.now();
    for (const seat of select()) {
      if (await endSeatKey(seat.keyId, reason, now)) {
        ended += 1;
      }
    }
  } catch (error) {
    log.warn(`evt=seat-key-end-failed scope=${scope} reason=${reason} error=${String(error)}`);
  }
  return ended;
}

/** A claim ended in the pool (`locks/claim-ended.ts`): end the key made for it, if any. */
export async function endSeatKeysOfClaim(claim: Pick<LockRow, "id" | "endReason">): Promise<number> {
  return endEach("claim", () => listLiveSeatKeys({ claimId: claim.id }), seatEndReasonOfClaim(claim));
}

/** The session was halted, or its chat is gone (Trash, delete): end every key made for its seats. */
export async function endSeatKeysOfSession(sessionKey: string, reason: SeatKeyEndReason): Promise<number> {
  return endEach("session", () => listLiveSeatKeys({ sessionKey }), reason);
}

/** The agent was removed: end every key made for its sessions' seats. */
export async function endSeatKeysOfAgent(agentId: string, reason: SeatKeyEndReason): Promise<number> {
  return endEach("agent", () => listLiveSeatKeys().filter((seat) => seat.agentId === agentId), reason);
}

/**
 * The operator's switch went off: end every key an agent had made for a seat. A harness session's own key is not one
 * (`harness-session-seat.ts`): the gateway makes it, as it makes the session's MCP credential, and the switch does
 * not govern it.
 */
export async function endAllSeatKeys(reason: SeatKeyEndReason): Promise<number> {
  return endEach("all", () => listLiveSeatKeys().filter((seat) => !isHarnessSessionSeat(seat)), reason);
}
