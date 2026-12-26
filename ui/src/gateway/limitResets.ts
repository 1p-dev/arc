/**
 * One-off resets of an account's usage limits, as the runtime reports them on a usage snapshot (`limitResets`).
 *
 * Everything that shows them reads the snapshot through `readLimitResets`, so a missing or odd answer shows nothing
 * on every surface and a reset past its expiry stops showing without a new reading.
 */

/** Why a reset can't be used now. A reason this build doesn't know is read as none. */
export type LimitResetReason = "not_at_limit" | "paused" | "wait" | "not_eligible";

const REASONS: readonly LimitResetReason[] = ["not_at_limit", "paused", "wait", "not_eligible"];

export type LimitReset = {
  /** The provider's own id, opaque here. */
  id: string;
  /** The provider's own name for it. */
  label?: string;
  /** Epoch ms; absent when the provider gives none. */
  expiresAt?: number;
  /** How many times this one can still be used. */
  left: number;
  /** The usage windows it refills, by their own labels; empty when the provider doesn't say. */
  refills: string[];
  usableNow: boolean;
  reason?: LimitResetReason;
  /** With `wait`: when it can be used (epoch ms). */
  waitUntil?: number;
  /** The provider's answer says the account's usual refill date stays where it is. */
  keepsRefillDate?: true;
};

/** An attempt to use a reset that nobody could confirm, as the runtime keeps it. */
export type UnconfirmedLimitReset = { resetId: string; attemptId: string; retryUntil: number };

export type LimitResets = {
  /** How many the account has. `resets` may list fewer. */
  count: number;
  /** Whether Arc can use them, or only the provider's own site can. One answer for the whole account. */
  use: "arc" | "link";
  /** With `link`: the provider's page. */
  linkUrl?: string;
  /** The one that expires first comes first; those with no expiry come last. */
  resets: LimitReset[];
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function wholeAboveZero(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function instant(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function readReset(value: unknown): LimitReset | undefined {
  const raw = record(value);
  const id = text(raw?.id);
  const left = wholeAboveZero(raw?.left);
  if (!raw || !id || !left) return undefined;
  const label = text(raw.label);
  const expiresAt = instant(raw.expiresAt);
  const waitUntil = instant(raw.waitUntil);
  const reason = REASONS.find((known) => known === raw.reason);
  return {
    id,
    left,
    refills: Array.isArray(raw.refills) ? raw.refills.flatMap((name) => text(name) ?? []) : [],
    usableNow: raw.usableNow === true,
    ...(label ? { label } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(reason ? { reason } : {}),
    ...(waitUntil ? { waitUntil } : {}),
    ...(raw.keepsRefillDate === true ? { keepsRefillDate: true as const } : {}),
  };
}

const leftIn = (resets: readonly LimitReset[]): number => resets.reduce((sum, reset) => sum + reset.left, 0);

/**
 * An account's resets as they stand at `now`, or undefined when there is nothing to show: no answer, an answer that
 * can't be read, or none left. The count is never 0. Only a plain "arc" says Arc can use them.
 */
export function readLimitResets(value: unknown, now: number): LimitResets | undefined {
  const raw = record(value);
  const reported = wholeAboveZero(raw?.count);
  if (!raw || !reported) return undefined;
  const listed = (Array.isArray(raw.resets) ? raw.resets : []).flatMap((entry) => readReset(entry) ?? []);
  const expired = listed.filter((reset) => reset.expiresAt !== undefined && reset.expiresAt <= now);
  const count = reported - leftIn(expired);
  if (count <= 0) return undefined;
  const linkUrl = text(raw.linkUrl);
  return {
    count,
    use: raw.use === "arc" ? "arc" : "link",
    ...(linkUrl ? { linkUrl } : {}),
    resets: listed
      .filter((reset) => !expired.includes(reset))
      .sort((a, b) => (a.expiresAt ?? Number.MAX_SAFE_INTEGER) - (b.expiresAt ?? Number.MAX_SAFE_INTEGER)),
  };
}

/** When the provider gave the resets (epoch ms). It can be earlier or later than the usage figures beside them. */
export function limitResetsReadAt(value: unknown): number | undefined {
  return instant(record(value)?.readAt);
}

/** The attempt the runtime couldn't confirm, read apart from the resets: it stands even when none is left to show. */
export function readUnconfirmedLimitReset(value: unknown): UnconfirmedLimitReset | undefined {
  const raw = record(record(value)?.unconfirmed);
  const resetId = text(raw?.resetId);
  const attemptId = text(raw?.attemptId);
  if (!raw || !resetId || !attemptId) return undefined;
  // Without a readable end there is no saying it can still be repeated.
  return { resetId, attemptId, retryUntil: instant(raw.retryUntil) ?? 0 };
}

/** How many of the account's resets can be used now. */
export function usableResetCount(limitResets: LimitResets): number {
  return Math.min(limitResets.count, leftIn(limitResets.resets.filter((reset) => reset.usableNow)));
}

/** The reset to use next: the first to expire of those that can be used now, else the first to expire. */
export function nextReset(limitResets: LimitResets): LimitReset | undefined {
  return limitResets.resets.find((reset) => reset.usableNow) ?? limitResets.resets[0];
}
