/**
 * Another account in place of a named one that is at its limit: whether one can serve now, for the check a chat's start
 * makes, and what the chat's line says of how it bills. The check asks what the turn asks, in the same words: who may
 * take over (`resolvePinnedTurnAllowedProfiles`), the account order for chat, and which accounts refused the model. So a
 * start goes ahead only on an account its first turn would use.
 */

import type { AvailabilityContext } from "../../canon/availability-verdict.js";
import { profilesRefusingModel } from "../../canon/model-account-refusal.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { isProfileUnavailableForModel, resolveAuthProfileOrder } from "./order.js";
import { resolvePinnedTurnAllowedProfiles } from "./payer-affinity.js";
import { billingPhraseOfStoredProfile } from "./routability.js";
import type { AuthProfileStore } from "./types.js";

/**
 * Whether an account other than the named one may be used automatically for this chat and can serve the model now. With
 * no pool known (it could not be read) none can.
 */
export function anotherAccountServesNow(params: {
  cfg?: PlayerOneConfig;
  store: AuthProfileStore;
  namedAccount: string;
  provider: string;
  modelId: string;
  poolId: string | undefined;
  /** What the chat's turns are: an account switched off for such a turn does not count. */
  context: AvailabilityContext;
  now?: number;
}): boolean {
  const { cfg, store, namedAccount, provider, modelId, poolId, context } = params;
  if (!poolId) {
    return false;
  }
  const now = params.now ?? Date.now();
  const allowedProfiles = resolvePinnedTurnAllowedProfiles({
    store,
    profileId: namedAccount,
    provider,
    modelId,
    poolId,
    now,
  });
  const order = resolveAuthProfileOrder({
    ...(cfg ? { cfg } : {}),
    store,
    provider,
    modelId,
    poolId,
    ...(allowedProfiles ? { allowedProfiles } : {}),
    routableFor: "chat",
    named: [namedAccount],
    turnContext: context,
    now,
  });
  const refused = new Set(profilesRefusingModel({ provider, modelId, profileIds: order, now }));
  return order.some(
    (profileId) =>
      profileId !== namedAccount &&
      !refused.has(profileId) &&
      !isProfileUnavailableForModel(store, profileId, modelId, now),
  );
}

/** The store as the line reads it when the account gave way for no limit: without the rest its failure gave it. */
export function withoutRestOf(store: AuthProfileStore, profileId: string): AuthProfileStore {
  const { [profileId]: _rest, ...usageStats } = store.usageStats ?? {};
  return { ...store, usageStats };
}

/** Adds to a chat's line about another account serving that this one can bill. It names no account. */
export function sayWhenItBills(
  notice: { text: string; operatorText?: string },
  served: { store: AuthProfileStore; profileId: string; modelId?: string },
): void {
  const phrase = billingPhraseOfStoredProfile(served.store, served.profileId, served.modelId);
  const said =
    phrase === "pay_per_use"
      ? " The account serving now bills per use."
      : phrase === "plan_can_cost_extra"
        ? " The account serving now is on a plan that can cost extra."
        : "";
  notice.text += said;
  if (notice.operatorText) {
    notice.operatorText += said;
  }
}
