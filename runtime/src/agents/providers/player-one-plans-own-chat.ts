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
import { accountPlanMetadata } from "../../canon/account-plan.js";
import {
  isProviderSwitchedOff,
  resolveAccountAvailability,
  resolveOperatorDisabledProviderIds,
} from "../../canon/availability.js";
import { PAID_EXTRA_METADATA_KEY, PAID_EXTRA_PROVIDERS } from "../../canon/billing-phrase.js";
import { isMachineSignInCredentialType } from "../../canon/machine-sign-in.js";
import {
  isPlayerOnePlanAccount,
  isPlayerOneTrialAccount,
  isPlayerOneTrialProvider,
} from "../../canon/player-one-plans.js";
import { isVoiceOnlyProvider } from "../../canon/player-one-voice.js";
import { DECISIONS_ENDPOINT_TYPE, DECISIONS_MODELS_META_KEY } from "../../judge/decisions-endpoints.js";
import { keepUsesOffOnPlan, usesOffNow } from "../auth-profiles/account-place.js";
import { yesRecord } from "../auth-profiles/account-yes.js";
import { evaluateStoredCredentialEligibility, resolveTokenExpiryState } from "../auth-profiles/credential-state.js";
import {
  billingPhraseOfStoredProfile,
  profileIdsOfProvider,
  profileRoutabilityOfKind,
  savedPlanAnswer,
  servedKindsOfStoredProfile,
  writeNewAccountPlacements,
} from "../auth-profiles/routability.js";
import type { AuthProfileCredential, AuthProfileStore } from "../auth-profiles/types.js";
import { normalizeProviderId, normalizeProviderIdForAuth } from "../provider-id.js";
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

/** Whether the auth store currently holds any free-trial plan account. */
export function hasStoredPlayerOneTrial(store: AuthProfileStore): boolean {
  return Object.keys(store.profiles).some((id) => isPlayerOneTrialAccount(id));
}

/**
 * Whether switching this account on for chat ends the free trial: a trial is stored, and the account is not an own chat
 * account routable for chat now and would be then. What the operator reads before they allow it.
 */
