/**
 * Usage-driven `metadata.paidExtra` persistence for subscription sign-ins (D-1204).
 *
 * When an authoritative, non-stale, non-errored usage read (direct or `via` adapter)
 * reports paid extra usage enabled (e.g. Claude `extra_usage.is_enabled === true`,
 * Codex paid credits enabled), persists `metadata.paidExtra = "on"` on the profile so
 * `credentialDrawsPaidExtra` / `billingPhraseOfRow` classify it as `"plan_can_cost_extra"`
 * (`canBill: true`) and hold automatic billable uses behind one clear operator Allow.
 * When an authoritative usage read reports paid extra disabled, clears it cleanly to `"off"`.
 * When `snapshot.extraUsage` is absent (unreported), leaves the profile untouched so Arc
 * never invents a false billing block.
 */

import { PAID_EXTRA_METADATA_KEY } from "../../canon/billing-phrase.js";
import type { ProviderUsageSnapshot, UsageSummary } from "../../infra/provider-usage.types.js";
import { accountKindForCredential } from "../account-plan-predicate.js";
import { normalizeProviderId } from "../provider-id.js";
import { loadAuthProfileStoreForRuntime, updateAuthProfileStoreWithLock } from "./store.js";
import type { AuthProfileCredential, AuthProfileStore } from "./types.js";
import { formatVirtualAccountPlanLabel, isVirtualAccountCredential } from "./virtual-account-fields.js";

/**
 * Optional identity assertion captured when the usage request started, so a
 * delayed or reordered response can never persist `metadata.paidExtra` onto a
 * profile slot that was replaced or re-bound to another account.
 */
export type PaidExtraExpectedIdentity = {
  provider?: string;
  isVirtual?: boolean;
  viaRef?: string;
  accountId?: string;
};

function desiredPaidExtraValue(snapshot: ProviderUsageSnapshot): "on" | "off" | undefined {
  if (!snapshot.profileId || snapshot.error || snapshot.refreshIssue || snapshot.stale === true) {
    return undefined;
  }
  if (!snapshot.extraUsage || typeof snapshot.extraUsage.enabled !== "boolean") {
    return undefined;
  }
  return snapshot.extraUsage.enabled ? "on" : "off";
}

function isSubscriptionSignIn(store: AuthProfileStore, profileId: string): boolean {
  const cred = store.profiles?.[profileId];
  if (!cred || cred.type === "machine") {
    return false;
  }
  return accountKindForCredential(cred.provider, cred) === "subscription";
}

function matchesExpectedAccount(
  cred: AuthProfileCredential,
  snapshot: ProviderUsageSnapshot,
  expected?: PaidExtraExpectedIdentity,
): boolean {
  const expectedProvider = normalizeProviderId(expected?.provider ?? snapshot.provider);
  const actualProvider = normalizeProviderId(cred.provider);
  if (expectedProvider && actualProvider && expectedProvider !== actualProvider) {
    return false;
  }
  const actualVirtual = isVirtualAccountCredential(cred);
  if (expected?.isVirtual !== undefined && actualVirtual !== expected.isVirtual) {
    return false;
  }
  if (expected?.viaRef) {
    if (!actualVirtual || cred.via.ref !== expected.viaRef) {
      return false;
    }
  }
  const expectedAccountId = expected?.accountId?.trim() || snapshot.accountId?.trim();
  if (expectedAccountId) {
    let actualAccountId: string | undefined;
    if (actualVirtual) {
      actualAccountId = cred.display?.accountId?.trim();
    } else if (cred.type === "oauth" && "accountId" in cred && typeof cred.accountId === "string") {
      actualAccountId = cred.accountId.trim();
    }
    if (actualAccountId && actualAccountId !== expectedAccountId) {
      return false;
    }
  }
  return true;
}

/**
 * Persist `metadata.paidExtra` for one authoritative per-profile usage snapshot when its
 * observed paid-extra state differs from what is stored. Returns true when a write occurred.
 */
