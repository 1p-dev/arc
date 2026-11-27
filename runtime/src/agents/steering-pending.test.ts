import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __testingPendingSteers,
  flushPendingMidTurnSteersForSession,
  notifyMidTurnSteerDrained,
  registerPendingMidTurnSteer,
  resolveMidTurnSteerLostReason,
} from "./steering-pending.js";

describe("pending mid-turn steer registry", () => {
  afterEach(() => {
    __testingPendingSteers.reset();
    vi.restoreAllMocks();
  });

  it("fires onDrained exactly once when notified by reference", () => {
    const ref = { role: "user" };
    const onDrained = vi.fn();
    registerPendingMidTurnSteer({ steerId: "s1", sessionId: "sess", ref, onDrained });

    expect(notifyMidTurnSteerDrained(ref)).toBe(true);
    expect(onDrained).toHaveBeenCalledTimes(1);
    // Entry is consumed: a second identical event is not a pending steer.
    expect(notifyMidTurnSteerDrained(ref)).toBe(false);
    expect(__testingPendingSteers.size()).toBe(0);
  });

  it("does not match a different object with identical content", () => {
    const ref = { role: "user", content: [{ type: "text", text: "hi" }] };
    registerPendingMidTurnSteer({ steerId: "s1", sessionId: "sess", ref, onDrained: vi.fn() });
    const clone = { role: "user", content: [{ type: "text", text: "hi" }] };
    expect(notifyMidTurnSteerDrained(clone)).toBe(false);
    expect(__testingPendingSteers.size()).toBe(1);
  });

  it("flush calls onLost for undrained steers of the session only", () => {
    const onLostA = vi.fn();
    const onLostB = vi.fn();
    registerPendingMidTurnSteer({ steerId: "a", sessionId: "sess-a", ref: {}, onLost: onLostA });
    registerPendingMidTurnSteer({ steerId: "b", sessionId: "sess-b", ref: {}, onLost: onLostB });

    flushPendingMidTurnSteersForSession("sess-a");
    expect(onLostA).toHaveBeenCalledTimes(1);
    expect(onLostB).not.toHaveBeenCalled();
    expect(__testingPendingSteers.size()).toBe(1);
  });

  it("flush treats a steer as drained when the membership predicate says so", () => {
    const ref = {};
    const onDrained = vi.fn();
    const onLost = vi.fn();
    registerPendingMidTurnSteer({ steerId: "a", sessionId: "sess", ref, onDrained, onLost });

    flushPendingMidTurnSteersForSession("sess", (candidate) => candidate === ref);
    expect(onDrained).toHaveBeenCalledTimes(1);
    expect(onLost).not.toHaveBeenCalled();
  });

  it("swallows callback failures", () => {
    const ref = {};
    registerPendingMidTurnSteer({
      steerId: "a",
      sessionId: "sess",
      ref,
      onDrained: () => {
        throw new Error("boom");
      },
    });
    expect(() => notifyMidTurnSteerDrained(ref)).not.toThrow();

    registerPendingMidTurnSteer({
      steerId: "b",
      sessionId: "sess",
      ref: {},
      onLost: async () => {
        throw new Error("async boom");
      },
    });
    expect(() => flushPendingMidTurnSteersForSession("sess")).not.toThrow();
  });

  it("classifies natural end, timeout, and explicit Stop distinctly", () => {
    expect(resolveMidTurnSteerLostReason({ aborted: false, timedOut: false, explicitlyAborted: false })).toBe("ended");
    expect(resolveMidTurnSteerLostReason({ aborted: true, timedOut: true, explicitlyAborted: false })).toBe(
      "timed_out",
    );
    expect(resolveMidTurnSteerLostReason({ aborted: true, timedOut: false, explicitlyAborted: true })).toBe("aborted");
    // Explicit Stop still wins if a timeout also fired.
    expect(resolveMidTurnSteerLostReason({ aborted: true, timedOut: true, explicitlyAborted: true })).toBe("aborted");

    const reasons: string[] = [];
    registerPendingMidTurnSteer({
      steerId: "s-end",
      sessionId: "sess-1",
      ref: {},
      onLost: (r) => void reasons.push(r),
    });
    flushPendingMidTurnSteersForSession("sess-1", undefined, "ended");

    registerPendingMidTurnSteer({ steerId: "s-to", sessionId: "sess-2", ref: {}, onLost: (r) => void reasons.push(r) });
    flushPendingMidTurnSteersForSession("sess-2", undefined, "timed_out");

    registerPendingMidTurnSteer({ steerId: "s-ab", sessionId: "sess-3", ref: {}, onLost: (r) => void reasons.push(r) });
    flushPendingMidTurnSteersForSession("sess-3", undefined, "aborted");

    expect(reasons).toEqual(["ended", "timed_out", "aborted"]);
  });
});
