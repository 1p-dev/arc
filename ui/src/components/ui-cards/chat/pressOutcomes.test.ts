import { describe, expect, it, vi } from "vitest";
import { pressRefusalReason, reportPressOutcome, subscribePressOutcome } from "./pressOutcomes";

describe("press outcomes by idempotency key", () => {
  it("delivers to the subscriber of that key only, and not after it unsubscribed", () => {
    const mine = vi.fn();
    const theirs = vi.fn();
    const stop = subscribePressOutcome("k1", mine);
    subscribePressOutcome("k2", theirs);
    reportPressOutcome("k1", { ok: false, reason: "stale" });
    expect(mine).toHaveBeenCalledWith({ ok: false, reason: "stale" });
    expect(theirs).not.toHaveBeenCalled();
    stop();
    reportPressOutcome("k1", { ok: true });
    expect(mine).toHaveBeenCalledTimes(1);
    // Reporting with nobody listening is a no-op, never a throw.
    expect(() => reportPressOutcome("nobody", { ok: true })).not.toThrow();
  });

  it("reads the server's reason from the shapes an error takes, with one sentence when there is none", () => {
    expect(pressRefusalReason("This card was already answered.")).toBe("This card was already answered.");
    expect(pressRefusalReason({ message: "Stale revision." })).toBe("Stale revision.");
    expect(pressRefusalReason({ reason: "closed", message: "ignored" })).toBe("closed");
    expect(pressRefusalReason({ code: 42 })).toBe("The card did not accept this answer. Try again.");
    expect(pressRefusalReason(undefined)).toBe("The card did not accept this answer. Try again.");
  });
});
