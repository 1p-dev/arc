/**
 * Locked store writers for operator-set router/custom connection billing
 * (`canon/owner-billing.ts`, A-1129-01, D-1130).
 *
 * Enforces eligibility (`supportsOwnerBillingProvider`), model id validation,
 * and override count caps inside the service that owns the data. Changing
 * billing NEVER modifies `accountPlace`, `accountKindPlaces`, `operatorDisabled`,
 * or routing tables (D-1130: billing choices never turn on automatic routing
 * or reverse an explicit disable).
 */

import {
  normalizeOwnerBillingModelId,
  OWNER_BILLING_BY_AGENT,
  OWNER_BILLING_BY_OPERATOR,
  parseOwnerBillingCleared,
  parseOwnerBillingEntry,
  OWNER_BILLING_MAX_MODELS_PER_ACCOUNT,
  type OwnerBillingEntry,
  type OwnerBillingMode,
  type OwnerBillingSetting,
  type OwnerBillingView,
  isOwnerBillingMode,
} from "../../canon/owner-billing.js";
import {
  accountOwnerBillingSetting,
  accountOwnerBillingView,
  type RouterBillingInheritingAccount,
  resolveStoredProfileOwnerBilling,
  routerBillingInheritingAccounts,
  supportsOwnerBillingProvider,
} from "./owner-billing-read.js";
import { updateAuthProfileStoreWithLock } from "./store.js";
import type { AuthProfileStore } from "./types.js";

export {
  accountOwnerBillingSetting,
  accountOwnerBillingView,
  type RouterBillingInheritingAccount,
  resolveStoredProfileOwnerBilling,
  routerBillingInheritingAccounts,
  supportsOwnerBillingProvider,
};

export type OwnerBillingWriteError =
  | "unknown_account"
  | "not_configurable"
  | "invalid_mode"
  | "invalid_model_id"
  | "too_many_models"
  | "invalid_setter"
  | "unwritten";

export type OwnerBillingWriteResult =
  | { ok: true; ownerBilling: OwnerBillingView }
  | { ok: false; error: OwnerBillingWriteError };

/**
 * Who sets a value: the operator from Accounts (the default), or an agent's call confirmed in `session` with its
 * `reason` (the `providers` tool's set_billing). Recorded on the entry, so the owner sees who set it.
 */
export type OwnerBillingSetBy =
  | { by: "operator" }
  | { by: "agent"; session: string; reason?: string; allowedBy?: "operator" };

/** The stored entry for `mode` set by `setBy` now, or undefined when the agent's session or why is malformed. */
function entryFor(
  mode: OwnerBillingMode,
  setBy: OwnerBillingSetBy | undefined,
  now: number,
): OwnerBillingEntry | undefined {
  const at = new Date(now).toISOString();
  if (!setBy || setBy.by === "operator") {
    return { mode, by: OWNER_BILLING_BY_OPERATOR, at };
  }
  // Through the canon's own parse, so what is written is exactly what is read back.
  return parseOwnerBillingEntry({
    mode,
    by: OWNER_BILLING_BY_AGENT,
    at,
    session: setBy.session,
    ...(setBy.reason ? { reason: setBy.reason } : {}),
    ...(setBy.allowedBy ? { allowedBy: setBy.allowedBy } : {}),
  });
}

function writeSettingEntry(store: AuthProfileStore, profileId: string, next: OwnerBillingSetting | undefined): void {
  const existing = { ...store.ownerBilling };
  if (next && (next.default || next.cleared || (next.models && Object.keys(next.models).length > 0))) {
    existing[profileId] = next;
  } else {
    delete existing[profileId];
  }
  store.ownerBilling = Object.keys(existing).length > 0 ? existing : undefined;
}

