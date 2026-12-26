/**
 * Player One AI plans (A-1201-11, plan section 6): which accounts are the operator's own AI for chat, and whether one
 * is routable for it. The one answer both rules read:
 * - an own account that becomes routable for chat removes the plan accounts (`player-one-plans-own-account.ts`);
 * - while one is routable for chat, a plan check adds no plan account (`player-one-plans.ts`); it still lists the
 *   plans, and "Use this plan" is the way back.
 *
 * An own chat account is any stored account the store's own reader says serves chat (`servedKindsOfStoredProfile`,
 * from `kindsServedByAccount`): an API key, a sign-in, a router's or custom endpoint's own account, and a hand-pasted
 * `player-one-provider:default` key (the operator's own). Never a plan account, Player One Voice (voice only), an
 * account derived from a router's list (the router's own account counts, once) or a machine sign-in
 * (`credential.type === "machine"`, which serves only its harness and so no kind; routed `:via:` accounts
 * on the same provider follow their served kinds).
 *
 * Routable for chat is the account's place for chat (`profileRoutabilityOfKind`, canon `account-routability.ts`): Arc
 * uses it by itself. A pay-per-use key whose chat use is held until the last step of adding is not, so it removes
 * nothing until that use is switched on. Nor is an account the operator switched off, or one whose provider they
 * switched off (canon `availability.ts`, its operator and provider arms): it cannot serve chat, so it neither removes
 * the plans nor keeps a check from adding them, and an install whose only own account is off keeps an AI.
 *
 * A leaf: it reads the store already in hand and imports nothing of the plan check.
 */
import {
  isProviderSwitchedOff,
  resolveAccountAvailability,
  resolveOperatorDisabledProviderIds,
} from "../../canon/availability.js";
import { isMachineSignInCredentialType } from "../../canon/machine-sign-in.js";
import { isPlayerOnePlanAccount, isPlayerOneTrialAccount } from "../../canon/player-one-plans.js";
import { isVoiceOnlyProvider } from "../../canon/player-one-voice.js";
import { DECISIONS_ENDPOINT_TYPE, DECISIONS_MODELS_META_KEY } from "../../judge/decisions-endpoints.js";
import { yesRecord } from "../auth-profiles/account-yes.js";
import { evaluateStoredCredentialEligibility, resolveTokenExpiryState } from "../auth-profiles/credential-state.js";
import {
  billingPhraseOfStoredProfile,
  profileRoutabilityOfKind,
  servedKindsOfStoredProfile,
} from "../auth-profiles/routability.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { normalizeProviderId } from "../provider-id.js";
import { getProvider, type ProviderRecord, readProviders } from "./store.js";

/** What the operator switched off outside the auth store, and when it is asked. */
export type OwnChatContext = {
  /** Providers the operator switched off (`readSwitchedOffProviderIds`). */
  switchedOffProviders: ReadonlySet<string>;
  /** Optional providers.db reader; defaults to `getProvider` so custom decisions-only endpoints are excluded. */
  getProvider?: (id: string) => Pick<ProviderRecord, "type" | "meta"> | undefined;
  now: number;
};

/** Whether a providers.db row represents a custom decisions-only endpoint (never serves chat). */
export function isNonChatProviderRecord(record: Pick<ProviderRecord, "type" | "meta"> | undefined): boolean {
  if (!record) {
    return false;
  }
  const type = record.type?.trim().toLowerCase();
  if (type === DECISIONS_ENDPOINT_TYPE || type === "decisions") {
    return true;
  }
  const decisionModels = record.meta?.[DECISIONS_MODELS_META_KEY];
  return Array.isArray(decisionModels) && decisionModels.length > 0;
}

function isNonChatProvider(provider: string, context: OwnChatContext): boolean {
  const read = context.getProvider ?? getProvider;
  try {
    const row = read(provider) ?? read(normalizeProviderId(provider));
    return isNonChatProviderRecord(row);
  } catch {
    return false;
  }
}

