/**
 * The parts of a harness's view the page edits its list from (`view.ts`): each listed account with where it stands,
 * and the accounts that could be added.
 */

import { billingPhraseOfStoredProfile, providerServesChat } from "../../agents/auth-profiles/routability.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { normalizeProviderId } from "../../agents/provider-id.js";
import { authProfileDisplayName } from "../../canon/account-name.js";
import { isOperatorDisableActive } from "../../canon/availability.js";
import { type BillingPhrase, phraseCanBill } from "../../canon/billing-phrase.js";
import { credentialIdentity } from "./credential-identity.js";
import type { HarnessListedAccount } from "./list.js";
import type { PoolAccount } from "./standing.js";

/** One account of the harness's list, as the page lists it. */
export type HarnessPoolListEntry = HarnessListedAccount & {
  label?: string;
  /** The harness's models come from this account's provider; false: it serves nothing until a model of it is chosen. */
  served: boolean;
  /** Where it stands now: `ready`, `cooling` (with `restingUntil` and, for a usage limit, `reason`), `parked` (switched off on Accounts), `signed-out` (its sign-in or key no longer serves), `needs-ok` (it can bill and has no yes). */
  state: "ready" | "cooling" | "parked" | "signed-out" | "needs-ok";
  restingUntil?: number;
  reason?: string;
};

/** An account that could be added to the list. */
export type HarnessPoolAddable = {
  profileId: string;
  provider: string;
  label?: string;
  phrase: BillingPhrase;
  canBill: boolean;
  /** The harness's models come from its provider. */
  served: boolean;
  /** For an account that can bill: which credential it holds (a fingerprint), for the card that asks to add it. */
  fingerprint?: string;
};

/** Where a listed account stands now, from the pool's own reading of its provider. */
export function listEntry(
  account: HarnessListedAccount,
  standing: ReadonlyMap<string, PoolAccount>,
  store: AuthProfileStore,
  served: boolean,
  now: number,
): HarnessPoolListEntry {
  const label = authProfileDisplayName(store.profiles[account.profileId]);
  const stands = standing.get(account.profileId);
  const state: HarnessPoolListEntry["state"] = account.needsOk
    ? "needs-ok"
    : stands
      ? stands.restingUntil
        ? "cooling"
        : "ready"
      : isOperatorDisableActive(store.operatorDisabled?.[account.profileId], now)
        ? "parked"
        : "signed-out";
  return {
    ...account,
    ...(label ? { label } : {}),
    served,
    state,
    ...(stands?.restingUntil ? { restingUntil: stands.restingUntil } : {}),
    ...(stands?.reason ? { reason: stands.reason } : {}),
  };
}

/** The accounts not in the list that could serve a harness's models: any provider's that serves chat. */
export function addableAccounts(
  store: AuthProfileStore,
  listed: readonly HarnessListedAccount[],
  served: (provider: string) => boolean,
): HarnessPoolAddable[] {
  return Object.keys(store.profiles)
    .filter((profileId) => !listed.some((account) => account.profileId === profileId))
    .flatMap((profileId) => {
      const provider = normalizeProviderId(store.profiles[profileId]?.provider ?? "");
      if (!providerServesChat(provider)) {
        return [];
      }
      const phrase = billingPhraseOfStoredProfile(store, profileId);
      const canBill = phraseCanBill(phrase);
      const label = authProfileDisplayName(store.profiles[profileId]);
      const fingerprint = canBill ? credentialIdentity(store, profileId) : undefined;
      return [
        {
          profileId,
          provider,
          ...(label ? { label } : {}),
          phrase,
          canBill,
          served: served(provider),
          ...(fingerprint ? { fingerprint } : {}),
        },
      ];
    });
}
