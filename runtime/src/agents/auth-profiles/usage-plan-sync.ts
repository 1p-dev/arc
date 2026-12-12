/**
 * Usage-driven plan-label refresh for direct OAuth subscription accounts (T-1211).
 *
 * When an authoritative usage reading shows a window reset or tier change, on an explicit
 * operator refresh (`force`), or when the stored account metadata is older than the daily
 * refresh window (`PLAN_REFRESH_MAX_AGE_MS`), re-reads the provider's account identity
 * (`fetchAccountIdentity` plugin hook, e.g. Claude `/api/oauth/profile`) and persists the
 * updated plan into `store.accounts[profileId]` with compare-and-set credential binding.
 */

import { resolvePlayerOneCanonicalAuthDir } from "../../canon/paths.js";
import type { ProviderAuth } from "../../infra/provider-usage.auth.js";
import type { UsageCommitPatch, UsageRefreshContext } from "../../infra/provider-usage.orchestrator.js";
import { didUsageShowResetOrTierChange, PLAN_REFRESH_MAX_AGE_MS } from "../../infra/provider-usage.shared.js";
import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import {
  fetchProviderAccountIdentityWithPlugin,
  providerSupportsAccountIdentityWithPlugin,
} from "../../plugins/provider-runtime.runtime.js";
import { asStoredOAuthProfile, bindAccountToCredential } from "./account-identity.js";
import type { StoredProviderAccount } from "./accounts.js";
import { upsertAuthProfileAccount } from "./profiles.js";
import { ensureAuthProfileStore } from "./store.js";
import type { AuthProfileStore } from "./types.js";
import { formatVirtualAccountPlanLabel } from "./virtual-account-fields.js";

const RESET_REFRESH_COOLDOWN_MS = 60_000;
const DAILY_BACKSTOP_COOLDOWN_MS = PLAN_REFRESH_MAX_AGE_MS;

const recentResetAttempts = new Map<string, number>();
const recentBackstopAttempts = new Map<string, number>();
const noPlanIdentityProfiles = new Set<string>();
const lastSyncedTransition = new Map<string, { storedPlan: string; syncedPlan: string; at: number }>();

export function resetDirectAccountPlanRefreshStateForTests(): void {
  recentResetAttempts.clear();
  recentBackstopAttempts.clear();
  noPlanIdentityProfiles.clear();
  lastSyncedTransition.clear();
}

const CREDIT_BALANCE_SUFFIX_RE = /\s+\(\$[0-9.,]+\)$/u;
const CREDIT_BALANCE_ONLY_RE = /^\$[0-9.,]+$/u;

function hasCreditBalanceSuffix(raw: string): boolean {
  return CREDIT_BALANCE_SUFFIX_RE.test(raw) || CREDIT_BALANCE_ONLY_RE.test(raw);
}

/**
 * Strip Codex credit-balance suffixes (e.g. `"pro ($0.00)"` -> `"pro"`, `"$0.00"` -> `""`)
 * so plan comparisons match the stored tier label without looping or dropping credit text.
 */
function stripPlanCreditBalanceSuffix(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || CREDIT_BALANCE_ONLY_RE.test(trimmed)) {
    return "";
  }
  return trimmed.replace(CREDIT_BALANCE_SUFFIX_RE, "").trim();
}

export type DirectAccountPlanRefreshDeps = {
  supportsIdentity?: (provider: string) => Promise<boolean>;
  fetchIdentity?: (params: {
    provider: string;
    access: string;
    fetchFn: typeof fetch;
  }) => Promise<{ account: StoredProviderAccount; mergeExisting?: boolean } | undefined>;
  loadStore?: (agentDir: string) => AuthProfileStore;
  upsertAccount?: typeof upsertAuthProfileAccount;
};

