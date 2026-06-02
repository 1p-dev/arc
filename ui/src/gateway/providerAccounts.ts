import type { GatewayClient } from "./client";

/**
 * Account identity parsed by the gateway for an OAuth provider (Claude /
 * ChatGPT subscriptions). The access token never reaches the browser -- only
 * this parsed shape does, sourced from `onboard.status`.
 */
export type ProviderAccount = {
  provider: string;
  profileSource: "oauth" | "api_key";
  email?: string;
  name?: string;
  plan?: string;
  planLabel?: string;
  orgName?: string;
  rateTier?: string;
  accountId?: string;
  fetchedAt: number;
  /** Raw provider-specific fields (subscription status, billing type, etc.). */
  details?: Record<string, unknown>;
};

type OnboardProvider = {
  id: string;
  provider: string;
  source?: string;
  type?: string;
  account?: ProviderAccount;
};

// onboard.status reads from disk (plus a cooldown-guarded backfill), so it's
// cheap; a short client cache just coalesces the three header dropdowns that
// each want the same map.
const ACCOUNTS_CACHE_TTL_MS = 60_000;

let cache: { byProvider: Record<string, ProviderAccount>; fetchedAt: number } | null = null;
let inflight: Promise<Record<string, ProviderAccount>> | null = null;

const refreshListeners = new Set<() => void>();

/** Subscribe to forced-refresh signals (a provider was added or removed).
 *  Returns an unsubscribe function. The accounts hook subscribes so the header
 *  "signed in as ..." line updates as soon as a credential changes. */
export function subscribeProviderAccountsRefresh(fn: () => void): () => void {
  refreshListeners.add(fn);
  return () => {
    refreshListeners.delete(fn);
  };
}

/** Drop the cache and notify subscribers to refetch now. Call after a provider
 *  is added, removed, or re-authenticated. */
export function invalidateProviderAccounts(): void {
  cache = null;
  for (const fn of refreshListeners) fn();
}

export function getCachedProviderAccounts(): Record<string, ProviderAccount> | null {
  return cache?.byProvider ?? null;
}

/** Fetch onboard.status and reduce it to a provider -> account map. Returns the
 *  last good cache on failure so the header never flickers an empty state. */
export async function loadProviderAccounts(
  gw: GatewayClient,
  opts: { force?: boolean } = {},
): Promise<Record<string, ProviderAccount> | null> {
  if (gw.status !== "connected") return null;

  if (!opts.force && cache && Date.now() - cache.fetchedAt < ACCOUNTS_CACHE_TTL_MS) {
    return cache.byProvider;
  }

  if (!inflight) {
    inflight = gw.request("onboard.status", {}).then(
      (res) => {
        inflight = null;
        if (!res || !("ok" in res) || !res.ok || !res.payload) return cache?.byProvider ?? {};
        const providers = (res.payload as { providers?: OnboardProvider[] }).providers ?? [];
        const byProvider: Record<string, ProviderAccount> = {};
        for (const p of providers) {
          if (p.account && (p.account.email || p.account.planLabel)) {
            byProvider[p.provider] = p.account;
          }
        }
        cache = { byProvider, fetchedAt: Date.now() };
        return byProvider;
      },
      () => {
        inflight = null;
        return cache?.byProvider ?? {};
      },
    );
  }

  return inflight;
}
