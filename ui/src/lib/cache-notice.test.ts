import { describe, expect, it } from "vitest";
import { CACHE_NOTICE_BUFFER_MS, cacheNoticeAt, cacheWarningWindowMs, nextCacheNoticeChangeMs, simpleTime } from "./cache-notice";

const MIN = 60_000;
const HOUR = { kind: "ms", ms: 60 * MIN } as const;
const HALF = { kind: "ms", ms: 30 * MIN } as const;
const START = 1_795_000_000_000;
const at = (lifetime: Parameters<typeof cacheNoticeAt>[0]["lifetime"], afterMs: number, idleCompactedAt: number | null = null) =>
  cacheNoticeAt({ now: START + afterMs, lifetime, lastRequestStartedAt: START, idleCompactedAt });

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
    expect(cacheNoticeAt({ now: START, lifetime: HOUR, lastRequestStartedAt: null, idleCompactedAt: null })).toBeNull();
    expect([cacheWarningWindowMs(2 * 60 * MIN), cacheWarningWindowMs(10 * MIN)]).toEqual([15 * MIN, null]);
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
    const input = (afterMs: number) => ({ now: START + afterMs, lifetime: HOUR, lastRequestStartedAt: START, idleCompactedAt: null });
    expect(nextCacheNoticeChangeMs(input(10 * MIN))).toBe(34 * MIN);
    expect(nextCacheNoticeChangeMs(input(50 * MIN))).toBeLessThanOrEqual(15_000);
    expect(nextCacheNoticeChangeMs(input(58 * MIN))).toBe(1000);
    expect(nextCacheNoticeChangeMs(input(60 * MIN))).toBeNull();
  });
});
