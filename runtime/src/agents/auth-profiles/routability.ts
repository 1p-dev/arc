/**
 * Which of a provider's accounts Player One may pick by itself, read from the
 * auth profile store already in hand (routable model lists plan, phase 1).
 *
 * The rule is the canon's (`canon/account-routability.ts`): an account's stored
 * place is the whole answer, and the place is decided once, when the account is
 * added (`newAccountPlace`, called by the store's add). This module reads the
 * place, and gathers what the add-time rule reads. It reads no file and takes no
 * wall clock beyond the injectable `now`, so the router, the account order and
 * the fallback walk can all ask it on the turn path.
 *
 * A leaf on purpose, like `account-plan-predicate.ts`: it imports neither the
 * auth-profiles barrel nor the config module.
 */

import type { AccountKind } from "../../canon/account-kind.js";
import {
  type AccountPlace,
  type AccountRoutability,
  type NotRoutableReason,
  placementForNewAccount,
  resolveAccountRoutability,
  type RoutableKind,
} from "../../canon/account-routability.js";
import { isOperatorDisableActive } from "../../canon/availability.js";
import { isVoiceOnlyProvider } from "../../canon/player-one-voice.js";
import { curatedAutoModelRows, curatedProviderBillingFacts } from "../../catalog/curated-models.js";
import { accountKindForCredential } from "../account-plan-predicate.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { evaluateStoredCredentialEligibility } from "./credential-state.js";
import type { AuthProfileStore } from "./types.js";

/** The accounts a provider has in the store, in store order. */
export function profileIdsOfProvider(store: AuthProfileStore, provider: string): string[] {
  const providerKey = normalizeProviderIdForAuth(provider);
  return Object.entries(store.profiles ?? {})
    .filter(([, credential]) => normalizeProviderIdForAuth(credential.provider) === providerKey)
    .map(([profileId]) => profileId);
}

