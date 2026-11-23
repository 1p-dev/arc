/**
 * Every usage value Arc holds for one provider account, as the agent tools
 * (whoami, providers_info, providers action=list) show it: each window with its
 * used share and reset, extra usage, balance, the limits the provider says are
 * reached, how fresh the reading is, the latest refresh issue, and the
 * account's cooldown.
 *
 * A pure projection of the usage coordinator's snapshot
 * (`infra/provider-usage.orchestrator.ts`) and the auth store's cooldown: it
 * reads nothing and refreshes nothing. A value the provider does not report
 * reads NOT_REPORTED, never 0. Identity fields of the snapshot (account id,
 * label, profile id) are left out, since the tools already show the account
 * in their own words, and provider messages pass the log redactor.
 */

import { formatDurationCompact } from "../../infra/format-time/format-duration.js";
import { formatTimeAgo } from "../../infra/format-time/format-relative.js";
import type { ProviderUsageExtraUsage, ProviderUsageSnapshot, UsageWindow } from "../../infra/provider-usage.types.js";
import { redactSensitiveText } from "../../logging/redact.js";

export const NOT_REPORTED = "not reported";

/** A value the provider does not give. A text field (a reset, a plan) reads NOT_REPORTED the same way. */
type NotReported = typeof NOT_REPORTED;

export type AccountCooldown = { until: number; reason?: string };

export type AccountUsageWindowView = {
  label: string;
  usedPercent: number;
  /** Absolute use: no provider Arc reads reports one for a window today. */
  usedAmount: NotReported;
  /** Absolute allowance: likewise not reported by any provider today. */
  limit: NotReported;
  resetAt: string;
  resetsIn: string;
  /** False for a model or feature meter that does not block the whole account. */
  accountWide: boolean;
  full: boolean;
};

export type AccountUsageView = {
  readAt: string | null;
  age: string | null;
  stale: boolean;
  freshness: string;
  refreshing: boolean;
  nextRefreshAt: string | null;
  plan: string;
  windows: AccountUsageWindowView[];
  limitsReached: Array<{ label: string; resetAt: string; resetsIn: string }>;
  extraUsage: Record<string, unknown> | NotReported;
  balance: { label: string; amount: string; currency: string } | NotReported;
  error: string | null;
  refreshIssue: { message: string; observedAt: string; retryAt: string } | null;
  cooldown: { until: string; untilIn: string; reason: string } | null;
};

/** One snapshot older than this is called out even when the coordinator has not marked it stale. */
export const USAGE_AGE_CALLOUT_MS = 30 * 60 * 1000;

function iso(ms: number | undefined): string | null {
  return typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function inWords(target: number, now: number): string {
  const left = formatDurationCompact(target - now, { spaced: true });
  return left ? `in ${left}` : "now";
}

/** Longest provider message shown: enough for its sentence, never a whole response body. */
const MESSAGE_MAX_CHARS = 300;

function cleanMessage(text: string): string {
  const redacted = redactSensitiveText(text.trim(), { mode: "tools", fullMask: true });
  return redacted.length > MESSAGE_MAX_CHARS ? `${redacted.slice(0, MESSAGE_MAX_CHARS)}…` : redacted;
}

function windowView(window: UsageWindow, now: number): AccountUsageWindowView {
  const reset = iso(window.resetAt);
  return {
    label: window.label,
    usedPercent: window.usedPercent,
    usedAmount: NOT_REPORTED,
    limit: NOT_REPORTED,
    resetAt: reset ?? NOT_REPORTED,
    resetsIn: reset ? inWords(window.resetAt as number, now) : NOT_REPORTED,
    accountWide: window.accountWide !== false,
    full: window.usedPercent >= 100,
  };
}

function extraUsageView(extra: ProviderUsageExtraUsage | undefined): Record<string, unknown> | NotReported {
  if (!extra) {
    return NOT_REPORTED;
  }
  return {
    enabled: extra.enabled,
    canServe: extra.canServe,
    usedPercent: extra.usedPercent ?? NOT_REPORTED,
    spendLimitReached: extra.spendLimitReached ?? NOT_REPORTED,
    disabledReason: extra.disabledReason ?? null,
    monthlyLimit: extra.monthlyLimit ?? NOT_REPORTED,
    usedCredits: extra.usedCredits ?? NOT_REPORTED,
    currency: extra.currency ?? NOT_REPORTED,
  };
}

function freshnessWords(snapshot: ProviderUsageSnapshot, now: number): string {
  if (snapshot.lastSuccessAt === undefined) {
    return snapshot.refreshing ? "Not read yet: the first read is in progress." : "Not read successfully yet.";
  }
  const age = now - snapshot.lastSuccessAt;
  const ago = formatTimeAgo(age);
  if (snapshot.stale || age >= USAGE_AGE_CALLOUT_MS) {
    return `Stale: these figures were read ${ago} and may have moved since.`;
  }
  return `Read ${ago}.`;
}

export function accountUsageView(
  snapshot: ProviderUsageSnapshot,
  opts: { now: number; cooldown?: AccountCooldown | null },
): AccountUsageView {
  const { now } = opts;
  const age = snapshot.lastSuccessAt === undefined ? null : formatTimeAgo(now - snapshot.lastSuccessAt);
  const cooldown = opts.cooldown && opts.cooldown.until > now ? opts.cooldown : null;
  return {
    readAt: iso(snapshot.lastSuccessAt),
    age,
    stale:
      snapshot.stale === true ||
      (snapshot.lastSuccessAt !== undefined && now - snapshot.lastSuccessAt >= USAGE_AGE_CALLOUT_MS),
    freshness: freshnessWords(snapshot, now),
    refreshing: snapshot.refreshing === true,
    nextRefreshAt: iso(snapshot.nextRefreshAt),
    plan: snapshot.plan?.trim() || NOT_REPORTED,
    windows: snapshot.windows.map((window) => windowView(window, now)),
    limitsReached: (snapshot.limitsReached ?? []).map((limit) => {
      const reset = iso(limit.resetAt);
      return {
        label: limit.label,
        resetAt: reset ?? NOT_REPORTED,
        resetsIn: reset ? inWords(limit.resetAt as number, now) : NOT_REPORTED,
      };
    }),
    extraUsage: extraUsageView(snapshot.extraUsage),
    balance: snapshot.balance
      ? { label: snapshot.balance.label, amount: snapshot.balance.amount, currency: snapshot.balance.currency }
      : NOT_REPORTED,
    error: snapshot.error ? cleanMessage(snapshot.error) : null,
    refreshIssue: snapshot.refreshIssue
      ? {
          message: cleanMessage(snapshot.refreshIssue.message),
          observedAt: iso(snapshot.refreshIssue.observedAt) ?? NOT_REPORTED,
          retryAt: iso(snapshot.refreshIssue.retryAt) ?? NOT_REPORTED,
        }
      : null,
    cooldown: cooldown
      ? {
          until: iso(cooldown.until) as string,
          untilIn: inWords(cooldown.until, now),
          reason: cooldown.reason ?? "rate-limit",
        }
      : null,
  };
}