export function chatUseEndsTrial(store: AuthProfileStore, profileId: string, context: OwnChatContext): boolean {
  if (!hasStoredPlayerOneTrial(store) || isRoutableOwnChatAccount(store, profileId, context)) {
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

/**
 * Whether connecting a new account of `candidate.provider` from the Accounts page ends the operator's free trial at
 * once: simulates the credential and add-time placements (`writeNewAccountPlacements(..., holdBillingUses: true)` for
 * API keys; OAuth credential for sign-ins) on an in-memory copy of `store`, then asks `isRoutableOwnChatAccount` — the
 * exact predicate `removePlayerOnePlansForOwnAccount` runs on connect.
 */
export function newAccountEndsTrialOnConnect(
  store: AuthProfileStore,
  candidate: { provider: string; signIn: boolean; onPlan?: boolean; assumeTrialStored?: true },
  context: OwnChatContext,
): boolean {
  if (!candidate.assumeTrialStored && !hasStoredPlayerOneTrial(store)) {
    return false;
  }
  const provider = normalizeProviderId(candidate.provider);
  if (!provider || isPlayerOneTrialProvider(provider)) {
    return false;
  }
  const previewId = `${provider}:__trial_preview__`;
  // Providers in PAID_EXTRA_PROVIDERS (GitHub Copilot) fail closed when `paidExtra` is unknown, then record
  // "off" or "on" once verified at connect; evaluating with "off" reflects the non-overage case that ends the trial.
  const paidExtraMeta = PAID_EXTRA_PROVIDERS.includes(provider) ? { [PAID_EXTRA_METADATA_KEY]: "off" } : undefined;
  const keyMeta =
    candidate.onPlan !== undefined || paidExtraMeta
      ? { ...paidExtraMeta, ...(candidate.onPlan !== undefined ? accountPlanMetadata(candidate.onPlan) : {}) }
      : undefined;
  const credential: AuthProfileCredential = candidate.signIn
    ? {
        type: "oauth",
        provider,
        access: "preview",
        refresh: "preview",
        expires: context.now + 3_600_000,
        ...(paidExtraMeta ? { metadata: paidExtraMeta } : {}),
      }
    : {
        type: "api_key",
        provider,
        key: "preview", // secret-scan-ok: synthetic in-memory preview credential
        ...(keyMeta ? { metadata: keyMeta } : {}),
      };
  const simulated: AuthProfileStore = {
    ...store,
    profiles: { ...store.profiles, [previewId]: credential },
    accountPlace: { ...store.accountPlace },
    accountKindPlaces: { ...store.accountKindPlaces },
    accountYes: { ...store.accountYes },
  };
  if (!candidate.signIn) {
    writeNewAccountPlacements({ store: simulated, profileId: previewId, holdBillingUses: true, now: context.now });
  }
  return isRoutableOwnChatAccount(simulated, previewId, context);
}

/**
 * Whether reconnecting an existing key/token account via `providers.connect` ends the operator's stored free trial:
 * mirrors `providers.ts` (`wasRoutableForChat` before write, `applyAuthProfileUpdate` lifting `operatorDisabled` and
 * applying optional `accountPlan` + `planCorrectionOnConnect`, then `afterChatUseMayHaveStarted`).
 */
export function reconnectAccountEndsTrial(
  store: AuthProfileStore,
  profileId: string,
  candidate: { onPlan?: boolean },
  context: OwnChatContext,
): boolean {
  if (!hasStoredPlayerOneTrial(store)) {
    return false;
  }
  const existing = store.profiles[profileId]; // secret-scan-ok: stored credential shape only
  if (!existing || isPlayerOnePlanAccount(profileId) || isMachineSignInCredentialType(existing)) {
    return false;
  }
  // Already routable before reconnect -> `wasRoutableForChat` is true -> `afterChatUseMayHaveStarted` does nothing.
  if (isRoutableOwnChatAccount(store, profileId, context)) {
    return false;
  }
  const provider = normalizeProviderId(existing.provider);
  if (!provider || isPlayerOneTrialProvider(provider)) {
    return false;
  }
  const paidExtraMeta =
    PAID_EXTRA_PROVIDERS.includes(provider) && existing.metadata?.[PAID_EXTRA_METADATA_KEY] !== "on"
      ? { [PAID_EXTRA_METADATA_KEY]: "off" }
      : undefined;
  const mergedMetadata: Record<string, string> = {
    ...existing.metadata,
    ...paidExtraMeta,
    ...(candidate.onPlan !== undefined ? accountPlanMetadata(candidate.onPlan) : {}),
  };
  const credential: AuthProfileCredential = {
    type: "api_key",
    provider,
    key: "preview", // secret-scan-ok: synthetic in-memory preview credential
    ...(Object.keys(mergedMetadata).length > 0 ? { metadata: mergedMetadata } : {}),
  };
  const nextOperatorDisabled = store.operatorDisabled ? { ...store.operatorDisabled } : undefined;
  delete nextOperatorDisabled?.[profileId];
  const simulated: AuthProfileStore = {
    ...store,
    profiles: { ...store.profiles, [profileId]: credential },
    ...(nextOperatorDisabled ? { operatorDisabled: nextOperatorDisabled } : {}),
    ...(store.accountPlace ? { accountPlace: { ...store.accountPlace } } : {}),
    ...(store.accountKindPlaces
      ? {
          accountKindPlaces: {
            ...store.accountKindPlaces,
            ...(store.accountKindPlaces[profileId]
              ? {
                  [profileId]: {
                    ...store.accountKindPlaces[profileId],
                    ...(store.accountKindPlaces[profileId].places
                      ? { places: { ...store.accountKindPlaces[profileId].places } }
                      : {}),
                  },
                }
              : {}),
          },
        }
      : {}),
  };
  // Mirror `planCorrectionOnConnect`: changing a saved "not on a plan" answer to "on a plan" keeps off uses off.
  if (candidate.onPlan === true && savedPlanAnswer(store, profileId) === false) {
    keepUsesOffOnPlan(simulated, profileId, usesOffNow(store, profileId));
  }
  return isRoutableOwnChatAccount(simulated, profileId, context);
}

/** Whether any account in the store is an own chat account, switched on, routable for chat. */
export function hasRoutableOwnChatAccount(store: AuthProfileStore, context: OwnChatContext): boolean {
  return Object.keys(store.profiles).some((profileId) => isRoutableOwnChatAccount(store, profileId, context));
}

export type TurnOnTrialProviderRow = Pick<ProviderRecord, "id" | "type" | "enabled"> &
  Partial<Pick<ProviderRecord, "meta">>;

export type TurnOnTrialTarget = {
  providerId: string;
  profileId: string;
  providerStayedOff: boolean;
  accountStayedOff: boolean;
};

/**
 * Whether turning on `target` would cause an own chat account to become routable for chat
 * while the install holds a Player One free trial account (which `afterChatUseMayHaveStarted` removes).
 */
export function wouldTurnOnEndPlayerOneFreeTrial(params: {
  store: AuthProfileStore;
  rows: readonly TurnOnTrialProviderRow[];
  target: TurnOnTrialTarget;
  now: number;
  switchedOffProviders?: ReadonlySet<string>;
}): boolean {
  const { store, rows, target, now } = params;
  if (!Object.keys(store.profiles ?? {}).some((id) => isPlayerOneTrialAccount(id))) {
    return false;
  }
  const beforeSwitchedOff = new Set<string>(params.switchedOffProviders ?? readSwitchedOffProviderIds());
  for (const row of rows) {
    if (!row.enabled) {
      beforeSwitchedOff.add(normalizeProviderId(row.id));
      beforeSwitchedOff.add(normalizeProviderIdForAuth(row.id));
    }
  }
  if (target.providerStayedOff) {
    beforeSwitchedOff.add(normalizeProviderId(target.providerId));
    beforeSwitchedOff.add(normalizeProviderIdForAuth(target.providerId));
  }
  const wantedAuth = normalizeProviderIdForAuth(target.providerId);
  const afterSwitchedOff = new Set<string>(beforeSwitchedOff);
  if (target.providerStayedOff) {
    for (const id of afterSwitchedOff) {
      if (normalizeProviderIdForAuth(id) === wantedAuth) {
        afterSwitchedOff.delete(id);
      }
    }
  }
  const afterStore: AuthProfileStore =
    target.accountStayedOff && store.operatorDisabled?.[target.profileId]
      ? {
          ...store,
          operatorDisabled: Object.fromEntries(
            Object.entries(store.operatorDisabled).filter(([id]) => id !== target.profileId),
          ),
        }
      : store;
  const rowById = new Map<string, TurnOnTrialProviderRow>();
  for (const row of rows) {
    rowById.set(row.id, row);
    rowById.set(normalizeProviderId(row.id), row);
    rowById.set(normalizeProviderIdForAuth(row.id), row);
  }
  const getRow = (id: string) =>
    rowById.get(id) ?? rowById.get(normalizeProviderId(id)) ?? rowById.get(normalizeProviderIdForAuth(id));
  const checkIds = target.providerStayedOff ? profileIdsOfProvider(store, target.providerId) : [target.profileId];
  return checkIds.some(
    (id) =>
      !isRoutableOwnChatAccount(store, id, { switchedOffProviders: beforeSwitchedOff, getProvider: getRow, now }) &&
      isRoutableOwnChatAccount(afterStore, id, { switchedOffProviders: afterSwitchedOff, getProvider: getRow, now }),
  );
}
