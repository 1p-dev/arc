import type { GatewayClient } from "./client";
import { USAGE_POLL_INTERVAL_MS } from "./useVisiblePolling";

export type ProviderUsageWindow = {
  label: string;
  usedPercent: number;
  resetAt?: number;
};

export type ProviderUsageBalance = {
  label: string;
  /** Decimal amount as reported by the provider. Kept as a string on the wire. */
  amount: string;
  /** ISO 4217 currency code, for example USD or CNY. */
  currency: string;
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

export type ProviderUsageRefreshIssue = {
  message: string;
  observedAt: number;
  retryAt?: number;
  issue?: ProviderIssue;
};

export type ProviderUsageSnapshot = {
  provider: string;
  displayName: string;
  windows: ProviderUsageWindow[];
  /** Provider-reported prepaid or extra-usage balance, when no quota denominator exists. */
  balance?: ProviderUsageBalance;
  plan?: string;
  error?: string;
  issue?: ProviderIssue;
  /** When this snapshot was last observed, whether or not the refresh worked. */
  observedAt?: number;
  /** Last successful provider observation. Retained while a later refresh fails. */
  lastSuccessAt?: number;
  /** Earliest time the gateway will retry a failed or throttled refresh. */
  nextRefreshAt?: number;
  /** The gateway is currently refreshing this account's usage. */
  refreshing?: boolean;
  /** The windows are retained from the last successful observation. */
  stale?: boolean;
  /** Failure from the latest refresh attempt, separate from account health. */
  refreshIssue?: ProviderUsageRefreshIssue;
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

export function formatProviderUsageBalance(
  balance: ProviderUsageBalance,
): string {
  const amount = Number(balance.amount);
  const currency = balance.currency.trim().toUpperCase();
  if (!Number.isFinite(amount) || !currency) {
    return `${balance.amount} ${currency}`.trim();
  }
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
}

export type ProviderAccountIssue = ProviderIssue & {
  profileId: string;
  provider: string;
  label: string;
  credentialType: "api_key" | "token" | "oauth";
  source: "disabled" | "cooldown" | "usage_cooldown" | "oauth_refresh";
  until?: number;
  stateReason?: string;
  lastFailureAt?: number;
};

export type ProviderHealthSummary = {
  updatedAt: number;
  issues: ProviderAccountIssue[];
};

const USAGE_CACHE_TTL_MS = 30_000;
const USAGE_TIMEOUT_MS = 10_000;
// Gateway returns { providers: [] } on the first call while Jiti plugins warm up
// (see engram/concepts/problems/jiti-warmup-blockage.md). Retry faster than the
// normal cache TTL so the bars appear once warm-up completes.
const USAGE_WARMUP_RETRY_MS = 3_000;

const dbg = (..._args: unknown[]) => {};

const refreshListeners = new Set<() => void>();

export type ProviderUsageStoreSnapshot = {
  data: ProviderUsageSummary | null;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
};

export type ProviderUsageExternalStore = {
  getSnapshot: () => ProviderUsageStoreSnapshot;
  subscribe: (listener: () => void) => () => void;
  refresh: (force?: boolean) => Promise<ProviderUsageSummary | null>;
  invalidate: () => void;
};

function isDocumentVisible(): boolean {
  return (
    typeof document === "undefined" || document.visibilityState === "visible"
  );
}

function refreshErrorMessage(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

class ProviderUsageStore implements ProviderUsageExternalStore {
  private snapshot: ProviderUsageStoreSnapshot = {
    data: null,
    loading: true,
    refreshing: false,
    error: null,
  };
  private readonly listeners = new Set<() => void>();
  private generation = 0;
  private receivedAt = 0;
  private inflight: {
    token: object;
    promise: Promise<ProviderUsageSummary | null>;
  } | null = null;
  private statusUnsubscribe: (() => void) | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private followUpTimer: ReturnType<typeof setTimeout> | null = null;
  private warmupRetryUsed = false;
  private lastRefreshingFollowUpKey: string | null = null;
  private refreshOnStart = false;

  constructor(private readonly gw: GatewayClient) {}

  getSnapshot = (): ProviderUsageStoreSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    const starting = this.listeners.size === 0;
    this.listeners.add(listener);
    if (starting) this.start();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.stop();
    };
  };

  refresh = (force = false): Promise<ProviderUsageSummary | null> =>
    this.request(force, force);

  invalidate = (): void => {
    this.generation += 1;
    this.inflight = null;
    this.receivedAt = 0;
    this.warmupRetryUsed = false;
    this.lastRefreshingFollowUpKey = null;
    this.clearFollowUp();
    this.refreshOnStart = true;
    if (this.listeners.size > 0 && this.gw.status === "connected") {
      this.refreshOnStart = false;
      // Credential RPCs invalidate exact profiles server-side. This ordinary
      // summary read publishes the result without bypassing provider floors.
      void this.request(false, true);
    }
  };

  private start(): void {
    this.statusUnsubscribe = this.gw.onStatus((status, error) => {
      if (status === "connected") {
        this.startPolling();
        // Reconnect asks for the shared summary. Server-side account state owns
        // eligibility and throttling, so this is deliberately not forced.
        void this.request(false, true);
      } else {
        this.stopPolling();
        this.clearFollowUp();
        this.publish({
          loading: false,
          refreshing: false,
          error: error ?? null,
        });
      }
    });
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.onVisibilityChange);
    }
    if (this.gw.status === "connected") {
      this.startPolling();
      const bypassCache = this.refreshOnStart;
      this.refreshOnStart = false;
      void this.request(false, bypassCache);
    } else {
      this.publish({ loading: false, refreshing: false });
    }
  }

  private stop(): void {
    this.statusUnsubscribe?.();
    this.statusUnsubscribe = null;
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.onVisibilityChange);
    }
    this.stopPolling();
    this.clearFollowUp();
  }

  private readonly onVisibilityChange = (): void => {
    if (isDocumentVisible()) {
      this.startPolling();
      if (this.gw.status === "connected") void this.request(false, true);
    } else {
      this.stopPolling();
      this.clearFollowUp();
    }
  };

  private startPolling(): void {
    if (
      this.pollTimer !== null ||
      !isDocumentVisible() ||
      this.gw.status !== "connected"
    ) {
      return;
    }
    this.pollTimer = setInterval(() => {
      if (isDocumentVisible()) void this.request(false, true);
    }, USAGE_POLL_INTERVAL_MS);
  }

  private stopPolling(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private clearFollowUp(): void {
    if (this.followUpTimer !== null) {
      clearTimeout(this.followUpTimer);
      this.followUpTimer = null;
    }
  }

  private scheduleFollowUp(data: ProviderUsageSummary): void {
    this.clearFollowUp();
    if (
      this.listeners.size === 0 ||
      !isDocumentVisible() ||
      this.gw.status !== "connected"
    ) {
      return;
    }

    let delay: number | null = null;
    if (data.providers.length === 0 && !this.warmupRetryUsed) {
      this.warmupRetryUsed = true;
      delay = USAGE_WARMUP_RETRY_MS;
    } else if (data.providers.length > 0) {
      this.warmupRetryUsed = false;
    }

    const refreshing = data.providers.filter((provider) => provider.refreshing);
    if (refreshing.length > 0) {
      const followUpKey = refreshing
        .map(
          (provider) =>
            `${provider.profileId ?? provider.provider}:${provider.observedAt ?? 0}`,
        )
        .join("|");
      if (followUpKey !== this.lastRefreshingFollowUpKey) {
        this.lastRefreshingFollowUpKey = followUpKey;
        delay = Math.min(delay ?? USAGE_WARMUP_RETRY_MS, USAGE_WARMUP_RETRY_MS);
      }
    } else {
      this.lastRefreshingFollowUpKey = null;
    }

    const now = Date.now();
    const nextRefreshAt = data.providers
      .filter((provider) => provider.stale || provider.refreshIssue)
      .map(
        (provider) =>
          provider.nextRefreshAt ?? provider.refreshIssue?.retryAt ?? 0,
      )
      .filter((at) => at > now + 250)
      .sort((a, b) => a - b)[0];
    if (nextRefreshAt) {
      delay = Math.min(
        delay ?? Number.POSITIVE_INFINITY,
        nextRefreshAt - now + 100,
      );
    }

    if (delay == null || !Number.isFinite(delay)) return;
    this.followUpTimer = setTimeout(() => {
      this.followUpTimer = null;
      // Follow-ups are ordinary reads. A manual force never recursively forces.
      void this.request(false, true);
    }, delay);
  }

  private request(
    force: boolean,
    bypassCache: boolean,
  ): Promise<ProviderUsageSummary | null> {
    if (this.gw.status !== "connected") {
      this.publish({ loading: false, refreshing: false });
      return Promise.resolve(null);
    }

    const cached = this.snapshot.data;
    const needsFollowUp =
      cached?.providers.some(
        (provider) => provider.refreshing || provider.stale,
      ) ?? false;
    if (
      !force &&
      !bypassCache &&
      cached &&
      !needsFollowUp &&
      Date.now() - this.receivedAt < USAGE_CACHE_TTL_MS
    ) {
      return Promise.resolve(cached);
    }

    // All mounted consumers and manual callers join the same request. Only an
    // explicit invalidation increments the generation and supersedes it.
    if (this.inflight) return this.inflight.promise;

    const requestGeneration = this.generation;
    const token = {};
    this.publish({
      loading: cached === null,
      refreshing: true,
      error: null,
    });

    const promise = (async (): Promise<ProviderUsageSummary | null> => {
      let timeout: ReturnType<typeof setTimeout> | null = null;
      try {
        const response = await Promise.race([
          this.gw.request("usage.status", force ? { force: true } : {}),
          new Promise<null>((resolve) => {
            timeout = setTimeout(() => resolve(null), USAGE_TIMEOUT_MS);
          }),
        ]);
        if (requestGeneration !== this.generation) return null;
        if (!response || !response.ok || !response.payload) {
          const message = response?.error?.message ?? "usage.status failed";
          this.publish({ loading: false, refreshing: false, error: message });
          return null;
        }
        const data = response.payload as ProviderUsageSummary;
        this.receivedAt = Date.now();
        this.publish({ data, loading: false, refreshing: false, error: null });
        this.scheduleFollowUp(data);
        return data;
      } catch (error) {
        if (requestGeneration !== this.generation) return null;
        dbg("usage.status failed", error);
        this.publish({
          loading: false,
          refreshing: false,
          error: refreshErrorMessage(error),
        });
        return null;
      } finally {
        if (timeout !== null) clearTimeout(timeout);
        if (this.inflight?.token === token) this.inflight = null;
      }
    })();
    this.inflight = { token, promise };
    return promise;
  }

  private publish(patch: Partial<ProviderUsageStoreSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener();
  }
}

