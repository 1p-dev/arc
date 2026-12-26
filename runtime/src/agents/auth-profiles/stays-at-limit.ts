/**
 * Whether a limit leaves a chat on its account. A provider whose terms rule out moving between accounts by itself (its
 * catalogue's `account.noAccountRotation`, Google Antigravity's) keeps a chat on the account it is on when that account
 * reaches a limit, whether a person named the account or Arc placed the chat on it: the turn goes on to its next model
 * or ends with the limit. An account that can't be used for another reason (removed, switched off, signed out) holds
 * nobody: that is no limit.
 */

import {
  hasTerminalOAuthRefreshEvidence,
  isOperatorDisableActive,
  isUsageCooldownActive,
} from "../../canon/availability.js";
import { curatedProviderAccount } from "../../catalog/curated-models.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { accountUsableInArc } from "./account-use-refusal.js";
import { getActiveModelCooldown, isNoLimitReason } from "./model-cooldowns.js";
import type { AuthProfileStore } from "./types.js";
import { isProfileDisabledUpstream } from "./virtual-account-fields.js";

/** Whether the provider's terms rule out moving between its accounts by itself. */
export function providerKeepsOneAccount(provider: string): boolean {
  return curatedProviderAccount(normalizeProviderIdForAuth(provider))?.noAccountRotation === true;
}

function canBeUsedAfterItsLimit(store: AuthProfileStore, profileId: string, now: number): boolean {
  const stats = store.usageStats?.[profileId];
  return (
    accountUsableInArc(store, profileId) &&
    !isOperatorDisableActive(store.operatorDisabled?.[profileId], now) &&
    !isProfileDisabledUpstream(store, profileId) &&
    !hasTerminalOAuthRefreshEvidence(stats?.oauthRefreshFailure) &&
    !((stats?.disabledUntil ?? 0) > now)
  );
}

function isAtLimit(params: {
  store: AuthProfileStore;
  profileId: string;
  modelId?: string;
  limitedNow?: boolean;
  now: number;
}): boolean {
  const { store, profileId, modelId, now } = params;
  const stats = store.usageStats?.[profileId];
  if (isUsageCooldownActive(stats, now)) {
    return true;
  }
  const onModel = modelId ? getActiveModelCooldown(store, profileId, modelId, now) : undefined;
  if (onModel) {
    return !isNoLimitReason(onModel.reason);
  }
  // The first limits of a burst rest the account for a moment only, before a usage cooldown is written.
  return (
    params.limitedNow === true || ((stats?.cooldownUntil ?? 0) > now && (stats?.failureCounts?.rate_limit ?? 0) > 0)
  );
}

/** Whether `profileId` is at a limit that no other account of its provider may take over from. */
export function staysOnAccountAtLimit(params: {
  store: AuthProfileStore;
  profileId: string | undefined;
  provider: string;
  modelId?: string;
  /** The account has just refused this request at a limit, whatever the store says yet. */
  limitedNow?: boolean;
  now?: number;
}): boolean {
  const { store, profileId, provider } = params;
  if (!profileId || !providerKeepsOneAccount(provider)) {
    return false;
  }
  // A chat that changed provider is still on the other provider's account: that one holds it to nothing here.
  const accountProvider = store.profiles[profileId]?.provider;
  if (!accountProvider || normalizeProviderIdForAuth(accountProvider) !== normalizeProviderIdForAuth(provider)) {
    return false;
  }
  const now = params.now ?? Date.now();
  return canBeUsedAfterItsLimit(store, profileId, now) && isAtLimit({ ...params, profileId, now });
}
