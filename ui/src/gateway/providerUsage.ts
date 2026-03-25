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

export type ProviderUsageSummary = {
  updatedAt: number;
  providers: ProviderUsageSnapshot[];
};

const USAGE_CACHE_TTL_MS = 30_000;
const USAGE_TIMEOUT_MS = 10_000;
// After a timeout, don't retry for this long (avoids repeatedly hanging the gateway)
const USAGE_BACKOFF_MS = 120_000;

let usageCache: { data: ProviderUsageSummary; fetchedAt: number } | null = null;
let usageInflight: Promise<ProviderUsageSummary | null> | null = null;
let lastTimeoutAt = 0;

const dbg = (...args: unknown[]) => console.warn("[usage-debug]", new Date().toISOString(), ...args);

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
    dbg("cache hit, age:", Date.now() - usageCache.fetchedAt, "ms");
    return usageCache.data;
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
