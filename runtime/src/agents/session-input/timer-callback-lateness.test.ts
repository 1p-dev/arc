import { describe, expect, it } from "vitest";
import { applyTimerCallbackLateness, TIMER_CALLBACK_LATE_AFTER_MS } from "./timer-callback-lateness.js";
import type { SessionInput } from "./types.js";

// T-aadc9215833d: a callback due at 11:18 reached its chat at 11:36, and
// nothing told the chat it was late.

const DUE = Date.parse("2026-11-20T10:18:00.000Z");

function callback(data: Record<string, unknown>): SessionInput {
  return { kind: "system", type: "timer-callback", text: "Check the webhook.", data: { timerId: "t-1", ...data } };
}

describe("applyTimerCallbackLateness", () => {
  it("tells the chat a callback that fired on time and waited for the chat's turn", () => {
    const { input, late } = applyTimerCallbackLateness(
      callback({ scheduledAtMs: DUE, firedAtMs: DUE + 2_000 }),
      DUE + 18 * 60_000 + 11_000,
    );

    expect(late).toEqual({
      timerId: "t-1",
      lateMs: 18 * 60_000 + 11_000,
      firedLateMs: 2_000,
      waitedForChatMs: 1_089_000,
    });
    expect(input.kind === "system" && input.text).toBe(
      "[Late timer callback: due at 2026-11-20T10:18:00.000Z, delivered 18 min late. " +
        "It fired on time and waited 18 min for this chat's turn to end.]\n\nCheck the webhook.",
    );
    expect(input.kind === "system" && input.data?.lateMs).toBe(1_091_000);
  });

  it("names the scheduler's part, and a load-governor deferral, when it fired late", () => {
    const { input } = applyTimerCallbackLateness(
      callback({ scheduledAtMs: DUE, firedAtMs: DUE + 15 * 60_000, deferredByLoadGovernor: "memory-high" }),
      DUE + 15 * 60_000 + 5_000,
    );

    expect(input.kind === "system" && input.text).toContain(
      "The scheduler fired it 15 min late, at 2026-11-20T10:33:00.000Z, and it then waited 0 min for this chat.",
    );
    expect(input.kind === "system" && input.text).toContain("The load governor had deferred it (memory-high).");
  });

  it("leaves an on-time callback, another system entry and a user message as they are", () => {
    const onTime = callback({ scheduledAtMs: DUE, firedAtMs: DUE });
    expect(applyTimerCallbackLateness(onTime, DUE + TIMER_CALLBACK_LATE_AFTER_MS - 1)).toEqual({ input: onTime });
    const noDue = callback({});
    expect(applyTimerCallbackLateness(noDue, DUE)).toEqual({ input: noDue });
    const other: SessionInput = { kind: "system", type: "tool-call-recovery", text: "x", data: { scheduledAtMs: 0 } };
    expect(applyTimerCallbackLateness(other, DUE)).toEqual({ input: other });
    const user: SessionInput = { kind: "user", text: "hi" };
    expect(applyTimerCallbackLateness(user, DUE)).toEqual({ input: user });
  });
});