/** The providers the operator switched off, from providers.db; none when it cannot be read. */
export function readSwitchedOffProviderIds(): ReadonlySet<string> {
  try {
    return resolveOperatorDisabledProviderIds(readProviders(), normalizeProviderId);
  } catch {
    return new Set();
  }
}

/** Whether the operator switched this account or its provider off (canon availability's operator and provider arms). */
function isSwitchedOff(store: AuthProfileStore, profileId: string, provider: string, context: OwnChatContext): boolean {
  if (isProviderSwitchedOff(provider, context.switchedOffProviders, normalizeProviderId)) {
    return true;
  }
  const verdict = resolveAccountAvailability({
    provider,
    profileId,
    operatorDisable: store.operatorDisabled?.[profileId],
    now: context.now,
  });
  return verdict.state === "disabled" && verdict.source === "operator";
}

/** Whether `profileId` is an account of the operator's own that can serve chat. */
export function isOwnChatAccount(store: AuthProfileStore, profileId: string): boolean {
  const credential = store.profiles[profileId]; // secret-scan-ok: a stored shape, read for its provider and type
  if (
    !credential ||
    isMachineSignInCredentialType(credential) ||
    isPlayerOnePlanAccount(profileId) ||
    isVoiceOnlyProvider(credential.provider)
  ) {
    return false;
  }
  const legacyFrom = credential.metadata?.routerDerivedFrom?.trim();
  if (legacyFrom && legacyFrom !== profileId && Object.hasOwn(store.profiles, legacyFrom)) {
    return false;
  }
  return servedKindsOfStoredProfile(store, profileId).includes("chat");
}

/** Whether `profileId` is an own chat account, switched on, eligible, and that Arc uses for chat by itself. */
export function isRoutableOwnChatAccount(store: AuthProfileStore, profileId: string, context: OwnChatContext): boolean {
  if (!isOwnChatAccount(store, profileId)) {
    return false;
  }
  const credential = store.profiles[profileId]; // secret-scan-ok: stored shape read for provider and eligibility
  if (isNonChatProvider(credential.provider, context)) {
    return false;
  }
  if (!evaluateStoredCredentialEligibility({ credential, now: context.now }).eligible) {
    return false;
  }
  if (
    credential.type === "oauth" &&
    !credential.refresh?.trim() &&
    !credential.oauthRef &&
    resolveTokenExpiryState(credential.expires, context.now) === "expired"
  ) {
    return false;
  }
  if (isSwitchedOff(store, profileId, credential.provider, context)) {
    return false;
  }
  return profileRoutabilityOfKind({ store, profileId, kind: "chat" })?.routable === true;
}

/**
 * Whether switching this account on for chat ends the free trial: a trial is stored, and the account is not an own chat
 * account routable for chat now and would be then. What the operator reads before they allow it.
 */
export function chatUseEndsTrial(store: AuthProfileStore, profileId: string, context: OwnChatContext): boolean {
  if (
    !Object.keys(store.profiles).some((id) => isPlayerOneTrialAccount(id)) ||
    isRoutableOwnChatAccount(store, profileId, context)
  ) {
    return false;
  }
  const yes = yesRecord({ via: "use-for", now: context.now }, billingPhraseOfStoredProfile(store, profileId));
  const switchedOn: AuthProfileStore = {
    ...store,
    accountPlace: { ...store.accountPlace, [profileId]: "routable" },
    accountYes: { ...store.accountYes, [profileId]: { ...store.accountYes?.[profileId], chat: yes } },
  };
  return isRoutableOwnChatAccount(switchedOn, profileId, context);
}

/** Whether any account in the store is an own chat account, switched on, routable for chat. */
export function hasRoutableOwnChatAccount(store: AuthProfileStore, context: OwnChatContext): boolean {
  return Object.keys(store.profiles).some((profileId) => isRoutableOwnChatAccount(store, profileId, context));
}
