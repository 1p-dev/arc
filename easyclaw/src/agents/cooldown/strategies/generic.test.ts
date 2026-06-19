import { describe, expect, it } from "vitest";
import {
  GENERIC_COOLDOWN_MS,
  GENERIC_RATE_LIMIT_THRESHOLD,
  GENERIC_RATE_LIMIT_WINDOW_MS,
  genericStrategy,
} from "./generic.js";
import type { CooldownContext } from "../types.js";

const NOW = 1_000_000_000_000;

function ctx(ats: number[]): CooldownContext {
  return {
    providerId: "openrouter",
    providerType: "openrouter",
    now: NOW,
    rateLimitEvents: ats.map((at) => ({ at })),
  };
}

describe("genericStrategy", () => {
  it("does not cool down below the threshold", () => {
    expect(genericStrategy.evaluate(ctx([NOW - 1000, NOW - 2000]))).toBeNull();
  });

  it("cools down for 1h once 3 genuine rate-limits land within 2 minutes", () => {
    const decision = genericStrategy.evaluate(ctx([NOW - 90_000, NOW - 30_000, NOW]));
    expect(decision).toEqual({
      until: NOW + GENERIC_COOLDOWN_MS,
      reason: "rate-limit-burst",
      scope: "rate-limit",
    });
  });

  it("ignores events older than the rolling window", () => {
    const old = NOW - GENERIC_RATE_LIMIT_WINDOW_MS - 1;
    // Three events but two fall outside the 2-minute window -> no trip.
    expect(genericStrategy.evaluate(ctx([old, old - 1000, NOW]))).toBeNull();
  });

  it("requires exactly the threshold count inside the window", () => {
    const inside = Array.from({ length: GENERIC_RATE_LIMIT_THRESHOLD }, (_, i) => NOW - i * 1000);
    expect(genericStrategy.evaluate(ctx(inside))).not.toBeNull();
  });

  it("returns null when there are no events", () => {
    expect(genericStrategy.evaluate(ctx([]))).toBeNull();
  });
});
