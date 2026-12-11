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
import { resolveProviderCapabilities } from "../provider-capabilities.js";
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

function hasTransientPlanProfile(provider: string): boolean {
  return resolveProviderCapabilities(provider).transientPlanProfile;
}

/**
 * Refresh the stored `fetchedAt` timestamp for an unchanged virtual-account plan at least this often
 * when a fresh upstream plan observation arrives (6h matches the Claude plan cache TTL and guarantees
 * at least daily confirmation without writing disk on every 10-minute usage poll).
 */
export const VIRTUAL_PLAN_FETCHED_AT_REFRESH_MS = 6 * 60 * 60 * 1000;

function shouldRefreshVirtualPlanFetchedAt(existingFetchedAt: number | undefined, observedAt: number): boolean {
  if (typeof existingFetchedAt !== "number" || !Number.isFinite(existingFetchedAt) || existingFetchedAt <= 0) {
    return true;
  }
  return observedAt - existingFetchedAt >= VIRTUAL_PLAN_FETCHED_AT_REFRESH_MS;
}

function clearPersistedVirtualPlan(
  accounts: Record<string, StoredVirtualAccountRecord> | undefined,
  profileId: string,
  viaRef: string,
): boolean {
  const prev = accounts?.[profileId];
  if (!prev) {
    return false;
  }
  const prevViaRef = typeof prev.details?.viaRef === "string" ? prev.details.viaRef.trim() : undefined;
  const sameSlot = prevViaRef === viaRef;
  if (!sameSlot) {
    delete accounts[profileId];
    return true;
  }
  if (prev.plan === undefined && prev.planLabel === undefined) {
    return false;
  }
  const { plan: _plan, planLabel: _planLabel, ...rest } = prev;
  if (!rest.email && !rest.orgName && !rest.accountId) {
    delete accounts[profileId];
  } else {
    accounts[profileId] = rest;
  }
  return true;
}

