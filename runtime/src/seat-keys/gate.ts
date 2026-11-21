/**
 * The per-request gate every API key passes (`gateway/api-keys-store.ts`, in
 * `resolveApiKeyByToken` and `resolveLiveApiKeyById`): a key that is not a
 * seat key stands; a seat key stands only while the check the gateway wired at
 * boot (`boot.ts`, `standing.ts`) says its harness session still allows it. A
 * machine seat's key an older build made never does.
 *
 * Kept light on purpose: the key store is imported widely, so this module
 * reads one row of `seat_keys` and calls what was registered, and imports
 * nothing heavier. It fails closed: a storage fault, a check that throws, and
 * a gateway that never wired a check (a minimal test gateway, a CLI process)
 * all refuse a seat key. A key that is not a seat key is never refused here
 * except on a storage fault, when the key store itself would already have
 * failed on the same database.
 */

import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { readSeatKeyRow } from "./store.js";
import type { SeatKeyRow } from "./types.js";

/** Whether a live seat key still stands, at `now`. May end the key as a side effect; never throws. */
export type SeatKeyStandingCheck = (seat: SeatKeyRow, now: number) => boolean;

type GateSlot = { check?: SeatKeyStandingCheck };

const slot = resolveGlobalSingleton<GateSlot>(Symbol.for("player-one.seat-keys.gate"), () => ({}));

/** Wire the check (boot), or take it away (shutdown, tests). */
export function setSeatKeyStandingCheck(check: SeatKeyStandingCheck | undefined): void {
  slot.check = check;
}

/**
 * Whether the key `keyId`, already found live in `api_keys`, may authenticate
 * this request. `mustBeSeat` is for a key found by its seat-domain hash
 * (`hashSeatApiKey`): it is a seat key whatever `seat_keys` says, so a key
 * with no seat row is refused rather than taken for an ordinary one.
 */
export function apiKeyStandsForRequest(
  keyId: string,
  now: number = Date.now(),
  opts: { mustBeSeat?: boolean } = {},
): boolean {
  let seat: SeatKeyRow | undefined;
  try {
    seat = readSeatKeyRow(keyId);
  } catch {
    return false;
  }
  if (!seat) {
    return opts.mustBeSeat !== true;
  }
  if (seat.endedAt !== undefined || !slot.check) {
    return false;
  }
  try {
    return slot.check(seat, now);
  } catch {
    return false;
  }
}
