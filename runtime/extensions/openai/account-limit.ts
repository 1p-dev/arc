/**
 * What a refusal from OpenAI's upstreams says about the account that got it (the provider's `readAccountLimit` hook).
 *
 * The ChatGPT backend refuses a call on a spent plan window with `usage_limit_reached`, and says when the window
 * resets: `resets_at` (seconds since the epoch) in the error, or `resets_in_seconds` in older replies. That is the
 * shape Codex CLI itself reads to tell its user when to come back. The reply's `x-codex-primary-*` and
 * `x-codex-secondary-*` headers say which window is spent (the five-hour one or the weekly one), and when it resets if
 * the error does not. The error comes as a 429's JSON body, or as the error of a stream that failed before its first
 * output (`{ "error": ... }`, built by the endpoint from the stream's failure event).
 *
 * The OpenAI API (an API key) has no plan window: its 429s are rate limits and quota, which the runtime's generic
 * reading handles, so nothing here claims them.
 *
 * The same wording is how the endpoint's own limit answer goes out (`usageLimitAnswer`): measured on Codex CLI 0.169.0
 * (17 Nov 2026), a 429 whose error is `usage_limit_reached` with `resets_at` ends the turn at once with "You've hit
 * your usage limit. Try again at <time>", where a `rate_limit_error` with `Retry-After: 18000` is retried after the
 * full wait, five times, holding the turn for hours.
 */

type Refusal = { status: number; headers: Headers; body: string; now: number };

type AccountLimit = { kind: "account"; until: number; reason: string } | { kind: "model" } | { kind: "unstated" };

const USAGE_LIMIT = "usage_limit_reached";
const DAY_MS = 24 * 60 * 60 * 1000;
/** A weekly window resets within a week; a reset further off than this is a misread. */
const MAX_RESET_AHEAD_MS = 8 * DAY_MS;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorOf(body: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(body) as unknown;
    return isRecord(parsed) && isRecord(parsed.error) ? parsed.error : undefined;
  } catch {
    return undefined;
  }
}

function finite(value: unknown): number | undefined {
  const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) ? number : undefined;
}

/** The cooldown store's name for a window of this many minutes, as the Codex usage meter labels it. */
function windowReason(minutes: number | undefined): string {
  if (minutes === undefined || minutes <= 0) {
    return "usage-limit";
  }
  const hours = Math.round(minutes / 60);
  if (hours >= 168) {
    return "weekly-limit";
  }
  return hours >= 24 ? "day-limit" : `${hours}h-limit`;
}

type SpentWindow = { reason: string; resetAt?: number };

/** The window the headers say is spent: the longer one when both are, since the account is out until it resets. */
function spentWindow(headers: Headers, now: number): SpentWindow | undefined {
  const read = (which: "primary" | "secondary"): SpentWindow | undefined => {
    const used = finite(headers.get(`x-codex-${which}-used-percent`));
    if (used === undefined || used < 100) {
      return undefined;
    }
    const resetAfter = finite(headers.get(`x-codex-${which}-reset-after-seconds`));
    const resetAt = finite(headers.get(`x-codex-${which}-reset-at`));
    return {
      reason: windowReason(finite(headers.get(`x-codex-${which}-window-minutes`))),
      ...(resetAt !== undefined
        ? { resetAt: resetAt * 1000 }
        : resetAfter !== undefined
          ? { resetAt: now + resetAfter * 1000 }
          : {}),
    };
  };
  return read("secondary") ?? read("primary");
}

function believable(at: number | undefined, now: number): number | undefined {
  return at !== undefined && at > now && at <= now + MAX_RESET_AHEAD_MS ? at : undefined;
}

export function readOpenAIAccountLimit(refusal: Refusal): AccountLimit | undefined {
  const error = errorOf(refusal.body);
  if (!error || (error.type !== USAGE_LIMIT && error.code !== USAGE_LIMIT)) {
    return undefined;
  }
  const { now } = refusal;
  const spent = spentWindow(refusal.headers, now);
  const resetsAt = finite(error.resets_at);
  const resetsIn = finite(error.resets_in_seconds);
  const until =
    believable(resetsAt !== undefined ? resetsAt * 1000 : undefined, now) ??
    believable(resetsIn !== undefined ? now + resetsIn * 1000 : undefined, now) ??
    believable(spent?.resetAt, now);
  return until ? { kind: "account", until, reason: spent?.reason ?? "usage-limit" } : { kind: "unstated" };
}

/** The endpoint's own answer for a pool with no account until `until`, in the ChatGPT backend's words for it. */
export function usageLimitAnswer(ctx: { message: string; until: number }): Record<string, unknown> {
  return { error: { type: USAGE_LIMIT, message: ctx.message, resets_at: Math.ceil(ctx.until / 1000) } };
}