/** Set or clear (`mode: null`) the connection-wide default billing mode for one router/custom account. */
export async function setAccountOwnerBilling(
  params: {
    profileId: string;
    mode: OwnerBillingMode | null;
    now?: number;
    agentDir?: string;
    setBy?: OwnerBillingSetBy;
  },
  deps: { update: typeof updateAuthProfileStoreWithLock } = { update: updateAuthProfileStoreWithLock },
): Promise<OwnerBillingWriteResult> {
  if (params.mode !== null && !isOwnerBillingMode(params.mode)) {
    return { ok: false, error: "invalid_mode" };
  }
  const entry: OwnerBillingEntry | undefined =
    params.mode === null ? undefined : entryFor(params.mode, params.setBy, params.now ?? Date.now());
  if (params.mode !== null && !entry) {
    return { ok: false, error: "invalid_setter" };
  }

  let refused: OwnerBillingWriteError | undefined;
  let view: OwnerBillingView | undefined;
  const store = await deps.update({
    ...(params.agentDir ? { agentDir: params.agentDir } : {}),
    updater: (fresh) => {
      const profile = fresh.profiles[params.profileId];
      if (!profile) {
        refused = "unknown_account";
        return false;
      }
      if (!supportsOwnerBillingProvider(profile.provider, profile)) {
        refused = "not_configurable";
        return false;
      }
      const prev = fresh.ownerBilling?.[params.profileId];
      // An agent's Not set leaves a trace of who cleared it; any other choice drops one.
      const cleared =
        !entry && params.setBy?.by === "agent"
          ? parseOwnerBillingCleared({
              by: OWNER_BILLING_BY_AGENT,
              at: new Date(params.now ?? Date.now()).toISOString(),
              session: params.setBy.session,
              ...(params.setBy.reason ? { reason: params.setBy.reason } : {}),
            })
          : undefined;
      const next: OwnerBillingSetting | undefined =
        entry || prev?.models || cleared
          ? {
              ...(entry ? { default: entry } : {}),
              ...(prev?.models ? { models: { ...prev.models } } : {}),
              ...(cleared ? { cleared } : {}),
            }
          : undefined;
      writeSettingEntry(fresh, params.profileId, next);
      view = accountOwnerBillingView(fresh, params.profileId);
      return true;
    },
  });

  if (refused) {
    return { ok: false, error: refused };
  }
  return store && view ? { ok: true, ownerBilling: view } : { ok: false, error: "unwritten" };
}

/** Set or clear (`mode: null`) one per-model billing override on a router/custom account. */
export async function setModelOwnerBilling(
  params: {
    profileId: string;
    modelId: string;
    mode: OwnerBillingMode | null;
    now?: number;
    agentDir?: string;
    setBy?: OwnerBillingSetBy;
  },
  deps: { update: typeof updateAuthProfileStoreWithLock } = { update: updateAuthProfileStoreWithLock },
): Promise<OwnerBillingWriteResult> {
  if (params.mode !== null && !isOwnerBillingMode(params.mode)) {
    return { ok: false, error: "invalid_mode" };
  }
  const normalizedModelId = normalizeOwnerBillingModelId(params.modelId);
  if (!normalizedModelId) {
    return { ok: false, error: "invalid_model_id" };
  }
  const entry: OwnerBillingEntry | undefined =
    params.mode === null ? undefined : entryFor(params.mode, params.setBy, params.now ?? Date.now());
  if (params.mode !== null && !entry) {
    return { ok: false, error: "invalid_setter" };
  }

  let refused: OwnerBillingWriteError | undefined;
  let view: OwnerBillingView | undefined;
  const store = await deps.update({
    ...(params.agentDir ? { agentDir: params.agentDir } : {}),
    updater: (fresh) => {
      const profile = fresh.profiles[params.profileId];
      if (!profile) {
        refused = "unknown_account";
        return false;
      }
      if (!supportsOwnerBillingProvider(profile.provider, profile)) {
        refused = "not_configurable";
        return false;
      }
      const prev = fresh.ownerBilling?.[params.profileId];
      const nextModels: Record<string, OwnerBillingEntry> = {};
      const targetLower = normalizedModelId.toLowerCase();
      for (const [key, value] of Object.entries(prev?.models ?? {})) {
        // Deduplicate case-variants when replacing or deleting an override.
        if (key.trim().toLowerCase() === targetLower) {
          continue;
        }
        nextModels[key] = value;
      }
      if (entry) {
        if (Object.keys(nextModels).length >= OWNER_BILLING_MAX_MODELS_PER_ACCOUNT) {
          refused = "too_many_models";
          return false;
        }
        nextModels[normalizedModelId] = entry;
      }
      const hasModels = Object.keys(nextModels).length > 0;
      const next: OwnerBillingSetting | undefined =
        prev?.default || hasModels || prev?.cleared
          ? {
              ...(prev?.default ? { default: prev.default } : {}),
              ...(hasModels ? { models: nextModels } : {}),
              ...(prev?.cleared ? { cleared: prev.cleared } : {}),
            }
          : undefined;
      writeSettingEntry(fresh, params.profileId, next);
      view = accountOwnerBillingView(fresh, params.profileId);
      return true;
    },
  });

  if (refused) {
    return { ok: false, error: refused };
  }
  return store && view ? { ok: true, ownerBilling: view } : { ok: false, error: "unwritten" };
}

