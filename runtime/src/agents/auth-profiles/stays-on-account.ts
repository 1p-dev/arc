/**
 * Whether a chat stays on its account when a request on it fails. A provider whose terms rule out moving between
 * accounts by itself (its catalogue's `account.noAccountRotation`, Google Antigravity's) keeps a chat on the account it
 * is on, whether a person named the account or Arc placed the chat on it: at a limit, an overload, a timeout or a 404
 * the turn goes on to its next model or ends with that failure. An account that can't be used itself (removed, switched
 * off, behind a switched-off router, signed out, its sign-in refused) or that doesn't list the model holds nobody.
 */

import {
  hasTerminalOAuthRefreshEvidence,
  isOperatorDisableActive,
  isUsageCooldownActive,
} from "../../canon/availability.js";
import type { FailoverReason } from "../../canon/reason-policy.js";
import { curatedProviderAccount } from "../../catalog/curated-models.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { switchedOffRouterOf } from "../providers/switched-off.js";
import { accountUsableInArc } from "./account-use-refusal.js";
import { evaluateStoredCredentialEligibility } from "./credential-state.js";
import { getActiveModelCooldown } from "./model-cooldowns.js";
import type { AuthProfileStore } from "./types.js";
import { isProfileDisabledUpstream, virtualAccountServesModel } from "./virtual-account-fields.js";

/** Failures of the account itself: no later request on it works until a person acts. */
const ACCOUNT_FAILURES: ReadonlySet<FailoverReason> = new Set(["auth", "auth_permanent", "suspended", "billing"]);

/** Why a router rests an account on one model when it has no sign-in for it. */
const NO_SIGN_IN_REASONS = new Set(["auth_unavailable", "auth_not_found"]);

/** Whether the provider's terms rule out moving between its accounts by itself. */
export function providerKeepsOneAccount(provider: string): boolean {
  return curatedProviderAccount(normalizeProviderIdForAuth(provider))?.noAccountRotation === true;
}

/** Whether the store says the account's sign-in was refused, for all its models or for this one. */
function signInRefused(store: AuthProfileStore, profileId: string, modelId: string | undefined, now: number): boolean {
  const stats = store.usageStats?.[profileId];
  if (isUsageCooldownActive(stats, now)) {
    return false;
  }
  const onModel = modelId ? getActiveModelCooldown(store, profileId, modelId, now) : undefined;
  if (onModel) {
    return NO_SIGN_IN_REASONS.has(onModel.reason.trim().toLowerCase());
  }
  const counts = stats?.failureCounts;
  return (stats?.cooldownUntil ?? 0) > now && (counts?.auth ?? 0) > 0 && !((counts?.rate_limit ?? 0) > 0);
}

/** Whether no other account of its provider may take over from `profileId`, whatever its last request failed with. */
export function staysOnItsAccount(params: {
  store: AuthProfileStore;
  profileId: string | undefined;
  provider: string;
  modelId?: string;
  /** What the account has just answered this request with, whatever the store says yet. */
  failedWith?: FailoverReason | null;
  now?: number;
}): boolean {
  const { store, profileId, provider, modelId, failedWith } = params;
  if (!profileId || !providerKeepsOneAccount(provider) || (failedWith && ACCOUNT_FAILURES.has(failedWith))) {
    return false;
  }
  // A chat that changed provider is still on the other provider's account: that one holds it to nothing here.
  const credential = store.profiles[profileId]; // secret-scan-ok -- typed runtime value
  if (!credential || normalizeProviderIdForAuth(credential.provider) !== normalizeProviderIdForAuth(provider)) {
    return false;
  }
  const now = params.now ?? Date.now();
  const stats = store.usageStats?.[profileId];
  return (
    accountUsableInArc(store, profileId) &&
    !isOperatorDisableActive(store.operatorDisabled?.[profileId], now) &&
    !isProfileDisabledUpstream(store, profileId) &&
    switchedOffRouterOf(store, profileId) === undefined &&
    evaluateStoredCredentialEligibility({ credential, now }).eligible &&
    virtualAccountServesModel(credential, modelId) &&
    !hasTerminalOAuthRefreshEvidence(stats?.oauthRefreshFailure) &&
    !((stats?.disabledUntil ?? 0) > now) &&
    !signInRefused(store, profileId, modelId, now)
  );
}
