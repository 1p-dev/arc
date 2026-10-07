import { describe, expect, it, vi } from "vitest";
import { pressRefusalCode, pressRefusalReason, reportPressOutcome, subscribePressOutcome } from "./pressOutcomes";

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

  it("reads the door's sentence and reason code, with one sentence of ours when the error carries none", () => {
    const refusal = { code: "INVALID_REQUEST", message: "This card belongs to another chat.", details: { reason: "wrong_session", uiId: "ui_x" } };
    expect(pressRefusalReason(refusal)).toBe("This card belongs to another chat.");
    expect(pressRefusalCode(refusal)).toBe("wrong_session");
    expect(pressRefusalReason("plain words")).toBe("plain words");
    expect(pressRefusalReason({ code: 42 })).toBe("The card did not accept this answer. Try again.");
    expect(pressRefusalReason(undefined)).toBe("The card did not accept this answer. Try again.");
    expect(pressRefusalCode({ message: "x" })).toBeUndefined();
  });
});