const providerUsageStores = new WeakMap<GatewayClient, ProviderUsageStore>();
const allProviderUsageStores = new Set<ProviderUsageStore>();
let lastProviderUsageStore: ProviderUsageStore | null = null;

export function getProviderUsageStore(
  gw: GatewayClient,
): ProviderUsageExternalStore {
  let store = providerUsageStores.get(gw);
  if (!store) {
    store = new ProviderUsageStore(gw);
    providerUsageStores.set(gw, store);
    allProviderUsageStores.add(store);
  }
  lastProviderUsageStore = store;
  return store;
}

/** Subscribe to provider-state invalidation signals. Non-usage consumers use
 * this to refresh their own cheap projections after a credential changes. */
export function subscribeProviderUsageRefresh(fn: () => void): () => void {
  refreshListeners.add(fn);
  return () => {
    refreshListeners.delete(fn);
  };
}

/** Supersede the old credential snapshot and request the shared summary again.
 * The gateway owns account eligibility, provider floors and retry backoff. */
export function invalidateProviderUsage(): void {
  for (const store of allProviderUsageStores) store.invalidate();
  invalidateProviderHealthCache();
  for (const fn of refreshListeners) fn();
}

export function getCachedProviderUsage(): ProviderUsageSummary | null {
  return lastProviderUsageStore?.getSnapshot().data ?? null;
}