/** Clear all per-model billing overrides on a router/custom account while preserving its connection default. */
export async function clearModelOwnerBillingOverrides(
  params: { profileId: string; agentDir?: string },
  deps: { update: typeof updateAuthProfileStoreWithLock } = { update: updateAuthProfileStoreWithLock },
): Promise<OwnerBillingWriteResult> {
  let refused: OwnerBillingWriteError | undefined;
  let view: OwnerBillingView | undefined;
  const store = await deps.update({
    ...(params.agentDir ? { agentDir: params.agentDir } : {}),
    updater: (fresh) => {
      const profile = fresh.profiles[params.profileId];
      if (!profile) {
        refused = "unknown_account";
        return false;
      }
      if (!supportsOwnerBillingProvider(profile.provider, profile)) {
        refused = "not_configurable";
        return false;
      }
      const prev = fresh.ownerBilling?.[params.profileId];
      const next: OwnerBillingSetting | undefined =
        prev?.default || prev?.cleared
          ? { ...(prev.default ? { default: prev.default } : {}), ...(prev.cleared ? { cleared: prev.cleared } : {}) }
          : undefined;
      writeSettingEntry(fresh, params.profileId, next);
      view = accountOwnerBillingView(fresh, params.profileId);
      return true;
    },
  });

  if (refused) {
    return { ok: false, error: refused };
  }
  return store && view ? { ok: true, ownerBilling: view } : { ok: false, error: "unwritten" };
}

/**
 * Clear stored ownerBilling for every profile of `providerId` (called when a
 * non-operator changes a connection's endpoint or replaces its credentials so a
 * different target never inherits Flat rate or Free). Returns the cleared ids.
 */
export async function clearProviderOwnerBilling(
  params: { providerId: string; agentDir?: string },
  deps: { update: typeof updateAuthProfileStoreWithLock } = { update: updateAuthProfileStoreWithLock },
): Promise<string[]> {
  const target = params.providerId.trim().toLowerCase();
  if (!target) {
    return [];
  }
  const cleared: string[] = [];
  await deps.update({
    ...(params.agentDir ? { agentDir: params.agentDir } : {}),
    updater: (fresh) => {
      if (!fresh.ownerBilling || Object.keys(fresh.ownerBilling).length === 0) {
        return false;
      }
      const next = { ...fresh.ownerBilling };
      for (const profileId of Object.keys(next)) {
        const profile = fresh.profiles[profileId];
        const owner =
          typeof profile?.provider === "string" && profile.provider.trim()
            ? profile.provider.trim().toLowerCase()
            : profileId.split(":")[0]?.trim().toLowerCase();
        if (owner === target) {
          delete next[profileId];
          cleared.push(profileId);
        }
      }
      if (cleared.length === 0) {
        return false;
      }
      if (Object.keys(next).length > 0) {
        fresh.ownerBilling = next;
      } else {
        delete fresh.ownerBilling;
      }
      return true;
    },
  });
  return cleared;
}
