/**
 * The `account-billing` card's check and its Allow (`canon/permission-requests-billing.ts`). Lazily imported by the
 * permission-request host. Both read the account's billing as it stands now: the check refuses a card for an account
 * that is not a router or custom connection, and Allow writes nothing when the setting is no longer the one the card
 * showed (its digest). Allow writes through the one shared path (`apply.ts`), as the agent's change the operator
 * allowed: `by: "agent"` with the asking chat, the card's reason, and `allowedBy: "operator"`.
 */

import { accountOwnerBillingView } from "../../agents/auth-profiles/owner-billing.js";
import { loadAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { OwnerBillingView } from "../../canon/owner-billing.js";
import type { AccountBillingRequestChange } from "../../canon/permission-requests-billing.js";
import { PermissionRequestStaleError } from "../../permission-requests/registry.js";
import { applyConnectionBilling, applyModelBilling, type OwnerBillingApplyDeps, ownerBillingDigest } from "./apply.js";

export type AccountBillingRequestDeps = OwnerBillingApplyDeps & {
  readView?: (profileId: string) => OwnerBillingView | undefined;
};

function viewOf(profileId: string, deps: AccountBillingRequestDeps): OwnerBillingView | undefined {
  return (deps.readView ?? ((id: string) => accountOwnerBillingView(loadAuthProfileStore(), id)))(profileId);
}

/** Null when the card may be raised, else why not. */
export function checkAccountBillingChange(
  change: AccountBillingRequestChange,
  deps: AccountBillingRequestDeps = {},
): string | null {
  const view = viewOf(change.profileId, deps);
  if (!view) {
    return `${change.profileId} is not a router or custom connection here, so its billing is not set this way`;
  }
  return ownerBillingDigest(change.profileId, view) === change.digest
    ? null
    : `${change.label}'s billing changed since you read it: read it again with providers action=list`;
}

/** The operator's Allow: exactly the card's change, or nothing when the account's billing changed since it was shown. */
export async function applyAccountBillingRequest(
  change: AccountBillingRequestChange,
  record: { sessionKey?: string; requesterId: string; reason?: string },
  deps: AccountBillingRequestDeps = {},
): Promise<void> {
  const view = viewOf(change.profileId, deps);
  if (!view) {
    throw new Error(`Nothing was changed: ${change.label} is no longer a router or custom connection here.`);
  }
  if (ownerBillingDigest(change.profileId, view) !== change.digest) {
    throw new PermissionRequestStaleError(
      `Nothing was changed: ${change.label}'s billing changed since this was asked. Ask again.`,
      "billing",
    );
  }
  const setBy = {
    by: "agent" as const,
    session: record.sessionKey?.trim() || `agent:${record.requesterId}`,
    ...(record.reason?.trim() ? { reason: record.reason.trim() } : {}),
    allowedBy: "operator" as const,
  };
  const mode = change.mode === undefined ? undefined : change.mode === "not_set" ? null : change.mode;
  const applied = change.modelId
    ? await applyModelBilling({ profileId: change.profileId, modelId: change.modelId, mode: mode ?? null }, setBy, deps)
    : await applyConnectionBilling(
        {
          profileId: change.profileId,
          ...(mode !== undefined ? { mode } : {}),
          ...(change.clearModelOverrides ? { clearModelOverrides: true } : {}),
        },
        setBy,
        deps,
      );
  if (!applied.ok) {
    throw new Error(`Nothing was changed: ${applied.error.message}.`);
  }
}