export async function syncProfilePaidExtraFromUsageSnapshot(
  params: {
    snapshot: ProviderUsageSnapshot;
    store?: AuthProfileStore;
    agentDir?: string;
    expectedIdentity?: PaidExtraExpectedIdentity;
  },
  deps: {
    loadStore?: (agentDir?: string) => AuthProfileStore;
    update?: typeof updateAuthProfileStoreWithLock;
  } = {},
): Promise<boolean> {
  const nextValue = desiredPaidExtraValue(params.snapshot);
  const profileId = params.snapshot.profileId;
  if (!nextValue || !profileId) {
    return false;
  }
  const currentStore = params.store ?? (deps.loadStore ?? loadAuthProfileStoreForRuntime)(params.agentDir);
  if (!isSubscriptionSignIn(currentStore, profileId)) {
    return false;
  }
  const currentCred = currentStore.profiles[profileId];
  if (!currentCred || !matchesExpectedAccount(currentCred, params.snapshot, params.expectedIdentity)) {
    return false;
  }
  const currentValue = currentCred.metadata?.[PAID_EXTRA_METADATA_KEY];
  const alreadyMatches =
    (nextValue === "on" && (currentValue === "on" || (currentValue as unknown) === true)) ||
    (nextValue === "off" && (currentValue === "off" || (currentValue as unknown) === false));
  if (alreadyMatches) {
    return false;
  }
  const update = deps.update ?? updateAuthProfileStoreWithLock;
  let wrote = false;
  await update({
    ...(params.agentDir ? { agentDir: params.agentDir } : {}),
    updater: (fresh) => {
      if (!isSubscriptionSignIn(fresh, profileId)) {
        return false;
      }
      const cred = fresh.profiles[profileId];
      if (!cred || !matchesExpectedAccount(cred, params.snapshot, params.expectedIdentity)) {
        return false;
      }
      const existing = cred.metadata?.[PAID_EXTRA_METADATA_KEY];
      if (existing === nextValue) {
        return false;
      }
      cred.metadata = { ...cred.metadata, [PAID_EXTRA_METADATA_KEY]: nextValue };
      wrote = true;
      return true;
    },
  });
  if (wrote && params.store?.profiles?.[profileId]) {
    const target = params.store.profiles[profileId];
    target.metadata = { ...target.metadata, [PAID_EXTRA_METADATA_KEY]: nextValue };
  }
  return wrote;
}

type StoredVirtualAccountRecord = {
  provider: string;
  profileSource: "oauth" | "api_key";
  email?: string;
  orgName?: string;
  accountId?: string;
  plan?: string;
  planLabel?: string;
  fetchedAt: number;
  details?: Record<string, unknown>;
};

type AuthProfileStoreWithAccounts = AuthProfileStore & {
  accounts?: Record<string, StoredVirtualAccountRecord>;
};

/**
 * Persist an observed virtual-account plan tier (`snapshot.plan`, e.g. `"Claude Max 20x"`,
 * `"ChatGPT Plus"`, `"Google AI Pro"`) into `store.accounts[profileId]` keyed with
 * `details.viaRef` so `onboard.status` and `harnesses.pool.get` display the real tier immediately
 * without waiting for a fresh usage poll or fabricating unobserved tiers.
 */