export async function refreshDirectAccountPlanFromUsageSnapshot(
  params: {
    snapshot: ProviderUsageSnapshot;
    auth: ProviderAuth;
    context?: UsageRefreshContext;
    now: number;
    agentDir?: string;
    fetchFn: typeof fetch;
  },
  deps: DirectAccountPlanRefreshDeps = {},
): Promise<UsageCommitPatch | undefined> {
  const { snapshot, auth, context, now, fetchFn } = params;
  const profileId = snapshot.profileId;
  if (!profileId || snapshot.error || snapshot.refreshIssue || snapshot.stale === true) {
    return undefined;
  }
  if (auth.virtualAccount || auth.credentialType !== "oauth" || !auth.token) {
    return undefined;
  }

  const resetOrTierChange = didUsageShowResetOrTierChange(context?.previous, snapshot);
  const isForce = context?.force === true;
  const rawStoredPlan = auth.account?.planLabel?.trim() || auth.account?.plan?.trim() || "";
  const normalizedStoredPlan = stripPlanCreditBalanceSuffix(rawStoredPlan);
  const storedFetchedAt = auth.account?.fetchedAt;
  const hasFreshFetchedAt =
    typeof storedFetchedAt === "number" &&
    Number.isFinite(storedFetchedAt) &&
    storedFetchedAt > 0 &&
    now - storedFetchedAt < PLAN_REFRESH_MAX_AGE_MS;
  // Do not treat an empty plan as stale when fetchedAt is already fresh (e.g. xAI OIDC
  // userinfo never carries a plan tier; re-reading on every 5-min poll would loop).
  const isStaleOrMissing = !hasFreshFetchedAt;

  const rawSnapPlan = typeof snapshot.plan === "string" ? snapshot.plan.trim() : "";
  const snapshotCarriedCreditSuffix = rawSnapPlan ? hasCreditBalanceSuffix(rawSnapPlan) : false;
  const baseSnapPlan = stripPlanCreditBalanceSuffix(rawSnapPlan);
  const formattedSnapPlan = baseSnapPlan
    ? (formatVirtualAccountPlanLabel(auth.provider, baseSnapPlan) ?? baseSnapPlan)
    : "";
  const rawSnapshotPlanDiffers = Boolean(
    formattedSnapPlan && normalizedStoredPlan && formattedSnapPlan.toLowerCase() !== normalizedStoredPlan.toLowerCase(),
  );
  const prevTransition = lastSyncedTransition.get(profileId);
  const alreadySyncedSameTransition = Boolean(
    rawSnapshotPlanDiffers &&
    prevTransition &&
    now - prevTransition.at < PLAN_REFRESH_MAX_AGE_MS &&
    prevTransition.storedPlan.toLowerCase() === normalizedStoredPlan.toLowerCase() &&
    prevTransition.syncedPlan.toLowerCase() === formattedSnapPlan.toLowerCase(),
  );
  const snapshotPlanDiffers = rawSnapshotPlanDiffers && !alreadySyncedSameTransition;

  // Providers whose identity endpoint previously returned no plan tier (e.g. xAI userinfo)
  // should not re-poll on every usage reset unless the snapshot itself reports a tier or forced.
  const effectiveResetTrigger =
    resetOrTierChange && (Boolean(formattedSnapPlan) || !noPlanIdentityProfiles.has(profileId));
  const eventDriven = effectiveResetTrigger || snapshotPlanDiffers;

  if (!eventDriven && !isForce && !isStaleOrMissing) {
    return undefined;
  }

  if (!isForce) {
    if (eventDriven) {
      const lastReset = recentResetAttempts.get(profileId);
      if (lastReset !== undefined && now - lastReset < RESET_REFRESH_COOLDOWN_MS) {
        return undefined;
      }
    } else {
      // Stale/missing daily backstop cools down for a full day so failing identity endpoints
      // (e.g. 403) or planless providers never loop every 5 minutes.
      const lastBackstop = recentBackstopAttempts.get(profileId);
      if (lastBackstop !== undefined && now - lastBackstop < DAILY_BACKSTOP_COOLDOWN_MS) {
        return undefined;
      }
    }
  }

  if (eventDriven || isForce) {
    recentResetAttempts.set(profileId, now);
  }
  // Every refresh attempt satisfies the daily backstop window too, so a stale fixture or
  // failing endpoint cannot fire a second backstop poll right after an event-driven refresh.
  recentBackstopAttempts.set(profileId, now);

  const agentDir = params.agentDir ?? resolvePlayerOneCanonicalAuthDir();
  const loadStore = deps.loadStore ?? ((dir: string) => ensureAuthProfileStore(dir, { allowKeychainPrompt: false }));
  const upsertAccount = deps.upsertAccount ?? upsertAuthProfileAccount;

  const store = loadStore(agentDir);
  const cred = asStoredOAuthProfile(store.profiles[profileId]);
  const expectedOAuthCredential = cred ? { access: auth.token, expires: cred.expires } : undefined;

  const supportsIdentity =
    deps.supportsIdentity ?? ((provider: string) => providerSupportsAccountIdentityWithPlugin({ provider }));
  let fetched: { account: StoredProviderAccount; mergeExisting?: boolean } | undefined;
  const supported = await supportsIdentity(auth.provider).catch(() => false);
  if (supported) {
    const fetchIdentity =
      deps.fetchIdentity ??
      (async (req: { provider: string; access: string; fetchFn: typeof fetch }) => {
        const result = await fetchProviderAccountIdentityWithPlugin({
          provider: req.provider,
          context: {
            provider: req.provider,
            access: req.access,
            fetchFn: req.fetchFn,
          },
        });
        return result?.account ? { account: result.account, mergeExisting: result.mergeExisting } : undefined;
      });
    fetched = await fetchIdentity({ provider: auth.provider, access: auth.token, fetchFn }).catch(() => undefined);
  }

  if (fetched?.account) {
    const fetchedRawPlan = fetched.account.planLabel?.trim() || fetched.account.plan?.trim() || "";
    const fetchedNormalizedPlan = stripPlanCreditBalanceSuffix(fetchedRawPlan);
    if (!fetchedNormalizedPlan && !formattedSnapPlan) {
      noPlanIdentityProfiles.add(profileId);
    } else if (fetchedNormalizedPlan) {
      noPlanIdentityProfiles.delete(profileId);
    }

    // When the live usage snapshot reports a tier that differs from the stored plan (e.g.
    // Codex `/wham/usage` returns `"pro"` before the OAuth JWT rotates away from `"plus"`),
    // prefer the live usage tier over a stale token-decoded identity plan while keeping the
    // identity's email/org/account metadata.
    const preferSnapshotPlan = Boolean(
      snapshotPlanDiffers &&
      formattedSnapPlan &&
      (!fetchedNormalizedPlan || fetchedNormalizedPlan.toLowerCase() !== formattedSnapPlan.toLowerCase()),
    );
    const collected: StoredProviderAccount = {
      ...fetched.account,
      provider: fetched.account.provider ?? auth.provider,
      profileSource: fetched.account.profileSource ?? "oauth",
      ...(preferSnapshotPlan ? { plan: baseSnapPlan, planLabel: formattedSnapPlan } : {}),
      fetchedAt: now,
    };
    if (expectedOAuthCredential) {
      bindAccountToCredential(collected as Parameters<typeof bindAccountToCredential>[0], expectedOAuthCredential);
    }
    const updatedStore = await upsertAccount({
      profileId,
      account: collected,
      replaceAccountMetadata: fetched.mergeExisting !== true,
      ...(expectedOAuthCredential ? { expectedOAuthCredential } : {}),
      agentDir,
    }).catch(() => null);
    const persisted = (updatedStore as { accounts?: Record<string, StoredProviderAccount> } | null)?.accounts?.[
      profileId
    ];
    const resolvedPlan = preferSnapshotPlan
      ? formattedSnapPlan
      : (persisted?.planLabel ?? persisted?.plan ?? collected.planLabel ?? collected.plan);
    const planObservedAt = persisted?.fetchedAt ?? now;
    if (resolvedPlan) {
      if (snapshotPlanDiffers && formattedSnapPlan) {
        lastSyncedTransition.set(profileId, {
          storedPlan: normalizedStoredPlan,
          syncedPlan: formattedSnapPlan,
          at: now,
        });
      }
      // Preserve credit-balance text already present on snapshot.plan (e.g. `"pro ($0.00)"`)
      // rather than overwriting lastSuccessful.plan with the bare tier label.
      return snapshotCarriedCreditSuffix ? { planObservedAt } : { plan: resolvedPlan, planObservedAt };
    }
    return undefined;
  }

  // Fallback for providers whose usage endpoint carries a live tier directly (e.g. Codex `/wham/usage`)
  // even when identity lookup is unavailable. Never run on an echoed stored label stamped by
  // `stampAccountIdentity` (where plan === storedPlan and planObservedAt === storedFetchedAt or absent),
  // or a failing identity endpoint at >= 24h would fabricate `fetchedAt = now` for a label nobody read.
  const hasExplicitFresherPlanObservation =
    typeof snapshot.planObservedAt === "number" &&
    Number.isFinite(snapshot.planObservedAt) &&
    snapshot.planObservedAt > 0 &&
    snapshot.planObservedAt > (storedFetchedAt ?? 0);
  if (formattedSnapPlan && (snapshotPlanDiffers || (isStaleOrMissing && hasExplicitFresherPlanObservation))) {
    const patchAccount: StoredProviderAccount = {
      provider: auth.provider,
      profileSource: "oauth",
      plan: baseSnapPlan,
      planLabel: formattedSnapPlan,
      fetchedAt: now,
    };
    if (expectedOAuthCredential) {
      bindAccountToCredential(patchAccount as Parameters<typeof bindAccountToCredential>[0], expectedOAuthCredential);
    }
    await upsertAccount({
      profileId,
      account: patchAccount,
      replaceAccountMetadata: false,
      ...(expectedOAuthCredential ? { expectedOAuthCredential } : {}),
      agentDir,
    }).catch(() => null);
    if (snapshotPlanDiffers) {
      lastSyncedTransition.set(profileId, {
        storedPlan: normalizedStoredPlan,
        syncedPlan: formattedSnapPlan,
        at: now,
      });
    }
    return snapshotCarriedCreditSuffix ? { planObservedAt: now } : { plan: formattedSnapPlan, planObservedAt: now };
  }

  return undefined;
}
