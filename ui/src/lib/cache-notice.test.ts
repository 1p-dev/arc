import { describe, expect, it } from "vitest";
import {
  CACHE_NOTICE_BUFFER_MS,
  CACHE_NOTICE_MIN_PROMPT_TOKENS,
  SUMMARISING_WINDOW_MS,
  cacheNoticeAt,
  cacheWarningWindowMs,
  nextCacheNoticeChangeMs,
  simpleTime,
  type CacheNoticeFacts,
} from "./cache-notice";

const MIN = 60_000;
const HOUR = { kind: "ms", ms: 60 * MIN } as const;
const HALF = { kind: "ms", ms: 30 * MIN } as const;
const START = 1_795_000_000_000;
/** The idle timer's check on an hour's cache, as it arms it: 54 minutes after the request. */
const CHECK = START + 54 * MIN;

/** A chat where idle summarising is not at work: the cold line's facts. */
const cold = (over: Partial<CacheNoticeFacts> = {}): CacheNoticeFacts => ({
  now: START,
  lifetime: HOUR,
  lastRequestStartedAt: START,
  lastRequestPromptTokens: 250_000,
  idleCompactedAt: null,
  idleAtWork: false,
  idleCheckAt: null,
  ...over,
});
/** A chat where it is, with its check armed (the timer arms one only past its threshold). */
const armed = (over: Partial<CacheNoticeFacts> = {}): CacheNoticeFacts =>
  cold({ idleAtWork: true, idleCheckAt: CHECK, lastRequestPromptTokens: 90_000, ...over });

// Frank, 27 Nov 2026 00:38-00:40 (A-1127-03): idle summarising is the default mode, and the line says "the session will
// compact in 15 mins also (not show it all the time, just when cache is expiring)".
describe("the line where idle summarising is at work", () => {
  it("counts down the last 15 minutes to the armed check, whatever the chat's size", () => {
    expect(cacheNoticeAt(armed({ now: CHECK - SUMMARISING_WINDOW_MS - 1 }))).toBeNull();
    expect(cacheNoticeAt(armed({ now: CHECK - SUMMARISING_WINDOW_MS }))).toEqual({ kind: "summarising", remainingMs: 15 * MIN });
    expect(cacheNoticeAt(armed({ now: CHECK - 90_000 }))).toEqual({ kind: "summarising", remainingMs: 90_000 });
    expect(SUMMARISING_WINDOW_MS).toBe(15 * MIN);
  });

  it("says nothing once the check is due and until it reports, and nothing when no check is armed", () => {
    expect(cacheNoticeAt(armed({ now: CHECK }))).toBeNull();
    expect(cacheNoticeAt(armed({ now: CHECK + 5 * MIN }))).toBeNull();
    // Under the threshold the timer arms nothing: nothing will happen, so nothing is said, cold line included.
    expect(cacheNoticeAt(armed({ idleCheckAt: null, now: START + 50 * MIN }))).toBeNull();
    expect(cacheNoticeAt(armed({ idleCheckAt: null, now: START + 70 * MIN, lastRequestPromptTokens: 400_000 }))).toBeNull();
    // A check armed for an earlier request is not this one's.
    expect(cacheNoticeAt(armed({ idleCheckAt: START - MIN, now: START + 50 * MIN }))).toBeNull();
  });

  it("says earlier messages were summarised once the timer compacted the chat after its last request", () => {
    expect(cacheNoticeAt(armed({ now: CHECK + MIN, idleCompactedAt: CHECK + 20_000 }))).toEqual({ kind: "summarised" });
    expect(cacheNoticeAt(cold({ now: START + 70 * MIN, idleCompactedAt: CHECK, lastRequestPromptTokens: 20_000 }))).toEqual({
      kind: "summarised",
    });
    expect(cacheNoticeAt(cold({ now: START + 59 * MIN, idleCompactedAt: START - 10 * MIN }))).toEqual({ kind: "quiet" });
  });
});

