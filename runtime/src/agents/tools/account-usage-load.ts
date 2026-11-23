/**
 * Reads the usage Arc holds for provider accounts, for the agent tools, and
 * hands each account its view (`account-usage-view.ts`).
 *
 * The read goes through the one usage coordinator, never `force`: it returns
 * the cached snapshot at once and refreshes only accounts whose floor and
 * backoff allow it, so asking whoami or providers often never multiplies
 * upstream requests. The cooldown comes from the auth store, the same bounded
 * read `cooldowns.list` makes. Both are best-effort: a failure leaves the
 * accounts saying why their usage could not be read, and never fails the tool.
 */

import { loadProviderUsageSummary, resolveUsageProviderId } from "../../infra/provider-usage.js";
import type { ProviderUsageSnapshot, UsageProviderId, UsageSummary } from "../../infra/provider-usage.types.js";
import { loadAuthProfileStoreForRuntime } from "../auth-profiles/store.js";
import { type AccountCooldown, type AccountUsageView, accountUsageView } from "./account-usage-view.js";

/** The same bound session_status gives its usage line. */
const USAGE_READ_TIMEOUT_MS = 3500;

export type AccountUsageEntry = ({ reported: true } & AccountUsageView) | { reported: false; reason: string };

export type AccountUsageLookup = (account: { id?: unknown; provider?: unknown }) => AccountUsageEntry;

function cooldownsByProfile(): Map<string, AccountCooldown> {
  const cooldowns = new Map<string, AccountCooldown>();
  try {
    const store = loadAuthProfileStoreForRuntime();
    for (const [profileId, stats] of Object.entries(store.usageStats ?? {})) {
      const until = stats?.usageCooldownUntil;
      if (typeof until === "number" && Number.isFinite(until)) {
        cooldowns.set(profileId, { until, reason: stats?.usageCooldownReason });
      }
    }
  } catch {
    // No cooldown shown rather than a failed tool.
  }
  return cooldowns;
}

function findSnapshot(
  snapshots: ProviderUsageSnapshot[],
  usageProvider: UsageProviderId,
  profileId: string | undefined,
): ProviderUsageSnapshot | undefined {
  if (profileId) {
    const exact = snapshots.find((snapshot) => snapshot.profileId === profileId);
    if (exact) {
      return exact;
    }
  }
  // A credential with no auth profile (an env key) has one provider-wide snapshot at most.
  const unscoped = snapshots.filter((snapshot) => snapshot.provider === usageProvider && !snapshot.profileId);
  return unscoped.length === 1 ? unscoped[0] : undefined;
}

/**
 * Reads usage once for the given providers (every usage provider when left
 * out) and returns a lookup from an account row (`id`, `provider`) to its
 * usage entry.
 */
export async function loadAccountUsage(
  opts: { providers?: string[]; now?: () => number } = {},
): Promise<AccountUsageLookup> {
  const now = opts.now ?? Date.now;
  const providers = opts.providers
    ?.map((provider) => resolveUsageProviderId(provider))
    .filter((provider): provider is UsageProviderId => provider !== undefined);
  let summary: UsageSummary | undefined;
  let failure: string | undefined;
  if (!providers || providers.length > 0) {
    try {
      summary = await loadProviderUsageSummary({
        timeoutMs: USAGE_READ_TIMEOUT_MS,
        ...(providers ? { providers: [...new Set(providers)] } : {}),
      });
    } catch {
      failure = "Usage could not be read just now.";
    }
  }
  const cooldowns = cooldownsByProfile();
  const at = now();
  return (account) => {
    const provider = typeof account.provider === "string" ? account.provider : undefined;
    const profileId = typeof account.id === "string" ? account.id : undefined;
    const usageProvider = resolveUsageProviderId(provider);
    if (!usageProvider) {
      return { reported: false, reason: `Arc reads no usage meter for ${provider ?? "this"} accounts.` };
    }
    if (failure || !summary) {
      return { reported: false, reason: failure ?? "Usage was not read." };
    }
    const snapshot = findSnapshot(summary.providers, usageProvider, profileId);
    if (!snapshot) {
      return { reported: false, reason: "Arc holds no usage reading for this account." };
    }
    const cooldown =
      (snapshot.profileId ?? profileId) ? cooldowns.get((snapshot.profileId ?? profileId) as string) : undefined;
    return { reported: true, ...accountUsageView(snapshot, { now: at, cooldown }) };
  };
}
