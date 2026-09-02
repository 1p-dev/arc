import { afterEach, describe, expect, it } from "vitest";
import {
  recentRateLimits,
  recordRateLimit,
  resetRateLimitLogForTests,
} from "./rate-limit-log.js";
import { GENERIC_RATE_LIMIT_WINDOW_MS } from "./strategies/generic.js";

const NOW = 1_700_000_000_000;

describe("rate-limit log", () => {
  afterEach(() => resetRateLimitLogForTests());

  it("accumulates recent events for a provider in order", () => {
    recordRateLimit("openrouter", NOW - 1000);
    recordRateLimit("openrouter", NOW - 500);
    recordRateLimit("openrouter", NOW);
    expect(recentRateLimits("openrouter", NOW).map((e) => e.at)).toEqual([
      NOW - 1000,
      NOW - 500,
      NOW,
    ]);
  });

  it("drops events older than the generic window", () => {
    recordRateLimit("openrouter", NOW - GENERIC_RATE_LIMIT_WINDOW_MS - 1);
    recordRateLimit("openrouter", NOW);
    expect(recentRateLimits("openrouter", NOW).map((e) => e.at)).toEqual([NOW]);
  });

  it("keeps providers separate", () => {
    recordRateLimit("a", NOW);
    recordRateLimit("b", NOW);
    expect(recentRateLimits("a", NOW)).toHaveLength(1);
    expect(recentRateLimits("b", NOW)).toHaveLength(1);
  });

  it("is empty for an unknown provider", () => {
    expect(recentRateLimits("nope", NOW)).toEqual([]);
  });
});
