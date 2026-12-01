import type { ProviderIssue } from "../shared/provider-issue.js";

export type UsageWindowDimension = {
  /** Dimension kind as reported by the provider (amount, tokens, or requests). */
  metric: "amount" | "tokens" | "requests";
  /** ISO 4217 currency code when `metric` is `"amount"` (e.g. USD, CNY). */
  currency?: string;
  /** Limit, used, and remaining values as reported (kept as text to preserve precision). */
  limit: string;
  used: string;
  remaining: string;
  /** Percentage of this dimension consumed, clamped to [0, 100]. */
  usedPercent: number;
  /** True when this dimension has reached or exceeded its limit. */
  blocked?: boolean;
};

export type UsageWindow = {
  label: string;
  usedPercent: number;
  resetAt?: number;
  /** False when exhausting this model or feature meter does not block the account. */
  accountWide?: boolean;
  /** True when the provider explicitly marks this window as blocked/exhausted. */
  blocked?: boolean;
  /** Earliest retry instant reported for a blocked window, when provided. */
  retryAt?: number;
  /** Secondary dimensions reported for this window, shown in card detail rather than extra bars. */
  dimensions?: UsageWindowDimension[];
};

export type ProviderUsageBalance = {
  label: string;
  /** Decimal amount in the provider currency. Kept as text to avoid money rounding. */
  amount: string;
  /** ISO 4217 currency code, for example USD or CNY. */
  currency: string;
};

/**
 * Anthropic "extra usage" (usage credits), and xAI's on-demand usage: the
 * account keeps serving after a five-hour or weekly window reads 100%, billed
 * against credits. `canServe` is the single derived fact the cooldown consumes
 * -- everything else is for display and logs. Absent when the provider reports
 * no extra-usage block.
 */
export type ProviderUsageExtraUsage = {
  /** The provider says extra usage is switched on for this account. */
  enabled: boolean;
  /** Extra usage is on AND able to pay: a maxed window is not a block. */
  canServe: boolean;
  /** Percentage of the extra-usage allowance consumed, when reported. */
  usedPercent?: number;
  /** The account has reached its own extra-usage spend limit. */
  spendLimitReached?: boolean;
  /** Provider-supplied reason extra usage is unavailable, when reported. */
  disabledReason?: string;
  /**
   * Monthly extra-usage ceiling as a MAJOR-unit amount (1.00, not 100). The
   * provider reports minor units; the fetcher divides by `decimal_places` once
   * so no reader has to know that.
   */
  monthlyLimit?: number;
  /** Credits consumed so far, as a major-unit amount. */
  usedCredits?: number;
  /** ISO 4217 currency code for `monthlyLimit` / `usedCredits`. */
  currency?: string;
  /** Fraction digits the provider uses for this currency, for display. */
  decimalPlaces?: number;
};

export type ProviderUsageLimitReached = {
  /** Which limit, as its windows are labelled ("Codex", "Code review", a named limit). */
  label: string;
  /** Reset of the limit's most used window (the one at its limit), when the provider gives one. */
  resetAt?: number;
};

export type ProviderUsageRefreshIssue = {
  message: string;
  /** Time the failed refresh completed. */
  observedAt: number;
  /** Earliest retry requested by the provider, when supplied. */
  retryAt?: number;
  /** Structured presentation of `message`, when the provider issue classifier ran. */
  issue?: ProviderIssue;
};

/** One account behind a router, as the router reports it (CLIProxyAPI's management API). Never a secret. */
export type RouterUsageAccount = {
  /** The router's own handle for the account (CLIProxyAPI `auth_index`). */
  ref: string;
  /** The router's label for it (an email for a sign-in). */
  label: string;
  /** The router's credential type (`claude`, `codex`, `antigravity`, `xai`, ...). */
  type: string;
  /** The plan the router pools it in, as a person reads it ("Claude Code", "Codex", "Antigravity", "Grok"). */
  plan: string;
  /** Canonical upstream family id from the router's upstream declaration (`"claude-code"`, `"codex"`, `"antigravity"`, `"grok"`). */
  upstreamId?: string;
  /** Company behind the upstream family (`"anthropic"`, `"openai"`, `"google"`, `"xai"`), matching the model picker. */
  company?: string;
  /** The vendor's plan tier, when the router knows it (Codex `plus`). */
  tier?: string;
  status: "active" | "cooling" | "blocked" | "needs-sign-in" | "disabled" | "error";
  /** When a cooling or blocked account serves again, when the router says. */
  retryAt?: number;
  /** The account's windows: the vendor's own rate-limit signals, or the router's quota plugin. */
  windows: UsageWindow[];
  /** Requests it answered in the last three hours (the router's own ten-minute buckets). */
  recentRequests?: { success: number; failed: number };
};

