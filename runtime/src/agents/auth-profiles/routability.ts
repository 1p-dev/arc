/**
 * Which of a provider's accounts Player One may pick by itself, read from the
 * auth profile store already in hand (routable model lists plan, phase 1).
 *
 * The rule is the canon's (`canon/account-routability.ts`); this module only
 * gathers what the rule reads: each account's kind, its place, and whether a
 * plan account sits beside it. It reads no file and takes no wall clock beyond
 * the injectable `now`, so the router, the account order and the fallback walk
 * can all ask it on the turn path.
 *
 * A leaf on purpose, like `account-plan-predicate.ts`: it imports neither the
 * auth-profiles barrel nor the config module.
 */

import type { AccountKind } from "../../canon/account-kind.js";
import {
  type AccountRoutability,
  type NotRoutableReason,
  resolveAccountRoutability,
  type RoutableKind,
  type RowOrigin,
} from "../../canon/account-routability.js";
import { isOperatorDisableActive } from "../../canon/availability.js";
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

function isPlanKind(kind: AccountKind | undefined): boolean {
  return kind === "subscription" || kind === "included";
}

/**
 * Accounts that could serve at all: a credential that is not expired or
 * malformed. `includeExpired` adds one whose sign-in has lapsed and needs
 * reconnecting, which is how a plan account is told from no plan account.
 */
function servingProfileIds(store: AuthProfileStore, provider: string, now: number, includeExpired = false): string[] {
  return profileIdsOfProvider(store, provider).filter((profileId) => {
    const eligibility = evaluateStoredCredentialEligibility({ credential: store.profiles[profileId], now }); // secret-scan-ok -- typed runtime value, not a literal secret
    return eligibility.eligible || (includeExpired && eligibility.reasonCode === "expired");
  });
}

/**
 * Whether a subscription or included account of this provider serves beside
 * the others: eligible, not switched off by the operator, and not itself kept
 * out of automatic use. A cooling plan account still counts, which is what
 * keeps a key from standing in for a subscription at its limit.
 */
export function providerHasRoutablePlanAccount(params: {
  store: AuthProfileStore;
  provider: string;
  now?: number;
}): boolean {
  const now = params.now ?? Date.now();
  // A lapsed sign-in still counts: a subscription that needs reconnecting is
  // still the account the operator chose to serve, so the key beside it must
  // not start billing the day the sign-in expires.
  return servingProfileIds(params.store, params.provider, now, true).some(
    (profileId) =>
      isPlanKind(accountKindOfStoredProfile(params.store, profileId)) &&
      !isOperatorDisableActive(params.store.operatorDisabled?.[profileId], now) &&
      params.store.accountPlace?.[profileId] !== "not_routable",
  );
}

/**
 * The verdict for each account of one provider that could serve, keyed by
 * profile id. `planServesKind` is the instance-wide fact (a plan account of any
 * provider serves the kind) that only a row Player One chose by itself reads.
 */
export function resolveProviderAccountRoutability(params: {
  store: AuthProfileStore;
  provider: string;
  kind: RoutableKind;
  origin: RowOrigin;
  planServesKind?: boolean;
  now?: number;
}): Map<string, AccountRoutability> {
  const now = params.now ?? Date.now();
  const planBesideOnProvider = providerHasRoutablePlanAccount({ store: params.store, provider: params.provider, now });
  const verdicts = new Map<string, AccountRoutability>();
  for (const profileId of servingProfileIds(params.store, params.provider, now)) {
    verdicts.set(
      profileId,
      resolveAccountRoutability({
        kind: params.kind,
        accountKind: accountKindOfStoredProfile(params.store, profileId),
        place: params.store.accountPlace?.[profileId],
        origin: params.origin,
        planBesideOnProvider,
        planServesKind: params.planServesKind === true,
      }),
    );
  }
  return verdicts;
}

/**
 * The accounts of a provider that may be picked by themselves, plus the ones
 * kept out and why. `named` accounts (a pin, `provider/model@profile`) are
 * chosen on purpose and always stay. When nothing is routable the provider has
 * no routable account at all: the order is returned whole, because a choice on
 * purpose may still use it, and keeping an automatic pick off such a provider
 * is the candidate list's job (`providerRoutability`), not the account order's.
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
    origin: "placed",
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
 * at least one of its accounts is routable. When every account is kept out, the
 * first reason is given, which is the broadest one at the account level.
 */
export function providerRoutability(params: {
  store: AuthProfileStore;
  provider: string;
  kind: RoutableKind;
  origin: RowOrigin;
  planServesKind?: boolean;
  now?: number;
}): ProviderRoutability {
  const verdicts = resolveProviderAccountRoutability(params);
  if (verdicts.size === 0) {
    return { routable: true };
  }
  const keptOut: string[] = [];
  let reason: NotRoutableReason | undefined;
  for (const [profileId, verdict] of verdicts) {
    if (verdict.routable) {
      return { routable: true };
    }
    keptOut.push(profileId);
    reason ??= verdict.reason;
  }
  return { routable: false, reason: reason ?? "plan_serves_kind", keptOut };
}

/**
 * Whether a subscription or included account of any of these providers serves
 * the kind: the instance-wide fact a default API key reads. The caller says
 * which providers can serve chat (a voice-only provider cannot).
 */
export function planAccountServesKind(params: {
  store: AuthProfileStore;
  providers: Iterable<string>;
  now?: number;
}): boolean {
  for (const provider of params.providers) {
    if (providerHasRoutablePlanAccount({ store: params.store, provider, now: params.now })) {
      return true;
    }
  }
  return false;
}

/** What a page or a tool says about one stored account's place for chat. */
export type ProfileChatRoutability = {
  /** Where the operator placed it, when they did. */
  place?: "routable" | "not_routable";
  routable: boolean;
  reason?: NotRoutableReason;
};

/**
 * One account's verdict as an automatic choice for chat would read it: the
 * operator's place if any, else the default, with a plan account of this
 * provider beside it or of another provider serving chat. `servesChat` says
 * which providers have chat models (a voice-only provider has none).
 */
export function chatRoutabilityOfProfile(params: {
  store: AuthProfileStore;
  profileId: string;
  servesChat: (provider: string) => boolean;
  now?: number;
}): ProfileChatRoutability | undefined {
  const credential = params.store.profiles?.[params.profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
  if (!credential) {
    return undefined;
  }
  const providers = new Set(
    Object.values(params.store.profiles ?? {})
      .map((entry) => entry.provider)
      .filter((provider) => params.servesChat(provider)),
  );
  const verdict = resolveProviderAccountRoutability({
    store: params.store,
    provider: credential.provider,
    kind: "chat",
    origin: "default",
    planServesKind: planAccountServesKind({ store: params.store, providers, now: params.now }),
    now: params.now,
  }).get(params.profileId);
  const place = params.store.accountPlace?.[params.profileId];
  if (!verdict) {
    return { ...(place ? { place } : {}), routable: true };
  }
  return {
    ...(place ? { place } : {}),
    routable: verdict.routable,
    ...(verdict.routable ? {} : { reason: verdict.reason }),
  };
}