export async function loadProviderUsage(
  gw: GatewayClient,
  opts: { force?: boolean } = {},
): Promise<ProviderUsageSummary | null> {
  return await getProviderUsageStore(gw).refresh(opts.force);
}

/** Only a refresh-time auth failure represents account health. A transient
 * usage refresh issue leaves the last-good windows usable and must not turn
 * the account into a destructive alert. Older gateways have no refreshIssue
 * field, so retain their structured and text fallbacks. */
export function providerUsageAccountIssue(
  provider: ProviderUsageSnapshot,
): ProviderIssue | null {
  if (provider.refreshIssue) {
    const issue = provider.refreshIssue.issue;
    return issue?.reason === "auth" || issue?.reason === "auth_permanent"
      ? issue
      : null;
  }
  return provider.issue ?? null;
}

export function providerUsageIndicatesSignedOut(
  provider: ProviderUsageSnapshot,
): boolean {
  if (provider.refreshIssue) {
    const reason = provider.refreshIssue.issue?.reason;
    return reason === "auth" || reason === "auth_permanent";
  }
  return (
    provider.issue?.reason === "auth" ||
    provider.issue?.reason === "auth_permanent" ||
    provider.error?.trim() === "Signed out"
  );
}

/** Terminal refresh state is provider-agnostic and does not depend on a usage reader. */
export function providerHealthIndicatesSignedOut(
  issue: ProviderAccountIssue | undefined,
): boolean {
  return Boolean(
    issue?.source === "oauth_refresh" &&
    issue.credentialType === "oauth" &&
    (issue.reason === "auth" || issue.reason === "auth_permanent"),
  );
}