export async function syncVirtualAccountPlanFromUsageSnapshot(
  params: {
    snapshot: ProviderUsageSnapshot;
    store?: AuthProfileStore;
    agentDir?: string;
    expectedIdentity?: PaidExtraExpectedIdentity;
    now?: number;
  },
  deps: {
    loadStore?: (agentDir?: string) => AuthProfileStore;
    update?: typeof updateAuthProfileStoreWithLock;
  } = {},
): Promise<boolean> {
  const profileId = params.snapshot.profileId;
  if (!profileId || params.snapshot.error || params.snapshot.refreshIssue || params.snapshot.stale === true) {
    return false;
  }
  const rawPlan = typeof params.snapshot.plan === "string" ? params.snapshot.plan.trim() : "";
  if (!rawPlan) {
    return false;
  }
  const currentStore = (params.store ??
    (deps.loadStore ?? loadAuthProfileStoreForRuntime)(params.agentDir)) as AuthProfileStoreWithAccounts;
  const currentCred = currentStore.profiles?.[profileId];
  if (!currentCred || !isVirtualAccountCredential(currentCred)) {
    return false;
  }
  if (!matchesExpectedAccount(currentCred, params.snapshot, params.expectedIdentity)) {
    return false;
  }
  const formattedPlan = formatVirtualAccountPlanLabel(currentCred.provider, rawPlan);
  if (!formattedPlan) {
    return false;
  }
  const existingAccount = currentStore.accounts?.[profileId];
  const existingViaRef =
    typeof existingAccount?.details?.viaRef === "string" ? existingAccount.details.viaRef.trim() : undefined;
  if (existingAccount?.planLabel === formattedPlan && existingViaRef === currentCred.via.ref) {
    return false;
  }
  const observedAt = params.now ?? Date.now();
  const update = deps.update ?? updateAuthProfileStoreWithLock;
  let wrote = false;
  await update({
    ...(params.agentDir ? { agentDir: params.agentDir } : {}),
    updater: (fresh) => {
      const freshWithAccounts = fresh as AuthProfileStoreWithAccounts;
      const cred = freshWithAccounts.profiles?.[profileId];
      if (!cred || !isVirtualAccountCredential(cred)) {
        return false;
      }
      if (!matchesExpectedAccount(cred, params.snapshot, params.expectedIdentity)) {
        return false;
      }
      const prev = freshWithAccounts.accounts?.[profileId];
      const prevViaRef = typeof prev?.details?.viaRef === "string" ? prev.details.viaRef.trim() : undefined;
      if (prev?.planLabel === formattedPlan && prevViaRef === cred.via.ref) {
        return false;
      }
      const sameSlot = !prevViaRef || prevViaRef === cred.via.ref;
      const baseDetails = sameSlot && prev?.details ? { ...prev.details } : {};
      freshWithAccounts.accounts ??= {};
      freshWithAccounts.accounts[profileId] = {
        ...(sameSlot && prev ? prev : {}),
        provider: cred.provider,
        profileSource: cred.accountKind === "api" ? "api_key" : "oauth",
        ...(cred.display?.email ? { email: cred.display.email } : {}),
        ...(cred.display?.orgName ? { orgName: cred.display.orgName } : {}),
        ...(cred.display?.accountId ? { accountId: cred.display.accountId } : {}),
        plan: rawPlan,
        planLabel: formattedPlan,
        fetchedAt: observedAt,
        details: { ...baseDetails, viaRef: cred.via.ref },
      };
      wrote = true;
      return true;
    },
  });
  const storeWithAccounts = params.store as AuthProfileStoreWithAccounts | undefined;
  if (
    wrote &&
    storeWithAccounts?.profiles?.[profileId] &&
    isVirtualAccountCredential(storeWithAccounts.profiles[profileId])
  ) {
    const cred = storeWithAccounts.profiles[profileId];
    const prev = storeWithAccounts.accounts?.[profileId];
    const prevViaRef = typeof prev?.details?.viaRef === "string" ? prev.details.viaRef.trim() : undefined;
    const sameSlot = !prevViaRef || prevViaRef === cred.via.ref;
    storeWithAccounts.accounts ??= {};
    storeWithAccounts.accounts[profileId] = {
      ...(sameSlot && prev ? prev : {}),
      provider: cred.provider,
      profileSource: cred.accountKind === "api" ? "api_key" : "oauth",
      ...(cred.display?.email ? { email: cred.display.email } : {}),
      ...(cred.display?.orgName ? { orgName: cred.display.orgName } : {}),
      ...(cred.display?.accountId ? { accountId: cred.display.accountId } : {}),
      plan: rawPlan,
      planLabel: formattedPlan,
      fetchedAt: observedAt,
      details: { ...(sameSlot && prev?.details ? prev.details : {}), viaRef: cred.via.ref },
    };
  }
  return wrote;
}

/** Batch-sync `metadata.paidExtra` for all authoritative per-profile snapshots in a usage summary. */
export async function syncUsageSummaryPaidExtra(
  summary: UsageSummary,
  options: { store?: AuthProfileStore; agentDir?: string } = {},
  deps?: {
    loadStore?: (agentDir?: string) => AuthProfileStore;
    update?: typeof updateAuthProfileStoreWithLock;
  },
): Promise<string[]> {
  const updated: string[] = [];
  const seen = new Set<string>();
  for (const snapshot of summary.providers) {
    const profileId = snapshot.profileId;
    if (!profileId || seen.has(profileId) || desiredPaidExtraValue(snapshot) === undefined) {
      continue;
    }
    seen.add(profileId);
    const wrote = await syncProfilePaidExtraFromUsageSnapshot(
      { snapshot, store: options.store, agentDir: options.agentDir },
      deps,
    );
    if (wrote) {
      updated.push(profileId);
    }
  }
  return updated;
}
