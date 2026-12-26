/**
 * Lifting a router's own pause on one account behind it (`adapter.clearCooldown`): the router part of `cooldowns.clear`
 * and of using a limit reset. A router lifts one by switching the account off and on, so the caller holds the
 * operator's yes; `confirmSharedRouter` says that yes covers a router others use too.
 */

import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { isVirtualAccountCredential } from "../../agents/auth-profiles/virtual-account-fields.js";
import { getVirtualAccountAdapter } from "../../agents/providers/virtual-account-adapter.js";
import { resolveVirtualAccountUsageAuthForProfile } from "../../infra/provider-usage.auth.js";
import { routerAccountManagementConnection } from "./account-pause.js";

export type RouterAccountHold = {
  profileId: string;
  routerStillHolding: boolean;
  retryAt?: number;
  note?: string;
  requiresConfirm?: boolean;
  upstreamNotChecked?: boolean;
};

/** Whether the router says it isn't resting the account, so there is nothing there to clear or to ask a yes for. */
export async function routerHoldsNoCooldown(params: { store: AuthProfileStore; profileId: string }): Promise<boolean> {
  const cred = params.store.profiles[params.profileId];
  const adapter = isVirtualAccountCredential(cred) ? getVirtualAccountAdapter(cred.via.adapter) : undefined;
  if (!isVirtualAccountCredential(cred) || !adapter?.holdsCooldown) {
    return false;
  }
  try {
    const conn = routerAccountManagementConnection(await resolveVirtualAccountUsageAuthForProfile(params));
    return conn ? (await adapter.holdsCooldown(conn, cred.via)) === false : false;
  } catch {
    return false;
  }
}

/** What the router still holds after the clear, or undefined when it holds nothing (or the account has no router). */
export async function clearRouterAccountCooldown(params: {
  store: AuthProfileStore;
  profileId: string;
  confirmSharedRouter: boolean;
}): Promise<RouterAccountHold | undefined> {
  const { store, profileId } = params;
  const cred = store.profiles[profileId];
  if (!isVirtualAccountCredential(cred)) {
    return undefined;
  }
  const adapter = getVirtualAccountAdapter(cred.via.adapter);
  if (!adapter?.clearCooldown) {
    return {
      profileId,
      routerStillHolding: false,
      upstreamNotChecked: true,
      note: `Arc cleared its own cooldowns, but ${cred.via.label || cred.via.adapter} has no router cooldown-clear hook, so upstream router state was not checked.`,
    };
  }
  try {
    const auth = await resolveVirtualAccountUsageAuthForProfile({ store, profileId });
    const conn = routerAccountManagementConnection(auth);
    if (!conn) {
      return {
        profileId,
        routerStillHolding: true,
        note:
          auth?.resolutionIssue?.message ??
          "Router management key is not linked; Arc cleared its own cooldowns, but the router's state could not be checked.",
      };
    }
    const cleared = await adapter.clearCooldown(
      conn,
      cred.via,
      params.confirmSharedRouter ? { confirmSharedRouter: true } : undefined,
    );
    if (!cleared.routerStillHolding) {
      return undefined;
    }
    return {
      profileId,
      routerStillHolding: true,
      ...(cleared.retryAt !== undefined ? { retryAt: cleared.retryAt } : {}),
      ...(cleared.note ? { note: cleared.note } : {}),
      ...(cleared.requiresConfirm ? { requiresConfirm: true } : {}),
    };
  } catch (error) {
    return { profileId, routerStillHolding: true, note: error instanceof Error ? error.message : String(error) };
  }
}
