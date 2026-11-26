/**
 * The line at the end of a web chat about its prompt cache: a temporary notice the person sees, never put in the
 * session or sent to the agent. Frank, 26 Nov 2026 22:40-23:48 (A-1126-39) and 27 Nov 00:38-00:40 (A-1127-03): idle
 * summarising is the default mode for a person's chats, so the line says what will happen to this chat.
 *
 * - **Summarising** (idle compaction is at work and its check is armed, which the timer does only for a chat past its
 *   threshold): in the last 15 minutes before the check, "In 15m, earlier messages will be summarised…".
 * - **Summarised:** the idle timer compacted the chat after its last request. It wins over every other line.
 * - Idle at work but its check not armed (the chat is under the threshold, so nothing will happen): no line.
 * - **Idle off** (or not at work for this chat): the cold line, for a large chat only ({@link
 *   CACHE_NOTICE_MIN_PROMPT_TOKENS}, Frank 26 Nov 23:39). A countdown from 15 minutes before the cache's end on a cache
 *   of an hour or more, from 5 on a 30-minute one, none on a shorter, unknown or absent one ("5m cache no need"); it
 *   counts to one minute before the real end. Then **quiet**: the next message takes longer and costs more.
 *
 * Plain values, so the rule is tested apart from the clock and the page.
 */

/** The cache's end is taken this long before the provider's own, to allow for variance (Frank: "the buffer 1 min"). */
export const CACHE_NOTICE_BUFFER_MS = 60_000;

/** The cold line shows only for a chat whose last request was at least this large (prompt tokens). */
export const CACHE_NOTICE_MIN_PROMPT_TOKENS = 200_000;

/** The summarising countdown shows for this long before the idle check (Frank: "say that the session will compact in 15 mins"). */
export const SUMMARISING_WINDOW_MS = 15 * 60_000;

const MINUTE = 60_000;

/** How long before the end the cold countdown shows, for a cache of this length; null when it never shows. */
export function cacheWarningWindowMs(lifetimeMs: number): number | null {
  if (lifetimeMs >= 60 * MINUTE) return 15 * MINUTE;
  if (lifetimeMs >= 30 * MINUTE) return 5 * MINUTE;
  return null;
}

/** How long the chat's cache keeps its last request: milliseconds, or not known, or none (as the compaction read says). */
export type CacheLifetimeInput = { kind: "ms"; ms: number } | { kind: "unknown" } | { kind: "none" };

export type CacheNotice =
  | { kind: "summarising"; remainingMs: number }
  | { kind: "summarised" }
  | { kind: "countdown"; remainingMs: number }
  | { kind: "quiet" }
  | null;

export type CacheNoticeFacts = {
  now: number;
  lifetime: CacheLifetimeInput;
  /** When the chat's last request started (epoch ms); null before the first. */
  lastRequestStartedAt: number | null;
  /** How large the provider counted that request (prompt tokens); null when not known. */
  lastRequestPromptTokens: number | null;
  /** When the idle timer last compacted the chat (epoch ms); null when it has not, as far as is known. */
  idleCompactedAt: number | null;
  /** Whether idle compaction is at work for this chat (the read's `idle.applies`). */
  idleAtWork: boolean;
  /** When the idle timer will check the chat (epoch ms), armed only past its threshold; null when nothing is armed. */
  idleCheckAt: number | null;
};

export function cacheNoticeAt(input: CacheNoticeFacts): CacheNotice {
  const { now, lastRequestStartedAt, idleCompactedAt } = input;
  if (lastRequestStartedAt === null) return null;
  if (idleCompactedAt !== null && idleCompactedAt >= lastRequestStartedAt) return { kind: "summarised" };
  if (input.idleAtWork) {
    const remainingMs = summarisingRemainingMs(input);
    return remainingMs !== null && remainingMs > 0 && remainingMs <= SUMMARISING_WINDOW_MS ? { kind: "summarising", remainingMs } : null;
  }
  const remainingMs = coldRemainingMs(input);
  if (remainingMs === null) return null;
  const window = input.lifetime.kind === "ms" ? (cacheWarningWindowMs(input.lifetime.ms) ?? 0) : 0;
  if (remainingMs <= 0) return { kind: "quiet" };
  return remainingMs <= window ? { kind: "countdown", remainingMs } : null;
}

/** Time to the idle check armed for the chat's last request; null when none is. */
function summarisingRemainingMs(input: CacheNoticeFacts): number | null {
  const { idleCheckAt, lastRequestStartedAt, now } = input;
  if (idleCheckAt === null || lastRequestStartedAt === null || idleCheckAt < lastRequestStartedAt) return null;
  return idleCheckAt - now;
}

/** Time to the cold line's zero, for a large chat on a cache long enough to warn about; null when it never shows. */
function coldRemainingMs(input: CacheNoticeFacts): number | null {
  const { lifetime, lastRequestStartedAt, now } = input;
  if (lastRequestStartedAt === null || !largeEnough(input.lastRequestPromptTokens) || lifetime.kind !== "ms") return null;
  if (cacheWarningWindowMs(lifetime.ms) === null) return null;
  return lastRequestStartedAt + lifetime.ms - CACHE_NOTICE_BUFFER_MS - now;
}

function largeEnough(promptTokens: number | null): boolean {
  return promptTokens !== null && promptTokens >= CACHE_NOTICE_MIN_PROMPT_TOKENS;
}

/**
 * Time left in simple words (Frank: "use simple time 15m, 1m30s"): whole minutes, rounded up, from two minutes; then
 * minutes and seconds ("1m30s", "1m", "45s").
 */
export function simpleTime(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  if (seconds >= 120) return `${Math.ceil(seconds / 60)}m`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes === 0) return `${rest}s`;
  return rest === 0 ? `${minutes}m` : `${minutes}m${rest}s`;
}

/** When the line next changes, so a page wakes then rather than ticking all the time. */
export function nextCacheNoticeChangeMs(input: CacheNoticeFacts): number | null {
  if (input.lastRequestStartedAt === null) return null;
  if (input.idleCompactedAt !== null && input.idleCompactedAt >= input.lastRequestStartedAt) return null;
  let remainingMs: number | null;
  let window: number;
  if (input.idleAtWork) {
    remainingMs = summarisingRemainingMs(input);
    window = SUMMARISING_WINDOW_MS;
  } else {
    remainingMs = coldRemainingMs(input);
    window = input.lifetime.kind === "ms" ? (cacheWarningWindowMs(input.lifetime.ms) ?? 0) : 0;
  }
  if (remainingMs === null || remainingMs <= 0) return null;
  if (remainingMs > window) return remainingMs - window;
  // Under two minutes the seconds show; above, the whole minutes.
  return remainingMs <= 120_000 ? 1000 : Math.min(15_000, remainingMs - 120_000 + 1);
}