// Frank, 26 Nov 2026: "1hr cache, 15 min warning/countdown - 30m cache/5 minute warning - 5m cache no need, no warning",
// "use simple time 15m, 1m30s", "the buffer 1 min", and 23:39 "only show the cache warnings when the chat is more than
// 200k tokens". The cold line is for a chat where idle summarising is not at work.
describe("the cold line where it is not", () => {
  const at = (lifetime: CacheNoticeFacts["lifetime"], afterMs: number, tokens: number | null = 250_000) =>
    cacheNoticeAt(cold({ lifetime, now: START + afterMs, lastRequestPromptTokens: tokens }));

  it("counts down from 15m on an hour's cache and from 5m on half an hour's, to a minute before the real end", () => {
    expect(at(HOUR, 44 * MIN - 1)).toBeNull();
    expect(at(HOUR, 44 * MIN)).toEqual({ kind: "countdown", remainingMs: 15 * MIN });
    expect(at(HOUR, 58 * MIN)).toEqual({ kind: "countdown", remainingMs: MIN });
    expect(at(HOUR, 59 * MIN)).toEqual({ kind: "quiet" });
    expect(at(HALF, 24 * MIN - 1)).toBeNull();
    expect(at(HALF, 24 * MIN)).toEqual({ kind: "countdown", remainingMs: 5 * MIN });
    expect(at(HALF, 29 * MIN)).toEqual({ kind: "quiet" });
    expect(CACHE_NOTICE_BUFFER_MS).toBe(MIN);
  });

  it("shows nothing for a 5-minute cache, an unknown one or none, and nothing before the chat's first request", () => {
    expect(at({ kind: "ms", ms: 5 * MIN }, 10 * MIN)).toBeNull();
    expect(at({ kind: "unknown" }, 70 * MIN)).toBeNull();
    expect(at({ kind: "none" }, 70 * MIN)).toBeNull();
    expect(cacheNoticeAt(cold({ lastRequestStartedAt: null }))).toBeNull();
    expect([cacheWarningWindowMs(2 * 60 * MIN), cacheWarningWindowMs(10 * MIN)]).toEqual([15 * MIN, null]);
  });

  it("is for a chat of 200k prompt tokens or more only, and none when the count is not known", () => {
    expect(CACHE_NOTICE_MIN_PROMPT_TOKENS).toBe(200_000);
    expect(at(HOUR, 54 * MIN, 200_000)).toEqual({ kind: "countdown", remainingMs: 5 * MIN });
    expect(at(HOUR, 70 * MIN, 200_000)).toEqual({ kind: "quiet" });
    expect(at(HOUR, 54 * MIN, 199_999)).toBeNull();
    expect(at(HOUR, 70 * MIN, 134_690)).toBeNull();
    expect(at(HOUR, 54 * MIN, null)).toBeNull();
  });
});

describe("the line's time and its wake-ups", () => {
  it("says the time simply: whole minutes rounded up, then minutes and seconds under two minutes", () => {
    expect([simpleTime(15 * MIN), simpleTime(14 * MIN + 1), simpleTime(4 * MIN), simpleTime(2 * MIN)]).toEqual(["15m", "15m", "4m", "2m"]);
    expect([simpleTime(90_000), simpleTime(MIN), simpleTime(45_000), simpleTime(400), simpleTime(-5)]).toEqual(["1m30s", "1m", "45s", "1s", "0s"]);
  });

  it("wakes the page when the line next changes, not every second", () => {
    // The cold line: an hour's cache, a large chat.
    expect(nextCacheNoticeChangeMs(cold({ now: START + 10 * MIN }))).toBe(34 * MIN);
    expect(nextCacheNoticeChangeMs(cold({ now: START + 50 * MIN }))).toBeLessThanOrEqual(15_000);
    expect(nextCacheNoticeChangeMs(cold({ now: START + 58 * MIN }))).toBe(1000);
    expect(nextCacheNoticeChangeMs(cold({ now: START + 60 * MIN }))).toBeNull();
    expect(nextCacheNoticeChangeMs(cold({ now: START + 10 * MIN, lastRequestPromptTokens: 199_999 }))).toBeNull();
    // Summarising: the window opens 15 minutes before the check.
    expect(nextCacheNoticeChangeMs(armed({ now: START + 10 * MIN }))).toBe(29 * MIN);
    expect(nextCacheNoticeChangeMs(armed({ now: CHECK - MIN }))).toBe(1000);
    expect(nextCacheNoticeChangeMs(armed({ now: CHECK }))).toBeNull();
    expect(nextCacheNoticeChangeMs(armed({ idleCheckAt: null }))).toBeNull();
    expect(nextCacheNoticeChangeMs(armed({ now: CHECK + MIN, idleCompactedAt: CHECK }))).toBeNull();
  });
});
