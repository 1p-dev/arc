import { describe, expect, it } from "vitest";
import { FailoverError } from "../failover-error.js";
import { isCooldownWorthyRateLimit } from "./failure-signal.js";

describe("isCooldownWorthyRateLimit", () => {
  it("counts a genuine rate limit (carries 'exceeded' / throughput specifics)", () => {
    expect(isCooldownWorthyRateLimit(new Error("Rate limit exceeded"))).toBe(true);
    expect(
      isCooldownWorthyRateLimit(new Error("429: 30000 tokens per minute exceeded")),
    ).toBe(true);
    expect(
      isCooldownWorthyRateLimit(
        new FailoverError("Rate limit reached for requests", { reason: "rate_limit" }),
      ),
    ).toBe(true);
  });

  it("does NOT count Anthropic's transient throttle (bare 'Rate limited')", () => {
    // The motivating case: a detail-less rate_limit_error that resolves on retry.
    // It classifies as rate_limit but is the provider's high-demand throttle, not
    // the caller's usage limit -- so it must never trip a cooldown.
    expect(isCooldownWorthyRateLimit(new Error("Rate limited"))).toBe(false);
    expect(
      isCooldownWorthyRateLimit(
        new Error("The provider is temporarily limiting requests (not your usage limit)."),
      ),
    ).toBe(false);
  });

  it("does NOT count provider overload (529 / overloaded_error)", () => {
    expect(isCooldownWorthyRateLimit(new Error("Overloaded"))).toBe(false);
    expect(isCooldownWorthyRateLimit({ status: 529, message: "Overloaded" })).toBe(false);
    expect(
      isCooldownWorthyRateLimit(new FailoverError("busy", { reason: "overloaded" })),
    ).toBe(false);
  });

  it("does NOT count non-rate-limit failures (billing / timeout / auth)", () => {
    expect(isCooldownWorthyRateLimit(new Error("insufficient credits"))).toBe(false);
    expect(isCooldownWorthyRateLimit(new Error("request timed out"))).toBe(false);
    expect(isCooldownWorthyRateLimit(new Error("invalid api key"))).toBe(false);
    expect(isCooldownWorthyRateLimit(undefined)).toBe(false);
  });
});
