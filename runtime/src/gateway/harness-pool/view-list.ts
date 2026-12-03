/**
 * The parts of a harness's view the page edits its list from (`view.ts`): each listed account with where it stands,
 * and the accounts that could be added.
 */

import { billingPhraseOfStoredProfile, providerServesChat } from "../../agents/auth-profiles/routability.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { normalizeProviderId } from "../../agents/provider-id.js";
import { providerDisplayName } from "../../agents/providers/provider-issue.js";
import { isRouterDerivedProfile } from "../../agents/providers/router-management-view.js";
import { authProfileDisplayName } from "../../canon/account-name.js";
import { isOperatorDisableActive } from "../../canon/availability.js";
import { type BillingPhrase, phraseCanBill } from "../../canon/billing-phrase.js";
import { credentialIdentity } from "./credential-identity.js";
import type { HarnessListedAccount } from "./list.js";
import { resolveRouterAccountFamily } from "./router-family.js";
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
  /** Where it stands now: `ready`, `cooling` (with `restingUntil` and, for a usage limit, `reason`), `parked` (switched off on Accounts), `signed-out` (its sign-in or key no longer serves), `needs-ok` (it can bill and has no yes). */
  state: "ready" | "cooling" | "parked" | "signed-out" | "needs-ok";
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

function routerDisplayLabel(store: AuthProfileStore, from: string, routerProvider: string): string | undefined {
  const knownRouterName = providerDisplayName(routerProvider);
  return (
    (from ? authProfileDisplayName(store.profiles[from]) : undefined) ??
    (knownRouterName.toLowerCase() !== routerProvider.toLowerCase() ? knownRouterName : undefined)
  );
}

function routerAccountFacts(
  store: AuthProfileStore,
  profileId: string,
  isRouterDown?: (from: string) => boolean,
): HarnessPoolRouterAccount | undefined {
  const info = resolveRouterAccountFamily(store, profileId);
  if (info) {
    const routerLabel = routerDisplayLabel(store, info.from, info.routerProvider);
    const routerDown = isRouterDown?.(info.from) === true;
    const disabledInRouter = info.disabledInRouter === true;
    const notServing = !disabledInRouter && info.models.length === 0;
    return {
      prefix: info.prefix,
      ...(info.serviceType ? { type: info.serviceType } : {}),
      ...(info.plan ? { plan: info.plan } : {}),
      ...(info.email ? { email: info.email } : {}),
      ...(routerLabel ? { routerLabel } : {}),
      ...(disabledInRouter ? { disabledInRouter: true as const } : {}),
      ...(notServing ? { notServing: true as const } : {}),
      ...(routerDown ? { routerDown: true as const } : {}),
    };
  }
  // When the cached router management view is cold (e.g. right after a gateway restart), keep a minimal derived fact
  // so the UI shows Unavailable (or Router offline when backed off) rather than misreading it as the pooled connection.
  const storedProfiles = store.profiles as Record<string, unknown>;
  if (!isRouterDerivedProfile(storedProfiles, profileId)) {
    return undefined;
  }
  const entry = store.profiles[profileId];
  const routerProvider = normalizeProviderId(entry?.provider ?? "");
  const from = typeof entry?.metadata?.routerDerivedFrom === "string" ? entry.metadata.routerDerivedFrom.trim() : "";
  const rawPrefix = typeof entry?.metadata?.routerPrefix === "string" ? entry.metadata.routerPrefix.trim() : "";
  const colon = profileId.indexOf(":");
  const prefix = rawPrefix || (colon >= 0 ? profileId.slice(colon + 1) : profileId);
  const routerLabel = routerProvider ? routerDisplayLabel(store, from, routerProvider) : undefined;
  const routerDown = from ? isRouterDown?.(from) === true : false;
  return {
    prefix,
    ...(routerLabel ? { routerLabel } : {}),
    notServing: true as const,
    ...(routerDown ? { routerDown: true as const } : {}),
  };
}

/** Where a listed account stands now, from the pool's own reading of its provider. */
export function listEntry(
  account: HarnessListedAccount,
  standing: ReadonlyMap<string, PoolAccount>,
  store: AuthProfileStore,
  served: boolean,
  now: number,
  isRouterDown?: (from: string) => boolean,
): HarnessPoolListEntry {
  const label = authProfileDisplayName(store.profiles[account.profileId]);
  const routerAccount = routerAccountFacts(store, account.profileId, isRouterDown);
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
    ...(routerAccount ? { routerAccount } : {}),
  };
}

/** The accounts not in the list that could serve a harness's models: any provider's that serves chat. */
export function addableAccounts(
  store: AuthProfileStore,
  listed: readonly HarnessListedAccount[],
  served: (provider: string, profileId: string) => boolean,
  isRouterDown?: (from: string) => boolean,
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
      const routerAccount = routerAccountFacts(store, profileId, isRouterDown);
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
          ...(routerAccount ? { routerAccount } : {}),
        },
      ];
    });
}
