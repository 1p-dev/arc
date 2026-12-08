import { beforeEach, describe, expect, it } from "vitest";
import {
  OUTSIDE_WAKE_NOW_WINDOW_MS,
  resetOutsideWakeLimitForTests,
  resolveOutsideWakeMode,
} from "./outside-wake-limit.js";

describe("resolveOutsideWakeMode", () => {
  beforeEach(() => {
    resetOutsideWakeLimitForTests();
  });

  it("allows one now run per caller per 5 minutes and downgrades over-limit calls to next-sentry", () => {
    const t0 = 1_700_000_000_000;
    expect(resolveOutsideWakeMode({ callerKey: "software:instance:a", requestedMode: "now", nowMs: t0 })).toBe("now");
    expect(
      resolveOutsideWakeMode({
        callerKey: "software:instance:a",
        requestedMode: "now",
        nowMs: t0 + OUTSIDE_WAKE_NOW_WINDOW_MS - 1,
      }),
    ).toBe("next-sentry");
    expect(
      resolveOutsideWakeMode({
        callerKey: "software:instance:a",
        requestedMode: "now",
        nowMs: t0 + OUTSIDE_WAKE_NOW_WINDOW_MS,
      }),
    ).toBe("now");
  });

  it("tracks limits independently per caller key", () => {
    const t0 = 1_700_000_000_000;
    expect(resolveOutsideWakeMode({ callerKey: "software:instance:a", requestedMode: "now", nowMs: t0 })).toBe("now");
    expect(resolveOutsideWakeMode({ callerKey: "software:instance:b", requestedMode: "now", nowMs: t0 + 1000 })).toBe(
      "now",
    );
    expect(resolveOutsideWakeMode({ callerKey: "software:instance:a", requestedMode: "now", nowMs: t0 + 2000 })).toBe(
      "next-sentry",
    );
  });

  it("keeps next-sentry unchanged without consuming the now slot", () => {
    const t0 = 1_700_000_000_000;
    expect(resolveOutsideWakeMode({ callerKey: "software:instance:a", requestedMode: "next-sentry", nowMs: t0 })).toBe(
      "next-sentry",
    );
    expect(resolveOutsideWakeMode({ callerKey: "software:instance:a", requestedMode: "now", nowMs: t0 + 1000 })).toBe(
      "now",
    );
  });

  it("fails closed to next-sentry when callerKey is empty", () => {
    expect(resolveOutsideWakeMode({ callerKey: "   ", requestedMode: "now", nowMs: 1_700_000_000_000 })).toBe(
      "next-sentry",
    );
  });
});
