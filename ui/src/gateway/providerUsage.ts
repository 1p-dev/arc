import type { GatewayClient } from "./client";

export type ProviderUsageWindow = {
  label: string;
  usedPercent: number;
  resetAt?: number;
};

export type ProviderUsageSnapshot = {
  provider: string;
  displayName: string;
  windows: ProviderUsageWindow[];
  plan?: string;
  error?: string;
};

/** One provider currently on cooldown. Rides along on usage.status so the
 *  header meter can show the cooled state without a dedicated fetch. */
export type ProviderCooldown = {
  providerId: string;
  /** epoch ms when the cooldown ends. */
  until: number;
  reason: string;
  scope: string;
  setAt?: number;
};

export type ProviderUsageSummary = {
  updatedAt: number;
  providers: ProviderUsageSnapshot[];
  /** Active provider cooldowns (absent on older gateways). */
  cooldowns?: ProviderCooldown[];
};

const USAGE_CACHE_TTL_MS = 30_000;
const USAGE_TIMEOUT_MS = 10_000;
// After a timeout, don't retry for this long (avoids repeatedly hanging the gateway)
const USAGE_BACKOFF_MS = 120_000;
// Gateway returns { providers: [] } on the first call while Jiti plugins warm up
// (see engram/concepts/problems/jiti-warmup-blockage.md). Retry faster than the
// normal cache TTL so the bars appear once warm-up completes.
const USAGE_WARMUP_RETRY_MS = 3_000;

let usageCache: { data: ProviderUsageSummary; fetchedAt: number } | null = null;
let usageInflight: Promise<ProviderUsageSummary | null> | null = null;
let lastTimeoutAt = 0;

const dbg = (..._args: unknown[]) => {};

const refreshListeners = new Set<() => void>();

/** Subscribe to forced-refresh signals (a provider was added or removed).
 *  Returns an unsubscribe function. The usage hooks subscribe so a credential
 *  change in Settings refreshes the header chips and the "/" usage panel
 *  immediately, without waiting for the next poll. */
export function subscribeProviderUsageRefresh(fn: () => void): () => void {
  refreshListeners.add(fn);
  return () => {
    refreshListeners.delete(fn);
  };
}

/** Drop the cache and clear any timeout backoff, then notify subscribers to
 *  refetch now. Call after a provider is added or removed. */
export function invalidateProviderUsage(): void {
  usageCache = null;
  lastTimeoutAt = 0;
  for (const fn of refreshListeners) fn();
}

export function getCachedProviderUsage(): ProviderUsageSummary | null {
  return usageCache?.data ?? null;
}

export async function loadProviderUsage(
  gw: GatewayClient,
  opts: { force?: boolean } = {},
): Promise<ProviderUsageSummary | null> {
  if (gw.status !== "connected") {
    dbg("skip: not connected");
    return null;
  }

  if (!opts.force && usageCache && Date.now() - usageCache.fetchedAt < USAGE_CACHE_TTL_MS) {
    const isWarmupSentinel = usageCache.data.providers.length === 0;
    const cacheAge = Date.now() - usageCache.fetchedAt;
    if (!isWarmupSentinel || cacheAge < USAGE_WARMUP_RETRY_MS) {
      dbg("cache hit, age:", cacheAge, "ms", isWarmupSentinel ? "(warm-up sentinel, still fresh)" : "");
      return usageCache.data;
    }
    dbg("cache has warm-up sentinel, refetching after", cacheAge, "ms");
  }

  // Back off after a timeout to avoid hammering the gateway
  if (!opts.force && lastTimeoutAt && Date.now() - lastTimeoutAt < USAGE_BACKOFF_MS) {
    dbg("backoff: last timeout was", Date.now() - lastTimeoutAt, "ms ago, skipping");
    return usageCache?.data ?? null;
  }

  if (!usageInflight) {
    const startedAt = Date.now();
    dbg("firing usage.status RPC", new Error("caller trace").stack?.split("\n").slice(1, 4).join(" <- "));
    usageInflight = Promise.race([
      gw.request("usage.status"),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), USAGE_TIMEOUT_MS)),
    ]).then(
      (res) => {
        usageInflight = null;
        const elapsed = Date.now() - startedAt;
        if (!res || !("ok" in res) || !res.ok || !res.payload) {
          lastTimeoutAt = Date.now();
          dbg("timeout/fail after", elapsed, "ms — backing off for", USAGE_BACKOFF_MS / 1000, "s");
          return null;
        }
        lastTimeoutAt = 0;
        const payload = res.payload as ProviderUsageSummary;
        usageCache = { data: payload, fetchedAt: Date.now() };
        dbg("success after", elapsed, "ms,", payload.providers.length, "providers");
        return payload;
      },
      (err) => {
        usageInflight = null;
        lastTimeoutAt = Date.now();
        dbg("error after", Date.now() - startedAt, "ms:", err);
        throw err;
      },
    );
  } else {
    dbg("joining existing inflight request");
  }

  return await usageInflight;
}