/** How much precision a duration is worth, which depends on what it is FOR.
 *
 *  "coarse" is for elapsed time -- "Updated 3d ago". Nobody acts on the hours
 *  in that, and a second unit is noise.
 *
 *  "countdown" is for time remaining -- "retrying in 1d 4h". That IS a thing
 *  someone acts on, and a bare "1d" is the least useful form it can take: it
 *  stops answering "wait, or go and do something else", then says "1d" for
 *  twenty-three more hours.
 *
 *  One implementation, because the two must not drift into different rounding
 *  for the same number; two named intents, because `compactDuration(ms, true)`
 *  at a call site would say nothing about which is meant. */
type DurationStyle = "coarse" | "countdown";

function formatDuration(ms: number, style: DurationStyle): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const rem = minutes % 60;
    return style === "countdown" && rem ? `${hours}h ${rem}m` : `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  if (style !== "countdown") return `${days}d`;
  const remHours = hours % 24;
  // Two units at most: minutes below a day boundary are noise at this range.
  return remHours ? `${days}d ${remHours}h` : `${days}d`;
}

/** Elapsed time, for "... ago". */
function compactDuration(ms: number): string {
  return formatDuration(ms, "coarse");
}

/** Time remaining, for anything the operator is waiting on. Exported for its
 *  tests; the call sites go through the sentences that use it. */
export function formatCountdownDuration(ms: number): string {
  return formatDuration(ms, "countdown");
}

/** Plain, shared freshness copy for every provider-usage surface. */
export function formatProviderUsageFreshness(
  provider: ProviderUsageSnapshot,
  fallbackUpdatedAt?: number,
  now: number = Date.now(),
): string | null {
  const hasNewFreshnessMetadata =
    provider.observedAt != null ||
    provider.lastSuccessAt != null ||
    provider.stale != null ||
    provider.refreshIssue != null;
  const updatedAt =
    provider.lastSuccessAt ??
    (!provider.stale ? provider.observedAt : undefined) ??
    (!hasNewFreshnessMetadata ? fallbackUpdatedAt : undefined);
  const updated =
    updatedAt && Number.isFinite(updatedAt)
      ? `Updated ${compactDuration(now - updatedAt)} ago`
      : null;
  // `updated` is null exactly when no successful reading has ever arrived. A
  // provider in that state has nothing to refresh and nothing to retry -- both
  // words describe something that used to work, so on a freshly connected
  // account they read as a fault. Say plainly that the first reading is still
  // outstanding, and keep the schedule alongside it rather than hiding it.
  if (provider.refreshing)
    return updated ? `${updated} · refreshing` : "Fetching usage";
  const reason = provider.refreshIssue?.issue?.reason;
  const permanentAuthFailure = reason === "auth" || reason === "auth_permanent";
  if ((provider.stale || provider.refreshIssue) && !permanentAuthFailure) {
    const retryAt = provider.nextRefreshAt ?? provider.refreshIssue?.retryAt;
    const retrying = !retryAt
      ? "retrying soon"
      : retryAt <= now
        ? "retrying now"
        : `retrying in ${formatCountdownDuration(retryAt - now)}`;
    return updated ? `${updated} · ${retrying}` : `No usage yet · ${retrying}`;
  }
  return updated;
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
  return (
    (res.payload as { cooldowns?: ProviderAccountCooldown[] }).cooldowns ?? []
  );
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
export async function clearAccountCooldown(
  gw: GatewayClient,
  profileId: string,
): Promise<void> {
  await gw.request("cooldowns.clear", { profileId });
}

// --- Provider account health (providers.health) ----------------------------
// This is a cheap projection of router-owned auth-profile state. It never calls
// a provider, and is cached/deduplicated so dashboard and Settings consumers do
// not produce duplicate reads when they mount together.

const PROVIDER_HEALTH_CACHE_TTL_MS = 15_000;
let providerHealthCache: {
  data: ProviderHealthSummary;
  fetchedAt: number;
} | null = null;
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
