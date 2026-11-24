/**
 * The usage Arc holds for provider accounts, for the agent tools, as each
 * account's view (`account-usage-view.ts`).
 *
 * The tools never wait on a read. They show what the usage coordinator holds
 * now (`peekProviderUsageSummary`), and an account with no reading yet says so.
 * A read that is due runs after the tool has answered, through the
 * coordinator, never `force`, so its floors, backoff, single flight and
 * per-provider concurrency hold and accounts read in parallel where those
 * allow. A cold read compiles provider plugins synchronously and blocks the
 * event loop (`gateway/server-methods/usage.ts` skips its first call for that
 * reason), so a background read starts only for a provider the caller names
 * (whoami's own, whose plugin the turn has loaded) or, for every account, once
 * the coordinator has finished a load before. The cooldown comes from the auth
 * store, the same bounded read `cooldowns.list` makes.
 */

import {
  loadProviderUsageSummary,
  peekProviderUsageSummary,
  resolveUsageProviderId,
} from "../../infra/provider-usage.js";
import type { ProviderUsageSnapshot, UsageProviderId } from "../../infra/provider-usage.types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { loadAuthProfileStoreForRuntime } from "../auth-profiles/store.js";
import { type AccountCooldown, type AccountUsageView, accountUsageView } from "./account-usage-view.js";

const log = createSubsystemLogger("agents/tools/account-usage");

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

/** Refresh what is due after the tool has answered; a failure only costs the next answer its freshness. */
function refreshLater(providers: UsageProviderId[] | undefined): void {
  setTimeout(() => {
    loadProviderUsageSummary({
      timeoutMs: USAGE_READ_TIMEOUT_MS,
      ...(providers ? { providers } : {}),
    }).catch((error: unknown) => {
      log.warn(`evt=account_usage_refresh_failed error=${error instanceof Error ? error.name : "unknown"}`);
    });
  }, 0);
}

/**
 * The usage held now, without waiting, and a lookup from an account row
 * (`id`, `provider`) to its entry. `refresh` names the providers whose due
 * reads may start after the answer; "all" starts them for every account once
 * the coordinator is warm.
 */
export function readAccountUsage(opts: { refresh: string[] | "all"; now?: number }): AccountUsageLookup {
  const now = opts.now ?? Date.now();
  let held: { warm: boolean; providers: ProviderUsageSnapshot[] } = { warm: false, providers: [] };
  try {
    held = peekProviderUsageSummary(now);
  } catch {
    // Nothing held is shown as not read yet.
  }
  if (opts.refresh === "all") {
    if (held.warm) {
      refreshLater(undefined);
    }
  } else {
    const providers = [
      ...new Set(
        opts.refresh
          .map((provider) => resolveUsageProviderId(provider))
          .filter((id): id is UsageProviderId => id !== undefined),
      ),
    ];
    if (providers.length > 0) {
      refreshLater(providers);
    }
  }
  const cooldowns = cooldownsByProfile();
  return (account) => {
    const provider = typeof account.provider === "string" ? account.provider : undefined;
    const profileId = typeof account.id === "string" ? account.id : undefined;
    const usageProvider = resolveUsageProviderId(provider);
    if (!usageProvider) {
      return { reported: false, reason: `Arc reads no usage meter for ${provider ?? "this"} accounts.` };
    }
    const snapshot = findSnapshot(held.providers, usageProvider, profileId);
    if (!snapshot) {
      return {
        reported: false,
        reason: held.warm
          ? "Not read yet: Arc holds no reading for this account and reads it when its turn is due. Ask again in a minute."
          : "Not read yet since the gateway started: the usage meters load once the header's usage panel, session_status or whoami first reads them.",
      };
    }
    const key = snapshot.profileId ?? profileId;
    return { reported: true, ...accountUsageView(snapshot, { now, cooldown: key ? cooldowns.get(key) : undefined }) };
  };
}
