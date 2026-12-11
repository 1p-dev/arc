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

/** Status of a per-account usage snapshot (direct or virtual account). */
export type ProviderUsageAccountStatus = "active" | "cooling" | "blocked" | "needs-sign-in" | "disabled" | "error";

/** External/router-side cooldown holding an account unavailable apart from Arc's own cooldowns. */
export type ProviderUsageExternalCooldown = {
  until: number;
  reason: string;
};

export type ProviderUsageSnapshot = {
  provider: UsageProviderId;
  displayName: string;
  windows: UsageWindow[];
  /** Monetary balance when the provider exposes spend rather than a quota percentage. */
  balance?: ProviderUsageBalance;
  plan?: string;
  /** Time `plan` was last observed from the provider or session (epoch ms). */
  planObservedAt?: number;
  error?: string;
  /** Structured presentation of `error`; its reason comes from the router classifier. */
  issue?: ProviderIssue;
  /**
   * Per-account identity, present when the provider has account-scoped auth
   * profiles (the OAuth subscription providers and virtual accounts). Two accounts of the same
   * provider produce two snapshots distinguished by `profileId`, which is the
   * stable chip key the UI renders one chip per. Single-account/legacy
   * providers leave these undefined and render exactly as before.
   */
  profileId?: string;
  /** Account label for the chip (clean display name or prefix, without `· via ...` clutter). Masked client-side. */
  accountLabel?: string;
  /** Optional transport adapter label (e.g. `"CLIProxyAPI"`) shown in popup detail, kept separate from `accountLabel`. */
  viaLabel?: string;
  /** Stable adapter-side account handle (`via.ref`), stamped on virtual-account snapshots to prevent cross-account bleed. */
  viaRef?: string;
  /** Provider account id (e.g. the ChatGPT account id), when known. */
  accountId?: string;
  /** Standard account status reported by the provider or transport adapter. */
  status?: ProviderUsageAccountStatus;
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
   * subscriptions, xAI sign-ins' on-demand usage, Codex paid credits). `extraUsage.canServe` overrides a maxed window:
   * the account is still being served, so the usage cooldown must not bench it.
   */
  extraUsage?: ProviderUsageExtraUsage;
  /**
   * Limits the provider itself says are reached (Codex's `limit_reached`), with
   * when the full window behind each lifts, when the provider reports one.
   * Absent when the provider reports no such flag.
   */
  limitsReached?: ProviderUsageLimitReached[];
  /**
   * `"cpa-key-billing"`: per-key allowance read from a `cpa-key-billing` endpoint (e.g. Player One Provider). The UI
   * keys its remaining-% meters, "No plan" / "Unlimited" states, per-key plan tag and per-key tile fan-out on this
   * flag rather than on a hardcoded provider or family name.
   */
  usageKind?: "cpa-key-billing";
  /**
   * External or router-side cooldown holding this account unavailable until `until` (distinct from Arc's own
   * cooldowns so the UI and availability verdicts can explain a router-side hold truthfully).
   */
  externalCooldown?: ProviderUsageExternalCooldown;
  /** The upstream account is resting on its own provider or harness cooldown until `until` (used by machine sign-ins). */
  resting?: { until: number; reason: string };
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
