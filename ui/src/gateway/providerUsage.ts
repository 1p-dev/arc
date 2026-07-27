import type { GatewayClient } from "./client";

export type ProviderUsageWindow = {
  label: string;
  usedPercent: number;
  resetAt?: number;
};

export type ProviderIssueReason =
  | "auth"
  | "auth_permanent"
  | "format"
  | "rate_limit"
  | "overloaded"
  | "billing"
  | "timeout"
  | "model_not_found"
  | "session_expired"
  | "context_too_small"
  | "unknown";

export type ProviderIssue = {
  reason: ProviderIssueReason;
  severity: "warning" | "error";
  title: string;
  message: string;
  action:
    | "reconnect"
    | "replace_credential"
    | "add_credits"
    | "wait"
    | "retry"
    | "choose_model"
    | "review_setup";
  actionLabel: string;
  detail?: string;
  attention: boolean;
};

export type ProviderUsageSnapshot = {
  provider: string;
  displayName: string;
  windows: ProviderUsageWindow[];
  plan?: string;
  error?: string;
  issue?: ProviderIssue;
  /** Stable per-account profile id (e.g. "anthropic:work"). When a provider has
   *  more than one connected account the gateway emits one snapshot per account,
   *  each with its own profileId -- the chip key the header renders one chip per. */
  profileId?: string;
  /** Account label (email / display name) for the chip; masked before display. */
  accountLabel?: string;
  /** Provider account id, when known. */
  accountId?: string;
};

/** One ACCOUNT currently on cooldown, from the per-account `cooldowns.list` RPC.
 *  Keyed by `profileId` so a cooled `anthropic:work` greys only the `:work` chip
 *  (the provider-level cooldown layer was removed -- cooldown is one account's
 *  fact now). The Model Router falls back to another model only when EVERY
 *  account of a provider is cooled; the chips just reflect each account. */
export type ProviderAccountCooldown = {
  profileId: string;
  provider: string;
  /** Account label (the part after the provider prefix), e.g. "work". */
  label: string;
  /** epoch ms when the cooldown ends. */
  until: number;
  reason: string;
};

export type ProviderUsageSummary = {
  updatedAt: number;
  providers: ProviderUsageSnapshot[];
};

export type ProviderAccountIssue = ProviderIssue & {
  profileId: string;
  provider: string;
  label: string;
  credentialType: "api_key" | "token" | "oauth";
  source: "disabled" | "cooldown" | "usage_cooldown";
  until: number;
  stateReason?: string;
  lastFailureAt?: number;
};

export type ProviderHealthSummary = {
  updatedAt: number;
  issues: ProviderAccountIssue[];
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
let usageEpoch = 0;
let lastTimeoutAt = 0;

const dbg = (..._args: unknown[]) => {};

const refreshListeners = new Set<() => void>();

/** Subscribe to forced-refresh signals (a provider was added, removed or re-authenticated).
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
 *  refetch now. Call after a provider credential changes. */
export function invalidateProviderUsage(): void {
  usageEpoch += 1;
  usageCache = null;
  usageInflight = null;
  lastTimeoutAt = 0;
  invalidateProviderHealthCache();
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
    const requestEpoch = usageEpoch;
    const startedAt = Date.now();
    dbg("firing usage.status RPC", new Error("caller trace").stack?.split("\n").slice(1, 4).join(" <- "));
    usageInflight = Promise.race([
      // `force` rides through to the gateway so it bypasses ITS short-lived
      // server cache too (e.g. right after a credential change), not just ours.
      gw.request("usage.status", opts.force ? { force: true } : {}),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), USAGE_TIMEOUT_MS)),
    ]).then(
      (res) => {
        // Credential changes supersede any request that began against the old
        // credential. Its result must not replace the newer cache or clear the
        // newer in-flight request.
        if (requestEpoch !== usageEpoch) return null;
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
        if (requestEpoch !== usageEpoch) return null;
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

// --- Per-account cooldowns (cooldowns.list) ----------------------------------
// Cooldown moved off the usage.status piggyback to its own per-account RPC. It
// is a cheap, bounded read of the auth store (never a provider-API call), so it
// polls independently of the rate-limit-sensitive usage endpoints.

export async function loadProviderCooldowns(
  gw: GatewayClient,
): Promise<ProviderAccountCooldown[]> {
  if (gw.status !== "connected") return [];
  const res = await gw.request("cooldowns.list", {});
  if (!res || !("ok" in res) || !res.ok || !res.payload) return [];
  return (res.payload as { cooldowns?: ProviderAccountCooldown[] }).cooldowns ?? [];
}

/** Index active cooldowns by profileId, dropping any already expired. */
export function indexAccountCooldowns(
  list: ProviderAccountCooldown[],
  now: number = Date.now(),
): Record<string, ProviderAccountCooldown> {
  const map: Record<string, ProviderAccountCooldown> = {};
  for (const c of list) {
    if (c.until > now) map[c.profileId] = c;
  }
  return map;
}

/** Lift the cooldown for ONE account. Always send `profileId`: passing it as
 *  `provider` would fall into the clear-by-provider branch and wipe EVERY
 *  account of that provider, not the one the operator clicked. */
export async function clearAccountCooldown(gw: GatewayClient, profileId: string): Promise<void> {
  await gw.request("cooldowns.clear", { profileId });
}

// --- Provider account health (providers.health) ----------------------------
// This is a cheap projection of router-owned auth-profile state. It never calls
// a provider, and is cached/deduplicated so dashboard and Settings consumers do
// not produce duplicate reads when they mount together.

const PROVIDER_HEALTH_CACHE_TTL_MS = 15_000;
let providerHealthCache: { data: ProviderHealthSummary; fetchedAt: number } | null = null;
let providerHealthInflight: Promise<ProviderHealthSummary | null> | null = null;
let providerHealthEpoch = 0;

function invalidateProviderHealthCache(): void {
  providerHealthEpoch += 1;
  providerHealthCache = null;
  providerHealthInflight = null;
}

export function getCachedProviderHealth(): ProviderHealthSummary | null {
  return providerHealthCache?.data ?? null;
}

export async function loadProviderHealth(
  gw: GatewayClient,
  opts: { force?: boolean } = {},
): Promise<ProviderHealthSummary | null> {
  if (gw.status !== "connected") return null;
  if (
    !opts.force &&
    providerHealthCache &&
    Date.now() - providerHealthCache.fetchedAt < PROVIDER_HEALTH_CACHE_TTL_MS
  ) {
    return providerHealthCache.data;
  }
  if (!providerHealthInflight) {
    const requestEpoch = providerHealthEpoch;
    providerHealthInflight = gw.request("providers.health", {}).then(
      (res) => {
        if (requestEpoch !== providerHealthEpoch) return null;
        providerHealthInflight = null;
        if (!res.ok || !res.payload) return null;
        const data = res.payload as ProviderHealthSummary;
        providerHealthCache = { data, fetchedAt: Date.now() };
        return data;
      },
      (error) => {
        if (requestEpoch !== providerHealthEpoch) return null;
        providerHealthInflight = null;
        throw error;
      },
    );
  }
  return await providerHealthInflight;
}
