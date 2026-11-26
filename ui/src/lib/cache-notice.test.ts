import { describe, expect, it } from "vitest";
import {
  CACHE_NOTICE_BUFFER_MS,
  CACHE_NOTICE_MIN_PROMPT_TOKENS,
  cacheNoticeAt,
  cacheWarningWindowMs,
  nextCacheNoticeChangeMs,
  simpleTime,
} from "./cache-notice";

const MIN = 60_000;
const HOUR = { kind: "ms", ms: 60 * MIN } as const;
const HALF = { kind: "ms", ms: 30 * MIN } as const;
const START = 1_795_000_000_000;
/** A large chat: its last request at 250k prompt tokens. */
const LARGE = 250_000;
const at = (
  lifetime: Parameters<typeof cacheNoticeAt>[0]["lifetime"],
  afterMs: number,
  idleCompactedAt: number | null = null,
  lastRequestPromptTokens: number | null = LARGE,
) => cacheNoticeAt({ now: START + afterMs, lifetime, lastRequestStartedAt: START, lastRequestPromptTokens, idleCompactedAt });

// Frank, 26 Nov 2026: "1hr cache, 15 min warning/countdown - 30m cache/5 minute warning - 5m cache no need, no warning",
// "use simple time 15m, 1m30s", "the buffer 1 min".
describe("the end-of-chat cache notice", () => {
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
    expect(
      cacheNoticeAt({ now: START, lifetime: HOUR, lastRequestStartedAt: null, lastRequestPromptTokens: null, idleCompactedAt: null }),
    ).toBeNull();
    expect([cacheWarningWindowMs(2 * 60 * MIN), cacheWarningWindowMs(10 * MIN)]).toEqual([15 * MIN, null]);
  });

  // Frank, 26 Nov 2026 23:39: "only show the cache warnings when the chat is more than 200k tokens".
  it("counts down and goes quiet only for a chat whose last request was 200k prompt tokens or more", () => {
    expect(CACHE_NOTICE_MIN_PROMPT_TOKENS).toBe(200_000);
    expect(at(HOUR, 54 * MIN, null, 200_000)).toEqual({ kind: "countdown", remainingMs: 5 * MIN });
    expect(at(HOUR, 70 * MIN, null, 200_000)).toEqual({ kind: "quiet" });
    expect(at(HOUR, 54 * MIN, null, 199_999)).toBeNull();
    expect(at(HOUR, 70 * MIN, null, 134_690)).toBeNull();
    expect(at(HALF, 26 * MIN, null, 50_000)).toBeNull();
    // Not known: no line, rather than a warning that may not be worth it.
    expect(at(HOUR, 54 * MIN, null, null)).toBeNull();
    expect(at(HOUR, 70 * MIN, null, null)).toBeNull();
  });

  it("says a small chat was tidied too: the idle timer's line shows whatever the size", () => {
    expect(at(HOUR, 55 * MIN, START + 54 * MIN, 120_000)).toEqual({ kind: "tidied" });
    expect(at(HOUR, 55 * MIN, START + 54 * MIN, null)).toEqual({ kind: "tidied" });
  });

  it("says the chat was tidied once the idle timer compacted it after its last request, and not for an older one", () => {
    expect(at(HOUR, 55 * MIN, START + 54 * MIN)).toEqual({ kind: "tidied" });
    expect(at(HOUR, 70 * MIN, START + 54 * MIN)).toEqual({ kind: "tidied" });
    expect(at(HOUR, 59 * MIN, START - 10 * MIN)).toEqual({ kind: "quiet" });
  });

  it("says the time simply: whole minutes rounded up, then minutes and seconds under two minutes", () => {
    expect([simpleTime(15 * MIN), simpleTime(14 * MIN + 1), simpleTime(4 * MIN), simpleTime(2 * MIN)]).toEqual(["15m", "15m", "4m", "2m"]);
    expect([simpleTime(90_000), simpleTime(MIN), simpleTime(45_000), simpleTime(400), simpleTime(-5)]).toEqual(["1m30s", "1m", "45s", "1s", "0s"]);
  });

  it("wakes the page when the line next changes, not every second", () => {
    const input = (afterMs: number, lastRequestPromptTokens: number | null = LARGE) => ({
      now: START + afterMs,
      lifetime: HOUR,
      lastRequestStartedAt: START,
      lastRequestPromptTokens,
      idleCompactedAt: null,
    });
    expect(nextCacheNoticeChangeMs(input(10 * MIN))).toBe(34 * MIN);
    // A small chat never shows a countdown, so nothing wakes the page for one.
    expect(nextCacheNoticeChangeMs(input(10 * MIN, 199_999))).toBeNull();
    expect(nextCacheNoticeChangeMs(input(50 * MIN, null))).toBeNull();
    expect(nextCacheNoticeChangeMs(input(50 * MIN))).toBeLessThanOrEqual(15_000);
    expect(nextCacheNoticeChangeMs(input(58 * MIN))).toBe(1000);
    expect(nextCacheNoticeChangeMs(input(60 * MIN))).toBeNull();
  });
});
