/**
 * The operator's yes to an account's use, kept beside its place (production sweep, phase 2: Frank, 2026-11-16, the
 * operator's yes to every use that bills is recorded). One record per account and kind (canon `AccountYes`): who,
 * when, from where and how the use billed then. The place writer (account-place.ts) and the add-time placements
 * (routability.ts) write it through here; `readAccountPlace` reads it. A leaf: it imports no reader, so both can.
 */

import type { AccountYes, AccountYesVia, RoutableKind } from "../../canon/account-routability.js";
import type { BillingPhrase } from "../../canon/billing-phrase.js";
import { accountUseOf } from "../../canon/routing-kinds.js";
import type { AuthProfileStore } from "./types.js";

/**
 * The operator's yes to the use a write switches on, and where it came from. The operator's paths pass it; a write
 * without it records nothing, so a use that bills it switches on waits for their OK.
 */
export type YesSource = { via: AccountYesVia; now?: number };

/** The record of a yes, with how the use bills now. The upgrade's is the upgrade's; every other is the operator's. */
export function yesRecord(source: YesSource, phrase: BillingPhrase): AccountYes {
  return {
    by: source.via === "upgrade" ? "upgrade" : "operator",
    at: source.now ?? Date.now(),
    via: source.via,
    phrase,
  };
}

/** Record a yes for one use in the store in hand (the caller holds the lock). */
export function writeYesInStore(
  store: AuthProfileStore,
  profileId: string,
  kind: RoutableKind,
  record: AccountYes,
): void {
  // Under the account's use: a call's lists are its Live calls use (canon `accountUseOf`), whoever writes.
  const use = accountUseOf(kind);
  store.accountYes = { ...store.accountYes, [profileId]: { ...store.accountYes?.[profileId], [use]: record } };
}

/** Withdraw the yes for one use: it was moved down or back to the default, so switching it on again asks again. */
export function dropYesInStore(store: AuthProfileStore, profileId: string, kind: RoutableKind): void {
  const use = accountUseOf(kind);
  const entry = store.accountYes?.[profileId];
  if (!entry?.[use]) {
    return;
  }
  const { [use]: _dropped, ...rest } = entry;
  const others = { ...store.accountYes };
  if (Object.keys(rest).length > 0) {
    others[profileId] = rest;
  } else {
    delete others[profileId];
  }
  store.accountYes = Object.keys(others).length > 0 ? others : undefined;
}
