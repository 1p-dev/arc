/**
 * An account a person named (a chat's pick, `model@account`) that can't be used: switched off in Arc or for this kind of
 * turn, paused in its router, not listed by it right now, or with a sign-in that has expired. Another account that is on for Chat may answer in its
 * place. One that is only when picked never does (`order.ts`): with nothing else to ask, the model is refused with the
 * named account's own reason, and the pick stays saved for when the account can be used again. Every path that places or
 * keeps an account asks here.
 */

import type { AccountUseRefusal, AvailabilityContext } from "../../canon/availability-verdict.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { accountListsModel } from "../providers/router-account-lists.js";
import { switchedOffRouterOf } from "../providers/switched-off.js";
import { DEFAULT_ACCOUNT_POOL_ID, isPoolListFenced, readAccountPool } from "../routing/pools-store.js";
import { isPendingRouterDropIfSingleStore, isProfileIdForProvider } from "../routing/removed-account-refusal.js";
import { type TurnContextInput, refusalMayNameAccounts } from "../turn-use-scope.js";
import { accountUseRefusal, accountUseRefusalMessage, accountUseSubject } from "./account-use-refusal.js";
import { evaluateStoredCredentialEligibility } from "./credential-state.js";
import type { AuthProfileStore } from "./types.js";
import { isProfileDisabledUpstream, virtualAccountServesModel } from "./virtual-account-fields.js";

/** Why an account can't be used: one of its use switches, its router's pause or list, or no sign-in that works. */
export type AccountOffCode =
  | AccountUseRefusal
  | "disabled_upstream"
  | "router_switched_off"
  | "auth_expired"
  | "not_listed_by_router"
  | "model_not_offered";

export type NamedAccountOff = { profileId: string; code: AccountOffCode };

/** Whether an account is in the turn's pool: every pool's own list, Default's included once it exists. */
export function isOverrideInActivePool(profileId: string, activePoolId: string | undefined): boolean {
  if (!isPoolListFenced(activePoolId)) {
    return true;
  }
  try {
    const pool = readAccountPool(activePoolId || DEFAULT_ACCOUNT_POOL_ID);
    return Boolean(pool?.accountOrder.includes(profileId));
  } catch {
    return false;
  }
}

/** Why an account can't be used now; undefined when it can. */
function accountOffCode(
  store: AuthProfileStore,
  profileId: string,
  turnContext?: AvailabilityContext,
  now?: number,
): AccountOffCode | undefined {
  const refusal = accountUseRefusal(store, profileId, turnContext);
  if (refusal) {
    return refusal;
  }
  if (isProfileDisabledUpstream(store, profileId)) {
    return "disabled_upstream";
  }
  if (switchedOffRouterOf(store, profileId) !== undefined) {
    return "router_switched_off";
  }
  const credential = store.profiles?.[profileId]; // secret-scan-ok -- typed runtime value
  return credential && !evaluateStoredCredentialEligibility({ credential, now }).eligible ? "auth_expired" : undefined;
}

/**
 * The named account when it can't be used. Undefined when it can, or when it is no longer stored, another provider's, or
 * outside the turn's pool, which each have rules of their own. One its router doesn't list right now is neither stored
 * nor in a pool any more, and counts as one that can't be used until its deletion is confirmed.
 */
export function namedAccountOff(params: {
  store: AuthProfileStore;
  profileId: string | undefined;
  provider: string;
  /** Given, an account whose own model list leaves this model out can't be used for it. */
  modelId?: string;
  poolId?: string;
  turnContext?: AvailabilityContext;
  now?: number;
}): NamedAccountOff | undefined {
  const { store, provider } = params;
  const profileId = params.profileId?.trim();
  if (
    profileId &&
    isProfileIdForProvider(profileId, provider) &&
    isPendingRouterDropIfSingleStore(profileId, (id) => Boolean(store.profiles?.[id]))
  ) {
    return { profileId, code: "not_listed_by_router" };
  }
  const credential = profileId ? store.profiles?.[profileId] : undefined; // secret-scan-ok -- typed runtime value
  if (
    !profileId ||
    !credential ||
    normalizeProviderIdForAuth(credential.provider) !== normalizeProviderIdForAuth(provider)
  ) {
    return undefined;
  }
  const modelId = params.modelId?.trim();
  const offered =
    !modelId || (virtualAccountServesModel(credential, modelId) && accountListsModel(profileId, modelId) !== false);
  const code =
    accountOffCode(store, profileId, params.turnContext, params.now) ?? (offered ? undefined : "model_not_offered");
  return code && isOverrideInActivePool(profileId, params.poolId?.trim() || undefined)
    ? { profileId, code }
    : undefined;
}

/** The account's own reason, worded for whoever reads the turn: an outsider or a sandboxed session is told the reason alone. */
export function accountOffMessage(store: AuthProfileStore, off: NamedAccountOff, turn?: TurnContextInput): string {
  const outside = !refusalMayNameAccounts(turn);
  const subject = outside ? "This account" : accountUseSubject(store, off.profileId);
  if (off.code === "disabled_upstream") {
    return `${subject} is paused in its router.`;
  }
  if (off.code === "router_switched_off") {
    return outside
      ? `${subject} can't be used right now.`
      : `${subject} is behind a router that is switched off. Re-enable it under Admin → Accounts & Pools.`;
  }
  if (off.code === "model_not_offered") {
    return `${subject} doesn't offer this model.`;
  }
  if (off.code === "not_listed_by_router") {
    return outside ? `${subject} can't be used right now.` : `${subject} isn't listed by its router right now.`;
  }
  if (off.code === "auth_expired") {
    return outside ? `${subject} can't be used right now.` : `${subject} needs to be connected again.`;
  }
  return accountUseRefusalMessage(store, off.profileId, off.code, turn);
}
