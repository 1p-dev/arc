import { formatDurationSpan } from "@/lib/duration";
import type { GatewayClient } from "./client";
import type { LimitResets } from "./limitResets";
import { USAGE_POLL_INTERVAL_MS } from "./useVisiblePolling";

export type ProviderUsageWindowDimension = {
  metric: "amount" | "tokens" | "requests";
  currency?: string;
  limit: string;
  used: string;
  remaining: string;
  usedPercent: number;
  blocked?: boolean;
};

export type ProviderUsageWindow = {
  label: string;
  usedPercent: number;
  resetAt?: number;
  /** False for a model or feature meter that does not block the account. */
  accountWide?: boolean;
  /** True when the provider explicitly reports this window is blocked/exhausted. */
  blocked?: boolean;
  /** Earliest retry instant reported for a blocked window, when provided. */
  retryAt?: number;
  /** Secondary dimensions reported for this window, shown in card detail rather than extra bars. */
  dimensions?: ProviderUsageWindowDimension[];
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
  | "suspended"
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
    | "review_setup"
    | "appeal";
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

/** Anthropic "extra usage" (usage credits), when the account reports it. */
export type ProviderUsageExtraUsage = {
  enabled: boolean;
  /** Extra usage is on and able to pay, so a maxed window is not a block. */
  canServe: boolean;
  usedPercent?: number;
  spendLimitReached?: boolean;
  disabledReason?: string;
  /** Major-unit amount (1.00, not 100); the runtime converts from minor units. */
  monthlyLimit?: number;
  /** Major-unit amount consumed so far. */
  usedCredits?: number;
  currency?: string;
  /** Fraction digits to render the amounts with. */
  decimalPlaces?: number;
};

/** External cooldown reported by a provider or virtual-account adapter (not an Arc-side cooldown). */
export type ProviderUsageExternalCooldown = {
  until: number;
  reason?: string;
  label?: string;
};

/** Router-side hold reported by `cooldowns.clear` when Arc cleared its local pause layers
 *  but the upstream router is still holding the account. */
export type CooldownRouterHold = {
  profileId: string;
  routerStillHolding: boolean;
  retryAt?: number;
  note?: string;
  requiresConfirm?: boolean;
};

/** Result of `cooldowns.clear` (P4-1 shared wire contract). */
export type ClearAccountCooldownResult = {
  cleared: string[];
  routerHolds: CooldownRouterHold[];
};

export type ProviderUsageSnapshot = {
  provider: string;
  displayName: string;
  windows: ProviderUsageWindow[];
  /** Provider-reported prepaid or extra-usage balance, when no quota denominator exists. */
  balance?: ProviderUsageBalance;
  plan?: string;
  /** Time `plan` was last observed from the provider or session (epoch ms). */
  planObservedAt?: number;
  /** Standard per-profile status reported by provider or virtual-account adapter. */
  status?: "active" | "cooling" | "blocked" | "needs-sign-in" | "disabled" | "error" | (string & {});
  error?: string;
  issue?: ProviderIssue;
  /** When this snapshot was last observed, whether or not the refresh worked. */
  observedAt?: number;
  /** Last successful provider observation. Retained while a later refresh fails. */
  lastSuccessAt?: number;
  /** Earliest time the runtime will retry a failed or throttled refresh. */
  nextRefreshAt?: number;
  /** The runtime is currently refreshing this account's usage. */
  refreshing?: boolean;
  /** The windows are retained from the last successful observation. */
  stale?: boolean;
  /** Failure from the latest refresh attempt, separate from account health. */
  refreshIssue?: ProviderUsageRefreshIssue;
  /** Stable per-account profile id (e.g. "anthropic:work" or a synced virtual account profileId). */
  profileId?: string;
  /** Account label (email / display name) for the chip; masked before display. */
  accountLabel?: string;
  /** Provider account id, when known. */
  accountId?: string;
  /** Extra usage / usage credits. Absent unless the provider reports the block. */
  extraUsage?: ProviderUsageExtraUsage;
  /** True when the account has hit its provider-reported usage limits. */
  limitsReached?: boolean;
  /** One-off resets of this account's limits. Absent when it has none or the provider doesn't say; read it with `readLimitResets`. */
  limitResets?: LimitResets;
  /** External provider or router cooldown on this account. */
  externalCooldown?: ProviderUsageExternalCooldown;
  /** Optional adapter/router transport display label (e.g. "CLIProxyAPI"), shown inside detail popups only. */
  viaLabel?: string;
  /** Stable adapter-side account handle (`via.ref`), stamped on virtual-account snapshots. */
  viaRef?: string;
  /** A harness's own sign-in on a paired computer (Antigravity CLI: one per computer, shared by the agents there),
   *  not an account of Arc's: it has no profileId, so no Used for answer and no cooldown of Arc's to clear (runtime
   *  `runtime/src/acp/harness-client/antigravity/usage.ts`). */
  signIn?: {
    harness: string;
    nodeId: string;
    /** The CLI's home on the computer when the sign-in is in one of its own; none for the account's own home. */
    home?: string;
    computerName: string;
    /** Operator-defined name for this sign-in (`metadata.displayName` on the machine sign-in account). */
    customName?: string;
    agentIds: string[];
    projectIds?: string[];
    status?: string;
    email?: string;
    emailTold?: true;
    /** Older sign-in whose account was never checked; never refused. */
    identityCheck?: true;
    /** Status read saw another account than the one set up; starts and resumes refused until confirmed. */
    identityDrift?: { expected: string; seen: string; since: number };
    /** Restored from a backup; the next start reads who is signed in on this computer. */
    identityRecheckDue?: true;
    quotaStatus?: "ok" | "not_reported";
    quotaReason?: string;
  };
  /** The upstream account is resting on its own provider cooldown until `until` (not Arc's cooldown). */
  resting?: { until: number; reason: string };
  /**
   * `"cpa-key-billing"`: per-key billing allowance (remaining-% meters, per-key plan, "No plan"/"Unlimited" states,
   * one tile per key).
   */
  usageKind?: "cpa-key-billing";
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
  /** Optional scope from `cooldowns.list`: `"model"` when only specific models are cooling while other models on this account still serve. */
  scope?: "account" | "model";
  /** Optional cooling model ids/names when `scope === "model"`. */
  models?: string[];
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

/**
 * What to tell the user about extra usage (Anthropic usage credits), or null
 * when there is nothing to say.
 *
 * Three states, decided here rather than in each panel so every surface that
 * shows an account's usage says the same thing:
 *   - `error`: the spend limit is reached, so the account has stopped serving;
 *   - `warning`: a window reads 100% and credits are paying for the overflow --
 *     the user is spending real money and must be told, with the amber glyph;
 *   - `quiet`: credits are on but nothing is drawing on them yet.
 *
 * "On extra usage credits" is deliberately `enabled` AND an account-wide window
 * at 100%: that is the exact state Claude Code's own banner announces, and the
 * state in which our meter no longer benches the account.
 */
export type ExtraUsageNotice = {
  tone: "error" | "warning" | "quiet";
  text: string;
};

function formatExtraUsageAmount(value: number, decimalPlaces?: number): string {
  const digits = Number.isInteger(decimalPlaces) && decimalPlaces! >= 0 && decimalPlaces! <= 6 ? decimalPlaces! : 2;
  return value.toFixed(digits);
}

function formatExtraUsagePercent(usedPercent?: number): string | null {
  return typeof usedPercent === "number" && Number.isFinite(usedPercent)
    ? `${Math.round(Math.max(0, usedPercent))}%`
    : null;
}

export function describeExtraUsage(
  snapshot: Pick<ProviderUsageSnapshot, "windows" | "extraUsage"> | undefined | null,
): ExtraUsageNotice | null {
  const extraUsage = snapshot?.extraUsage;
  if (!extraUsage?.enabled) return null;
  if (extraUsage.spendLimitReached) {
    return { tone: "error", text: "Extra usage spend limit reached" };
  }

  const percent = formatExtraUsagePercent(extraUsage.usedPercent);
  const onCredits = (snapshot?.windows ?? []).some(
    (w) => w.accountWide !== false && w.usedPercent >= 100,
  );
  if (!onCredits) {
    return {
      tone: "quiet",
      text: percent ? `Extra usage enabled (${percent} of monthly limit used)` : "Extra usage enabled",
    };
  }

  const { usedCredits, monthlyLimit, currency, decimalPlaces } = extraUsage;
  const amounts =
    typeof usedCredits === "number" && typeof monthlyLimit === "number"
      ? `${formatExtraUsageAmount(usedCredits, decimalPlaces)} of ${formatExtraUsageAmount(monthlyLimit, decimalPlaces)}${
          currency ? ` ${currency.trim().toUpperCase()}` : ""
        } this month`
      : null;
  const detail = [amounts, percent ? `(${percent})` : null].filter(Boolean).join(" ");
  return {
    tone: "warning",
    text: detail ? `On extra usage credits: ${detail}` : "On extra usage credits",
  };
}

export type ProviderAccountIssue = ProviderIssue & {
  profileId: string;
  provider: string;
  label: string;
  /** The account named in full by the runtime: "xAI (FRANK)". `label` is the
   *  ACCOUNT half alone, and a surface that shows only that told the operator
   *  "default" could no longer log in (2026-09-15). Optional here because this
   *  is an unvalidated wire payload, not because an older runtime can send a
   *  payload without it -- runtime and UI ship from one commit. */
  accountSubject?: string;
  /** Why the sign-in died, in consumer words ("its sign-in expired"). A
   *  sentence fragment the surface composes after its own subject. */
  refreshReason?: string;
  credentialType: "api_key" | "token" | "oauth";
  source: "disabled" | "cooldown" | "usage_cooldown" | "oauth_refresh" | "fault_injection" | "local_router";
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
// Runtime returns { providers: [] } on the first call while Jiti plugins warm up.
// Retry faster than the normal cache TTL so the bars appear once warm-up completes.
const USAGE_WARMUP_RETRY_MS = 3_000;
/** The longest delay a browser's timer holds, about 24.8 days; it fires at once when given more. */
const LONGEST_TIMER_MS = 2_147_483_647;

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

  constructor(private readonly gw: GatewayClient) {
    if (gw.status !== "connected") {
      this.snapshot = {
        data: null,
        loading: false,
        refreshing: false,
        error: null,
      };
    }
  }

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

  adopt(snapshot: ProviderUsageSnapshot): void {
    const data = this.snapshot.data;
    if (!data?.providers.some((provider) => provider.profileId === snapshot.profileId)) return;
    const providers = data.providers.map((provider) =>
      provider.profileId === snapshot.profileId ? snapshot : provider,
    );
    this.publish({ data: { ...data, providers } });
  }

  private start(): void {
    this.statusUnsubscribe =
      typeof this.gw.onStatus === "function"
        ? this.gw.onStatus((status, error) => {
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
          })
        : null;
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
    }, Math.min(delay, LONGEST_TIMER_MS));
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
    const next = { ...this.snapshot, ...patch };
    if (
      next.data === this.snapshot.data &&
      next.loading === this.snapshot.loading &&
      next.refreshing === this.snapshot.refreshing &&
      next.error === this.snapshot.error
    ) {
      return;
    }
    this.snapshot = next;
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
 * The runtime owns account eligibility, provider floors and retry backoff. */
export function invalidateProviderUsage(): void {
  for (const store of allProviderUsageStores) store.invalidate();
  invalidateProviderHealthCache();
  for (const fn of refreshListeners) fn();
}

/** Show one account's newer reading at once, where an action's answer carried it. Follow it with `invalidateProviderUsage`,
 * so an older read still in flight can't put the old figures back. */
export function adoptProviderUsageSnapshot(snapshot: ProviderUsageSnapshot): void {
  if (!snapshot.profileId) return;
  for (const store of allProviderUsageStores) store.adopt(snapshot);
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
 * the account into a destructive alert. Older runtimes have no refreshIssue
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
  if (provider.status === "needs-sign-in") {
    return true;
  }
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

/** Elapsed time, for "... ago". */
function compactDuration(ms: number): string {
  return formatDurationSpan(ms, "elapsed");
}

/** Time remaining, for anything the operator is waiting on. Re-exported from
 *  the shared humaniser so this module's callers keep one import; the rule
 *  itself lives in lib/duration and is not reimplemented here. */
export function formatCountdownDuration(ms: number): string {
  return formatDurationSpan(ms, "countdown");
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

function parseRouterHolds(raw: unknown): CooldownRouterHold[] {
  if (!Array.isArray(raw)) return [];
  const holds: CooldownRouterHold[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const profileId = typeof rec.profileId === "string" ? rec.profileId.trim() : "";
    if (!profileId || typeof rec.routerStillHolding !== "boolean") continue;
    const retryAt =
      typeof rec.retryAt === "number" && Number.isFinite(rec.retryAt) && rec.retryAt > 0
        ? rec.retryAt
        : undefined;
    const note = typeof rec.note === "string" && rec.note.trim() ? rec.note.trim() : undefined;
    holds.push({
      profileId,
      routerStillHolding: rec.routerStillHolding,
      ...(retryAt !== undefined ? { retryAt } : {}),
      ...(note ? { note } : {}),
      ...(rec.requiresConfirm === true ? { requiresConfirm: true } : {}),
    });
  }
  return holds;
}

/** Lift the cooldown for ONE account. Always send `profileId`: passing it as
 *  `provider` would fall into the clear-by-provider branch and wipe EVERY
 *  account of that provider, not the one the operator clicked. Returns any
 *  router-side holds reported by `cooldowns.clear` so the UI never leaves an
 *  operator with a silent stuck "paused" state. */
export async function clearAccountCooldown(
  gw: GatewayClient,
  profileId: string,
  opts?: { confirm?: boolean },
): Promise<ClearAccountCooldownResult> {
  const res = await gw.request("cooldowns.clear", {
    profileId,
    ...(opts?.confirm ? { confirm: true } : {}),
  });
  // The gateway answers a refused request with an error frame rather than rejecting, so a caller that toasts
  // "cleared" would say so for a clear that was refused.
  if (res && res.ok === false) {
    throw new Error((res.error as { message?: string } | undefined)?.message ?? "cooldowns.clear failed");
  }
  const payload = (res?.payload ?? {}) as { cleared?: unknown; routerHolds?: unknown };
  const cleared = Array.isArray(payload.cleared)
    ? payload.cleared.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
  const routerHolds = parseRouterHolds(payload.routerHolds);
  return { cleared, routerHolds };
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
