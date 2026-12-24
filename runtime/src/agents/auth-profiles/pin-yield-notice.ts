/**
 * Plain-fact chat notice when a user-pinned account hits a limit or cooldown
 * and a healthy sibling account takes over for this turn (T-1210, D-1201).
 *
 * Pure formatter: reads account labels and active cooldown expiry from the
 * in-memory store, writes nothing, and never mutates the session's stored pin.
 */

import { readStoredAccounts } from "./accounts.js";
import type { AuthProfileStore } from "./types.js";
import { getSoonestCooldownExpiry, usageAccountLabel } from "./usage.js";

function utcClockWithDate(at: number, now: number): string {
  const iso = new Date(at).toISOString();
  const clock = `${iso.slice(11, 16)} UTC`;
  return iso.slice(0, 10) === new Date(now).toISOString().slice(0, 10) ? clock : `${iso.slice(0, 10)} ${clock}`;
}

export type PinYieldNotice = {
  text: string;
  fromLabel: string;
  toLabel: string;
  resetUntil?: number;
};

export function formatPinYieldNotice(params: {
  store: AuthProfileStore;
  pinnedProfileId: string;
  servedProfileId: string;
  /** The pinned account refused only because it has too many requests open: the notice names no limit and no reset. */
  busy?: boolean;
  modelId?: string;
  inPool?: boolean;
  unavailable?: boolean;
  now?: number;
}): PinYieldNotice {
  const now = params.now ?? Date.now();
  const accounts = readStoredAccounts(params.store);
  const fromLabel = usageAccountLabel(params.store, params.pinnedProfileId, accounts);
  const toLabel = usageAccountLabel(params.store, params.servedProfileId, accounts);
  const soonest = getSoonestCooldownExpiry(params.store, [params.pinnedProfileId], params.modelId, now);
  const resetUntil = soonest !== null && Number.isFinite(soonest) && soonest > now ? soonest : undefined;
  const poolPhrase = params.inPool ? " in the same pool" : "";
  if (params.busy) {
    const text = `${fromLabel} is busy with other requests; moved this turn to ${toLabel}${poolPhrase}. Your pin stays on ${fromLabel}.`;
    return { text, fromLabel, toLabel };
  }
  const why =
    resetUntil !== undefined
      ? `${fromLabel} hit its limit (resets ${utcClockWithDate(resetUntil, now)})`
      : params.unavailable || !params.store.profiles?.[params.pinnedProfileId]
        ? `${fromLabel} is unavailable right now`
        : `${fromLabel} is cooling down`;
  const text = `${why}; moved this turn to ${toLabel}${poolPhrase}. Your pin stays on ${fromLabel}.`;
  return {
    text,
    fromLabel,
    toLabel,
    ...(resetUntil !== undefined ? { resetUntil } : {}),
  };
}
