/**
 * The line at the end of a web chat about its prompt cache (A-1126-39; Frank, 26 Nov 2026 22:40-22:48, via Mai): a
 * temporary notice the person sees, never put in the session or sent to the agent.
 *
 * - **Countdown:** the provider keeps the chat's last request in its cache for a while (`resolvePromptCacheLifetime` on
 *   that request's route, read through `sessions.compaction.get`); a message sent while it holds is quick and cheap.
 *   From 15 minutes before the end on a cache of an hour or more, from 5 minutes on a 30-minute one, and never on a
 *   shorter cache or one that is not known or does not exist ("5m cache no need, no warning"). It counts to one minute
 *   before the real end, "to account for some variance".
 * - **Quiet:** at zero with no compaction, the chat has gone cold: the next message takes longer and costs more.
 * - **Tidied:** the idle timer compacted the chat after its last request ("compacted by the idle timer"), so the next
 *   message is quick and cheap again. It wins over the other two, and shows whatever the chat's size.
 * - **Only a large chat** gets the countdown and the quiet line: one whose last request the provider counted at
 *   {@link CACHE_NOTICE_MIN_PROMPT_TOKENS} or more (Frank, 26 Nov 2026 23:39: "only show the cache warnings when the
 *   chat is more than 200k tokens"). A smaller chat costs little to send again cold, so it says nothing. The count is
 *   the one the idle timer weighs, the last request's prompt tokens (`compaction-idle-timer.ts`); not known, no line.
 *
 * Plain values, so the rule is tested apart from the clock and the page.
 */

/** The cache's end is taken this long before the provider's own, to allow for variance (Frank: "the buffer 1 min"). */
export const CACHE_NOTICE_BUFFER_MS = 60_000;

/** The countdown and the quiet line show only for a chat whose last request was at least this large (prompt tokens). */
export const CACHE_NOTICE_MIN_PROMPT_TOKENS = 200_000;

const MINUTE = 60_000;

/** How long before the end the countdown shows, for a cache of this length; null when it never shows. */
export function cacheWarningWindowMs(lifetimeMs: number): number | null {
  if (lifetimeMs >= 60 * MINUTE) return 15 * MINUTE;
  if (lifetimeMs >= 30 * MINUTE) return 5 * MINUTE;
  return null;
}

/** How long the chat's cache keeps its last request: milliseconds, or not known, or none (as the compaction read says). */
export type CacheLifetimeInput = { kind: "ms"; ms: number } | { kind: "unknown" } | { kind: "none" };

export type CacheNotice =
  | { kind: "countdown"; remainingMs: number }
  | { kind: "quiet" }
  | { kind: "tidied" }
  | null;

export function cacheNoticeAt(input: {
  now: number;
  lifetime: CacheLifetimeInput;
  /** When the chat's last request started (epoch ms); null before the first. */
  lastRequestStartedAt: number | null;
  /** How large the provider counted that request (prompt tokens); null when not known. */
  lastRequestPromptTokens: number | null;
  /** When the idle timer last compacted the chat (epoch ms); null when it has not, as far as is known. */
  idleCompactedAt: number | null;
}): CacheNotice {
  const { now, lifetime, lastRequestStartedAt, idleCompactedAt } = input;
  if (lastRequestStartedAt === null) return null;
  if (idleCompactedAt !== null && idleCompactedAt >= lastRequestStartedAt) return { kind: "tidied" };
  if (!largeEnough(input.lastRequestPromptTokens) || lifetime.kind !== "ms") return null;
  const window = cacheWarningWindowMs(lifetime.ms);
  if (window === null) return null;
  const remainingMs = lastRequestStartedAt + lifetime.ms - CACHE_NOTICE_BUFFER_MS - now;
  if (remainingMs <= 0) return { kind: "quiet" };
  return remainingMs <= window ? { kind: "countdown", remainingMs } : null;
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

/** When the countdown or the line next changes, so a page wakes then rather than ticking all the time. */
export function nextCacheNoticeChangeMs(input: Parameters<typeof cacheNoticeAt>[0]): number | null {
  const { now, lifetime, lastRequestStartedAt } = input;
  if (lastRequestStartedAt === null || !largeEnough(input.lastRequestPromptTokens) || lifetime.kind !== "ms") return null;
  const window = cacheWarningWindowMs(lifetime.ms);
  if (window === null) return null;
  const remainingMs = lastRequestStartedAt + lifetime.ms - CACHE_NOTICE_BUFFER_MS - now;
  if (remainingMs <= 0) return null;
  if (remainingMs > window) return remainingMs - window;
  // Under two minutes the seconds show; above, the whole minutes.
  return remainingMs <= 120_000 ? 1000 : Math.min(15_000, remainingMs - 120_000 + 1);
}
