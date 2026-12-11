/**
 * Usage-driven plan-label refresh for direct OAuth subscription accounts (T-1211).
 *
 * When an authoritative usage reading shows a window reset or tier change, on an explicit
 * operator refresh (`force`), or when the stored plan is missing or older than the daily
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
const DAILY_REFRESH_COOLDOWN_MS = 5 * 60_000;
const recentAttempts = new Map<string, number>();

export function resetDirectAccountPlanRefreshStateForTests(): void {
  recentAttempts.clear();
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
  const storedPlan = auth.account?.planLabel?.trim() || auth.account?.plan?.trim() || "";
  const storedFetchedAt = auth.account?.fetchedAt;
  const isStaleOrMissing =
    !storedPlan ||
    typeof storedFetchedAt !== "number" ||
    !Number.isFinite(storedFetchedAt) ||
    now - storedFetchedAt >= PLAN_REFRESH_MAX_AGE_MS;
  const rawSnapPlan = typeof snapshot.plan === "string" ? snapshot.plan.trim() : "";
  const formattedSnapPlan = rawSnapPlan
    ? (formatVirtualAccountPlanLabel(auth.provider, rawSnapPlan) ?? rawSnapPlan)
    : "";
  const snapshotPlanDiffers = Boolean(
    formattedSnapPlan && storedPlan && formattedSnapPlan.toLowerCase() !== storedPlan.toLowerCase(),
  );

  if (!resetOrTierChange && !isForce && !isStaleOrMissing && !snapshotPlanDiffers) {
    return undefined;
  }

  if (!isForce) {
    const lastAttempt = recentAttempts.get(profileId);
    const cooldown = resetOrTierChange || snapshotPlanDiffers ? RESET_REFRESH_COOLDOWN_MS : DAILY_REFRESH_COOLDOWN_MS;
    if (lastAttempt !== undefined && now - lastAttempt < cooldown) {
      return undefined;
    }
  }
  recentAttempts.set(profileId, now);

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
    const collected: StoredProviderAccount = {
      ...fetched.account,
      provider: fetched.account.provider ?? auth.provider,
      profileSource: fetched.account.profileSource ?? "oauth",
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
    const plan = persisted?.planLabel ?? persisted?.plan ?? collected.planLabel ?? collected.plan;
    const planObservedAt = persisted?.fetchedAt ?? now;
    if (plan) {
      return { plan, planObservedAt };
    }
  }

  // Fallback for providers whose usage endpoint carries the current tier directly (e.g. Codex `/wham/usage`)
  // even before the OAuth id_token rotates: persist the fresher plan without wiping email/org metadata.
  if (formattedSnapPlan && (snapshotPlanDiffers || isStaleOrMissing)) {
    const patchAccount: StoredProviderAccount = {
      provider: auth.provider,
      profileSource: "oauth",
      plan: rawSnapPlan,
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
    return { plan: formattedSnapPlan, planObservedAt: now };
  }

  return undefined;
}
