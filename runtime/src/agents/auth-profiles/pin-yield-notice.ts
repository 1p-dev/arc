/**
 * Plain-fact chat notice when a user-pinned account hits a limit or cooldown,
 * or its router rests it after a provider overload, and a healthy sibling
 * account takes over for this turn (T-1210, D-1201).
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

/** The state of an account whose provider is overloaded; the operator's sentence words it about the provider. */
const OVERLOADED_STATE = "can't answer because its provider is overloaded";

export type PinYieldNotice = {
  /** What the chat's agent reads: with `standIns`, plain words and the stand-ins only. */
  text: string;
  /** With `standIns`: the operator's sentence, with the accounts' own names, for the operator's view alone. */
  operatorText?: string;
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
  /** Its router is resting it after a provider overload: at no limit, so the notice must not read as one. */
  overloaded?: boolean;
  /** The account is named by a routing entry, not by a person: the entry's model, as `provider/model`. */
  entryModel?: string;
  /** The turn moved to another model with the account: that model, as `provider/model`. */
  servedModel?: string;
  /** The chat started on that model, and stays on it. */
  atStart?: boolean;
  /** The chat stays on the account it moved to from the entry's. */
  stays?: boolean;
  now?: number;
  /**
   * A sandboxed session's stand-ins for the two accounts (`tools/sandboxed-profile-ids.ts`): its agent reads them, never
   * an account's name, email or id, and the labels returned are these.
   */
  standIns?: { from: string; to: string; providerLabel?: string };
}): PinYieldNotice {
  const now = params.now ?? Date.now();
  const accounts = readStoredAccounts(params.store);
  const fromLabel = usageAccountLabel(params.store, params.pinnedProfileId, accounts);
  const toLabel = usageAccountLabel(params.store, params.servedProfileId, accounts);
  const soonest = getSoonestCooldownExpiry(params.store, [params.pinnedProfileId], params.modelId, now);
  // An entry's account that is out for no limit may still rest after its failure: that rest is no reset to name.
  const atLimit = !(params.entryModel && params.unavailable);
  const limitedUntil = atLimit && soonest !== null && Number.isFinite(soonest) && soonest > now ? soonest : undefined;
  const resetUntil = params.busy ? undefined : limitedUntil;
  const poolPhrase = params.inPool ? " in the same pool" : "";
  // One state for both wordings, so a new one can't reach a sandboxed agent with an account's name in it.
  const state = params.busy
    ? "is busy with other requests"
    : resetUntil !== undefined
      ? `hit its limit (resets ${utcClockWithDate(resetUntil, now)})`
      : params.unavailable || !params.store.profiles?.[params.pinnedProfileId]
        ? "is unavailable right now"
        : params.overloaded
          ? OVERLOADED_STATE
          : "is cooling down";
  const why = state === OVERLOADED_STATE ? `${fromLabel}'s provider is overloaded` : `${fromLabel} ${state}`;
  const movedTo = (account: string) =>
    params.servedModel ? `${params.servedModel} on ${account}` : `${account}${poolPhrase}`;
  /** Where the turn, or the new chat, went, and that the named account goes first again. */
  const rest = (from: string, to: string) => {
    if (!params.entryModel) {
      return `moved this turn to ${movedTo(to)}. Your pin stays on ${from}.`;
    }
    const names = `The routing entry for ${params.entryModel} names ${from}`;
    if (params.stays) {
      return `moved this chat to ${movedTo(to)}, where it stays. ${names}, which a new chat goes to first again when it can serve.`;
    }
    return params.atStart
      ? `this chat started on ${movedTo(to)}. ${names}, which a new chat goes to first again when it can serve.`
      : `moved this turn to ${movedTo(to)}. ${names}, which goes first again when it can serve.`;
  };
  const text = `${why}; ${rest(fromLabel, toLabel)}`;
  const reset = resetUntil !== undefined ? { resetUntil } : {};
  if (params.standIns) {
    const { from, to } = params.standIns;
    const family = params.standIns.providerLabel?.trim() ? `${params.standIns.providerLabel.trim()} ` : "";
    const sandboxed = params.entryModel
      ? `The ${family}account (${from}) ${state}; ${rest(from, `another account (${to})`)}`
      : `Your pinned ${family}account (${from}) ${state}; moved this turn to another ${family}account (${to})${poolPhrase}. Your pin stays on ${from}.`;
    return { text: sandboxed, operatorText: text, fromLabel: from, toLabel: to, ...reset };
  }
  return { text, fromLabel, toLabel, ...reset };
}