/** The kind of one stored account ("api", "subscription" or "included"), or undefined when the rule has no answer. */
export function accountKindOfStoredProfile(store: AuthProfileStore, profileId: string): AccountKind | undefined {
  const credential = store.profiles?.[profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
  return credential ? accountKindForCredential(credential.provider, credential) : undefined;
}

/**
 * Whether a provider has chat models: it is not the voice-only provider, and
 * either the catalogue lists chat rows for it or has no file for it (a custom
 * endpoint the operator added, which serves chat).
 */
export function providerServesChat(provider: string): boolean {
  if (isVoiceOnlyProvider(provider)) {
    return false;
  }
  return (
    curatedAutoModelRows(provider).length > 0 ||
    curatedProviderBillingFacts(provider.trim().toLowerCase()) === undefined
  );
}

/** Accounts that could serve at all: a credential that is not expired or malformed. */
function servingProfileIds(store: AuthProfileStore, provider: string, now: number): string[] {
  return profileIdsOfProvider(store, provider).filter((profileId) => {
    const eligibility = evaluateStoredCredentialEligibility({ credential: store.profiles[profileId], now }); // secret-scan-ok -- typed runtime value, not a literal secret
    return eligibility.eligible;
  });
}

/**
 * Whether a provider's accounts that could serve are all API keys: it has at
 * least one, and none is a subscription or an included account the operator has
 * left on. A plan account switched off serves nothing, so it does not make the
 * provider's keys anything but keys.
 */
export function providerHoldsOnlyApiKeys(params: { store: AuthProfileStore; provider: string; now?: number }): boolean {
  const now = params.now ?? Date.now();
  const kinds = servingProfileIds(params.store, params.provider, now).flatMap((profileId) => {
    const kind = accountKindOfStoredProfile(params.store, profileId);
    return kind !== "api" && isOperatorDisableActive(params.store.operatorDisabled?.[profileId], now) ? [] : [kind];
  });
  return kinds.length > 0 && kinds.every((kind) => kind === "api");
}

/** Whether a provider has a subscription or an included account that could serve now and is not switched off. */
export function providerHasPlanAccount(params: { store: AuthProfileStore; provider: string; now?: number }): boolean {
  const now = params.now ?? Date.now();
  return servingProfileIds(params.store, params.provider, now).some((profileId) => {
    const kind = accountKindOfStoredProfile(params.store, profileId);
    return (
      (kind === "subscription" || kind === "included") &&
      !isOperatorDisableActive(params.store.operatorDisabled?.[profileId], now)
    );
  });
}

/**
 * The verdict for each account of one provider that could serve, keyed by
 * profile id: the stored place, nothing else.
 */
export function resolveProviderAccountRoutability(params: {
  store: AuthProfileStore;
  provider: string;
  kind: RoutableKind;
  now?: number;
}): Map<string, AccountRoutability> {
  const now = params.now ?? Date.now();
  const verdicts = new Map<string, AccountRoutability>();
  for (const profileId of servingProfileIds(params.store, params.provider, now)) {
    verdicts.set(
      profileId,
      resolveAccountRoutability({ kind: params.kind, place: params.store.accountPlace?.[profileId] }),
    );
  }
  return verdicts;
}

/**
 * The accounts of a provider that may be picked by themselves, plus the ones
 * kept out and why. `named` accounts (the user's own pin for a chat) are chosen
 * on purpose and always stay. When nothing is routable the order is returned
 * whole: this is the order of a provider a choice on purpose already named (a
 * pin on one of its models), which may use it. Keeping an automatic pick off a
 * provider with no routable account is the candidate list's job
 * (`providerRoutability`), so routing never falls back to such an account by
 * itself.
 */
export function partitionRoutableProfiles(params: {
  store: AuthProfileStore;
  provider: string;
  kind: RoutableKind;
  /** The order to filter, as `resolveAuthProfileOrder` built it. */
  order: readonly string[];
  named?: readonly string[];
  now?: number;
}): { routable: string[]; keptOut: Array<{ profileId: string; reason: NotRoutableReason }> } {
  const verdicts = resolveProviderAccountRoutability({
    store: params.store,
    provider: params.provider,
    kind: params.kind,
    now: params.now,
  });
  const named = new Set(params.named ?? []);
  const routable: string[] = [];
  const keptOut: Array<{ profileId: string; reason: NotRoutableReason }> = [];
  for (const profileId of params.order) {
    const verdict = verdicts.get(profileId);
    if (!verdict || verdict.routable || named.has(profileId)) {
      routable.push(profileId);
    } else {
      keptOut.push({ profileId, reason: verdict.reason });
    }
  }
  if (routable.length === 0) {
    return { routable: [...params.order], keptOut: [] };
  }
  return { routable, keptOut };
}

/** A provider's answer for an automatic choice. */
export type ProviderRoutability =
  | { routable: true }
  | { routable: false; reason: NotRoutableReason; keptOut: string[] };

/**
 * Whether Player One may pick this provider by itself: it has no account the
 * rule can judge (a keyless or local endpoint, one with no stored account), or
 * at least one of its accounts is routable.
 */
export function providerRoutability(params: {
  store: AuthProfileStore;
  provider: string;
  kind: RoutableKind;
  now?: number;
}): ProviderRoutability {
  const verdicts = resolveProviderAccountRoutability(params);
  if (verdicts.size === 0) {
    return { routable: true };
  }
  const keptOut: string[] = [];
  for (const [profileId, verdict] of verdicts) {
    if (verdict.routable) {
      return { routable: true };
    }
    keptOut.push(profileId);
  }
  return { routable: false, reason: "placed_not_routable", keptOut };
}

/**
 * Whether a subscription or included account, other than `excludeProfileId`,
 * serves chat: eligible or lapsed (a sign-in that needs reconnecting is still
 * the account the operator chose) and not switched off. A cooling plan account
 * counts. This is what the add-time rule asks.
 */
export function otherPlanAccountServesChat(params: {
  store: AuthProfileStore;
  excludeProfileId?: string;
  now?: number;
}): boolean {
  const now = params.now ?? Date.now();
  for (const [profileId, credential] of Object.entries(params.store.profiles ?? {})) {
    if (profileId === params.excludeProfileId) {
      continue;
    }
    const kind = accountKindForCredential(credential.provider, credential);
    if (kind !== "subscription" && kind !== "included") {
      continue;
    }
    if (
      !providerServesChat(credential.provider) ||
      isOperatorDisableActive(params.store.operatorDisabled?.[profileId], now)
    ) {
      continue;
    }
    const eligibility = evaluateStoredCredentialEligibility({ credential, now });
    if (eligibility.eligible || eligibility.reasonCode === "expired") {
      return true;
    }
  }
  return false;
}

/**
 * Where a newly added account goes (canon `placementForNewAccount`), read from
 * the store the account was just written to. The store's add stores it for an
 * API key; every other kind has no stored place and is routable.
 */
export function newAccountPlace(params: { store: AuthProfileStore; profileId: string; now?: number }): AccountPlace {
  const credential = params.store.profiles?.[params.profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
  if (!credential) {
    return "routable";
  }
  return placementForNewAccount({
    accountKind: accountKindForCredential(credential.provider, credential),
    servesChat: providerServesChat(credential.provider),
    otherPlanAccountServesChat: otherPlanAccountServesChat({
      store: params.store,
      excludeProfileId: params.profileId,
      now: params.now,
    }),
  });
}

/** What a page or a tool says about one stored account's place for chat. */
export type ProfileChatRoutability = {
  /** Where the account was placed, when it was. */
  place?: AccountPlace;
  routable: boolean;
  reason?: NotRoutableReason;
};

/** One account's verdict as an automatic choice for chat reads it: its stored place. */
export function chatRoutabilityOfProfile(params: {
  store: AuthProfileStore;
  profileId: string;
}): ProfileChatRoutability | undefined {
  if (!params.store.profiles?.[params.profileId]) {
    return undefined;
  }
  const place = params.store.accountPlace?.[params.profileId];
  const verdict = resolveAccountRoutability({ kind: "chat", place });
  return {
    ...(place ? { place } : {}),
    routable: verdict.routable,
    ...(verdict.routable ? {} : { reason: verdict.reason }),
  };
}