/**
 * Persist an observed virtual-account plan tier (`snapshot.plan`, e.g. `"Claude Max 20x"`,
 * `"ChatGPT Plus"`, `"Google AI Pro"`) into `store.accounts[profileId]` keyed with
 * `details.viaRef` so `onboard.status` and `harnesses.pool.get` display the real tier immediately
 * without waiting for a fresh usage poll or fabricating unobserved tiers.
 *
 * Clears stale persisted tiers when `accountKind === "api"`, or when a fresh authoritative usage
 * read reports no tier (preserving Claude/Antigravity's persisted tier across transient best-effort
 * profile misses).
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
  const currentStore = (params.store ??
    (deps.loadStore ?? loadAuthProfileStoreForRuntime)(params.agentDir)) as AuthProfileStoreWithAccounts;
  const currentCred = currentStore.profiles?.[profileId];
  if (!currentCred || !isVirtualAccountCredential(currentCred)) {
    return false;
  }
  if (!matchesExpectedAccount(currentCred, params.snapshot, params.expectedIdentity)) {
    return false;
  }
  if (params.snapshot.viaRef && params.snapshot.viaRef !== currentCred.via.ref) {
    return false;
  }
  const isApi = currentCred.accountKind === "api";
  const rawPlan = isApi ? "" : typeof params.snapshot.plan === "string" ? params.snapshot.plan.trim() : "";
  const formattedPlan = rawPlan ? formatVirtualAccountPlanLabel(currentCred.provider, rawPlan) : undefined;
  const normalizedProvider = normalizeProviderId(currentCred.provider);
  const shouldClear =
    isApi || (!formattedPlan && !hasTransientPlanProfile(normalizedProvider) && !currentCred.display?.plan);

  const existingAccount = currentStore.accounts?.[profileId];
  const existingViaRef =
    typeof existingAccount?.details?.viaRef === "string" ? existingAccount.details.viaRef.trim() : undefined;

  if (shouldClear) {
    const needsClear =
      Boolean(existingAccount) &&
      (existingViaRef !== currentCred.via.ref ||
        existingAccount?.plan !== undefined ||
        existingAccount?.planLabel !== undefined);
    if (!needsClear) {
      return false;
    }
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
        if (clearPersistedVirtualPlan(freshWithAccounts.accounts, profileId, cred.via.ref)) {
          wrote = true;
          return true;
        }
        return false;
      },
    });
    const storeWithAccounts = params.store as AuthProfileStoreWithAccounts | undefined;
    if (
      wrote &&
      storeWithAccounts?.profiles?.[profileId] &&
      isVirtualAccountCredential(storeWithAccounts.profiles[profileId])
    ) {
      clearPersistedVirtualPlan(storeWithAccounts.accounts, profileId, storeWithAccounts.profiles[profileId].via.ref);
    }
    return wrote;
  }

  if (!formattedPlan) {
    return false;
  }
  const explicitPlanObservedAt =
    typeof params.snapshot.planObservedAt === "number" &&
    Number.isFinite(params.snapshot.planObservedAt) &&
    params.snapshot.planObservedAt > 0
      ? params.snapshot.planObservedAt
      : undefined;
  const unchangedPlan = existingAccount?.planLabel === formattedPlan && existingViaRef === currentCred.via.ref;
  if (
    unchangedPlan &&
    (explicitPlanObservedAt === undefined ||
      !shouldRefreshVirtualPlanFetchedAt(existingAccount?.fetchedAt, explicitPlanObservedAt))
  ) {
    return false;
  }
  const update = deps.update ?? updateAuthProfileStoreWithLock;
  let wrote = false;
  await update({
    ...(params.agentDir ? { agentDir: params.agentDir } : {}),
    updater: (fresh) => {
      const freshWithAccounts = fresh as AuthProfileStoreWithAccounts;
      const cred = freshWithAccounts.profiles?.[profileId];
      if (!cred || !isVirtualAccountCredential(cred) || cred.accountKind === "api") {
        return false;
      }
      if (!matchesExpectedAccount(cred, params.snapshot, params.expectedIdentity)) {
        return false;
      }
      const prev = freshWithAccounts.accounts?.[profileId];
      const prevViaRef = typeof prev?.details?.viaRef === "string" ? prev.details.viaRef.trim() : undefined;
      if (
        prev?.planLabel === formattedPlan &&
        prevViaRef === cred.via.ref &&
        (explicitPlanObservedAt === undefined ||
          !shouldRefreshVirtualPlanFetchedAt(prev?.fetchedAt, explicitPlanObservedAt))
      ) {
        return false;
      }
      const sameSlot = prevViaRef === cred.via.ref;
      const baseDetails = sameSlot && prev?.details ? { ...prev.details } : {};
      const nextFetchedAt = explicitPlanObservedAt ?? (sameSlot ? (prev?.fetchedAt ?? 0) : 0);
      freshWithAccounts.accounts ??= {};
      freshWithAccounts.accounts[profileId] = {
        ...(sameSlot && prev ? prev : {}),
        provider: cred.provider,
        profileSource: "oauth",
        ...(cred.display?.email ? { email: cred.display.email } : {}),
        ...(cred.display?.orgName ? { orgName: cred.display.orgName } : {}),
        ...(cred.display?.accountId ? { accountId: cred.display.accountId } : {}),
        plan: rawPlan,
        planLabel: formattedPlan,
        fetchedAt: nextFetchedAt,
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
    const sameSlot = prevViaRef === cred.via.ref;
    storeWithAccounts.accounts ??= {};
    storeWithAccounts.accounts[profileId] = {
      ...(sameSlot && prev ? prev : {}),
      provider: cred.provider,
      profileSource: "oauth",
      ...(cred.display?.email ? { email: cred.display.email } : {}),
      ...(cred.display?.orgName ? { orgName: cred.display.orgName } : {}),
      ...(cred.display?.accountId ? { accountId: cred.display.accountId } : {}),
      plan: rawPlan,
      planLabel: formattedPlan,
      fetchedAt: explicitPlanObservedAt ?? (sameSlot ? (prev?.fetchedAt ?? 0) : 0),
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
