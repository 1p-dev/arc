import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __testingPendingSteers,
  flushPendingMidTurnSteersForSession,
  notifyMidTurnSteerDrained,
  registerPendingMidTurnSteer,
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
});
