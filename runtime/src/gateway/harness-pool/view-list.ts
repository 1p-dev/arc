/**
 * The parts of a harness's view the page edits its list from (`view.ts`): each listed account with where it stands,
 * and the accounts that could be added.
 */

import { billingPhraseOfStoredProfile, providerServesChat } from "../../agents/auth-profiles/routability.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { isVirtualAccountCredential } from "../../agents/auth-profiles/virtual-account-fields.js";
import { normalizeProviderId } from "../../agents/provider-id.js";
import { authProfileDisplayName } from "../../canon/account-name.js";
import { isOperatorDisableActive } from "../../canon/availability.js";
import { type BillingPhrase, phraseCanBill } from "../../canon/billing-phrase.js";
import { credentialIdentity } from "./credential-identity.js";
import type { HarnessListedAccount } from "./list.js";
import type { BelongsElsewhere } from "./other-pools.js";
import type { PoolAccount } from "./standing.js";

/** Router-derived account facts carried on operator-only `harnesses.pool.get` entries. */
export type HarnessPoolRouterAccount = {
  prefix: string;
  type?: string;
  plan?: string;
  email?: string;
  routerLabel?: string;
  disabledInRouter?: true;
  notServing?: true;
  routerDown?: true;
};

/** One account of the harness's list, as the page lists it. */
export type HarnessPoolListEntry = HarnessListedAccount & {
  label?: string;
  /** The harness's models come from this account's provider; false: it serves nothing until a model of it is chosen. */
  served: boolean;
  /** Where it stands now: `ready`, `cooling` (with `restingUntil` and, for a usage limit, `reason`), `parked` (switched off on Accounts), `signed-out` (its sign-in or key no longer serves), `needs-ok` (it can bill and has no yes), `only-when-picked` (this harness does not use it by itself). */
  state: "ready" | "cooling" | "parked" | "signed-out" | "needs-ok" | "only-when-picked";
  restingUntil?: number;
  reason?: string;
  routerAccount?: HarnessPoolRouterAccount;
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
  routerAccount?: HarnessPoolRouterAccount;
};

/**
 * Where a sign-in held on a computer stands, read as its Accounts row reads it (`onboard-status.ts`): turned off is
 * parked; a read there that said expired or needs verifying is signed out; at its limit until a time is cooling; else
 * ready. The pool's standing never holds one (it is no routable account), so without this every one read signed out.
 */
function machineSignInStanding(
  store: AuthProfileStore,
  profileId: string,
  now: number,
): Pick<HarnessPoolListEntry, "state" | "restingUntil"> {
  const cred = store.profiles[profileId];
  if (isOperatorDisableActive(store.operatorDisabled?.[profileId], now)) {
    return { state: "parked" };
  }
  if (cred?.type !== "machine" || cred.status !== "signed-in") {
    return { state: "signed-out" };
  }
  const restingUntil = store.usageStats?.[profileId]?.usageCooldownUntil;
  return typeof restingUntil === "number" && restingUntil > now
    ? { state: "cooling", restingUntil }
    : { state: "ready" };
}

/** Where a listed account stands now, from the pool's own reading of its provider. */
export function listEntry(
  account: HarnessListedAccount,
  standing: ReadonlyMap<string, PoolAccount>,
  store: AuthProfileStore,
  served: boolean,
  now: number,
): HarnessPoolListEntry {
  const cred = store.profiles[account.profileId];
  const label = authProfileDisplayName(cred);
  const { yesIsChatPlace: _internal, ...shown } = account;
  if (cred?.type === "machine") {
    return { ...shown, ...(label ? { label } : {}), served, ...machineSignInStanding(store, account.profileId, now) };
  }
  const stands = standing.get(account.profileId);
  const notServing = isVirtualAccountCredential(cred) && cred.display?.status === "not_serving";
  const state: HarnessPoolListEntry["state"] = account.needsOk
    ? "needs-ok"
    : stands && !notServing
      ? account.onlyWhenPicked
        ? "only-when-picked"
        : stands.restingUntil
          ? "cooling"
          : "ready"
      : isOperatorDisableActive(store.operatorDisabled?.[account.profileId], now)
        ? "parked"
        : "signed-out";
  return {
    ...shown,
    ...(label ? { label } : {}),
    served: served && !notServing,
    state,
    ...(stands?.restingUntil ? { restingUntil: stands.restingUntil } : {}),
    ...(stands?.reason ? { reason: stands.reason } : {}),
  };
}

/**
 * The accounts not in the list that could serve a harness's models: any provider's that serves chat, leaving out
 * accounts that belong to another Account Pool (`other-pools.ts`, D-1214).
 */
export function addableAccounts(
  store: AuthProfileStore,
  listed: readonly HarnessListedAccount[],
  served: (provider: string, profileId: string) => boolean,
  belongsElsewhere?: BelongsElsewhere,
): HarnessPoolAddable[] {
  return Object.keys(store.profiles)
    .filter((profileId) => !listed.some((account) => account.profileId === profileId) && !belongsElsewhere?.(profileId))
    .flatMap((profileId) => {
      const cred = store.profiles[profileId];
      if (!cred || cred.type === "machine") {
        return [];
      }
      const provider = normalizeProviderId(cred.provider ?? "");
      if (!providerServesChat(provider)) {
        return [];
      }
      const phrase = billingPhraseOfStoredProfile(store, profileId);
      const canBill = phraseCanBill(phrase);
      const label = authProfileDisplayName(cred);
      const fingerprint = canBill ? credentialIdentity(store, profileId) : undefined;
      return [
        {
          profileId,
          provider,
          ...(label ? { label } : {}),
          phrase,
          canBill,
          served: served(provider, profileId),
          ...(fingerprint ? { fingerprint } : {}),
        },
      ];
    });
}