export type ProviderUsageSnapshot = {
  provider: UsageProviderId;
  displayName: string;
  windows: UsageWindow[];
  /** Monetary balance when the provider exposes spend rather than a quota percentage. */
  balance?: ProviderUsageBalance;
  plan?: string;
  error?: string;
  /** Structured presentation of `error`; its reason comes from the router classifier. */
  issue?: ProviderIssue;
  /**
   * Per-account identity, present when the provider has account-scoped auth
   * profiles (the OAuth subscription providers). Two accounts of the same
   * provider produce two snapshots distinguished by `profileId`, which is the
   * stable chip key the UI renders one chip per. Single-account/legacy
   * providers leave these undefined and render exactly as before.
   */
  profileId?: string;
  /** Account label for the chip (email or display name). Masked client-side. */
  accountLabel?: string;
  /** Provider account id (e.g. the ChatGPT account id), when known. */
  accountId?: string;
  /** Time the latest upstream attempt completed, whether it succeeded or failed. */
  observedAt?: number;
  /** Time the currently displayed usage windows were last read successfully. */
  lastSuccessAt?: number;
  /** Earliest time another upstream refresh is permitted. */
  nextRefreshAt?: number;
  /** True while this account has an upstream refresh in progress. */
  refreshing?: boolean;
  /** True when the displayed value is invalidated, expired, or retained after an error. */
  stale?: boolean;
  /** Failure from the latest refresh while a last-good snapshot remains available. */
  refreshIssue?: ProviderUsageRefreshIssue;
  /**
   * Extra usage / usage credits, when the provider reports them (Anthropic
   * subscriptions, xAI sign-ins' on-demand usage). `extraUsage.canServe` overrides a maxed window: the account
   * is still being served, so the usage cooldown must not bench it.
   */
  extraUsage?: ProviderUsageExtraUsage;
  /**
   * Limits the provider itself says are reached (Codex's `limit_reached`), with
   * when the full window behind each lifts, when the provider reports one.
   * Absent when the provider reports no such flag.
   */
  limitsReached?: ProviderUsageLimitReached[];
  /**
   * `"router-accounts"`: a router's one tile. `windows` holds one window per plan behind it, each at that plan's best
   * account (the router rotates between a plan's accounts, so a plan is limited only when all of them are), and
   * `routerAccounts` lists every account for the pop-up. Such a snapshot never carries a `profileId`, so the usage
   * cooldown never rests the router's own account on an upstream account's limit.
   *
   * `"cpa-key-billing"`: per-key allowance read from a `cpa-key-billing` endpoint (e.g. Player One Provider). The UI
   * keys its remaining-% meters, "No plan" / "Unlimited" states, per-key plan tag and per-key tile fan-out on this
   * flag rather than on a hardcoded provider or family name.
   */
  usageKind?: "router-accounts" | "cpa-key-billing";
  routerAccounts?: RouterUsageAccount[];
  /**
   * The upstream account is resting on its own provider or router cooldown until `until` (not an Arc-owned cooldown,
   * so the UI pauses its tile without offering Clear cooldown). Used by harness sign-ins and cooling router-derived
   * accounts.
   */
  resting?: { until: number; reason: string };
  /**
   * For a snapshot projected from a router's `router-accounts` read (`projectRouterDerivedUsage`), that upstream
   * account's own status from the last-good read. Carried apart from `error` / `refreshIssue` so a stale router
   * refresh failure never masks `needs-sign-in`, `error`, `cooling`, or `blocked` into Idle or No limits, and an
   * active account with no observed windows yet reads Idle rather than No limits.
   */
  routerAccountStatus?: RouterUsageAccount["status"];
  // Per-account cooldown is NOT carried here: it is owned by the cooldown
  // subsystem and reaches the header via the cooldown RPCs (keyed by profileId).
  // The chip joins cooldown to this snapshot by `profileId`.
};

export type UsageSummary = {
  updatedAt: number;
  providers: ProviderUsageSnapshot[];
};

export type KnownUsageProviderId =
  | "anthropic"
  | "cliproxy"
  | "github-copilot"
  | "google-gemini-cli"
  | "kimi"
  | "minimax"
  | "moonshot"
  | "openai-codex"
  | "player-one-provider"
  | "xai"
  | "xiaomi"
  | "zai";

/**
 * Provider id carrying a usage meter. Open to extension/operator-pack provider
 * ids while keeping literal completion for known built-in usage providers.
 */
export type UsageProviderId = KnownUsageProviderId | (string & {});
