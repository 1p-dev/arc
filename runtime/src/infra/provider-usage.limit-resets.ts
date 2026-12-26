import type { ProviderLimitReset, ProviderLimitResets, UsageWindow } from "./provider-usage.types.js";

/**
 * The usage-limit resets a provider grants an account: what every provider's reader shares, and ChatGPT's own, used by
 * the direct and the router-proxied read. The shapes are undocumented, so every field is narrowed: an entry that can't
 * be read is left out, and nothing here throws or costs the usage reading it came with.
 */

const CODEX_RESETS_PAGE = "https://chatgpt.com/settings/usage";

/** The most resets listed for one account. */
export const MAX_LISTED_RESETS = 50;
const MAX_LABEL_CHARS = 120;
/** Ids go back to the provider when a reset is used, so only plain tokens are taken. */
const RESET_ID_RE = /^[A-Za-z0-9_-]{1,128}$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A whole number above 0, or undefined. */
export function readLimitResetCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** The provider's id for a reset, or undefined when it isn't a plain token. */
export function readLimitResetId(value: unknown): string | undefined {
  return typeof value === "string" && RESET_ID_RE.test(value) ? value : undefined;
}

/** The provider's own name for a reset, on one line and capped. */
export function readLimitResetLabel(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const label = value.replace(/[\p{Cc}\s]+/gu, " ").trim();
  return label ? label.slice(0, MAX_LABEL_CHARS) : undefined;
}

/** An ISO time in epoch ms, or undefined. */
export function readLimitResetTime(value: unknown): number | undefined {
  const parsed = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** The order every reader lists resets in: soonest expiry first, those without one last. */
export function soonestExpiryFirst(resets: ProviderLimitReset[]): ProviderLimitReset[] {
  return resets.toSorted((a, b) => (a.expiresAt ?? Number.MAX_SAFE_INTEGER) - (b.expiresAt ?? Number.MAX_SAFE_INTEGER));
}

/** The resets as they stand at `now`: one that expired since the reading no longer counts. */
export function currentLimitResets(
  limitResets: ProviderLimitResets | undefined,
  now: number,
): ProviderLimitResets | undefined {
  if (!limitResets) {
    return undefined;
  }
  const resets = limitResets.resets.filter((reset) => reset.expiresAt === undefined || reset.expiresAt > now);
  if (resets.length === limitResets.resets.length) {
    return limitResets;
  }
  const leftIn = (list: readonly ProviderLimitReset[]) => list.reduce((sum, reset) => sum + reset.left, 0);
  const count = limitResets.count - (leftIn(limitResets.resets) - leftIn(resets));
  return count > 0 ? { ...limitResets, count, resets } : undefined;
}

/** The count in ChatGPT's usage answer (`rate_limit_reset_credits`); `addCodexResetDetails` fills in the list. */
export function parseCodexLimitResetCount(block: unknown, now: number): ProviderLimitResets | undefined {
  const count = isRecord(block) ? readLimitResetCount(block.available_count) : undefined;
  return count === undefined ? undefined : { count, use: "arc", linkUrl: CODEX_RESETS_PAGE, resets: [], readAt: now };
}

/**
 * Add ChatGPT's own list of resets (`wham/rate-limit-reset-credits`) to the count from the usage answer. An unreadable
 * list keeps the count alone; a list that says none are left clears it, being the later of the two readings.
 */
export function addCodexResetDetails(
  counted: ProviderLimitResets,
  payload: unknown,
  opts: { windows: readonly UsageWindow[]; now: number },
): ProviderLimitResets | undefined {
  if (!isRecord(payload) || !Array.isArray(payload.credits)) {
    return counted;
  }
  if (payload.available_count === 0) {
    return undefined;
  }
  const count = readLimitResetCount(payload.available_count) ?? counted.count;
  // `codex_rate_limits` is the account's own Codex limit: the windows that aren't a single model's or feature's.
  const codexWindows = opts.windows.filter((window) => window.accountWide !== false).map((window) => window.label);
  const resets: ProviderLimitReset[] = [];
  const seen = new Set<string>();
  for (const credit of payload.credits.filter(isRecord)) {
    const id = readLimitResetId(credit.id);
    const expiresAt = readLimitResetTime(credit.expires_at);
    if (!id || seen.has(id) || credit.status !== "available" || (expiresAt !== undefined && expiresAt <= opts.now)) {
      continue;
    }
    seen.add(id);
    const label = readLimitResetLabel(credit.title);
    resets.push({
      id,
      ...(label ? { label } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      left: 1,
      refills: credit.reset_type === "codex_rate_limits" ? codexWindows : [],
      usableNow: true,
    });
  }
  return { ...counted, count, resets: soonestExpiryFirst(resets).slice(0, Math.min(count, MAX_LISTED_RESETS)) };
}
