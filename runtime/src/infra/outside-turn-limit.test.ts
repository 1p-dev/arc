import { afterEach, describe, expect, it } from "vitest";
import {
  OUTSIDE_AGENT_TURN_MAX,
  OUTSIDE_AGENT_TURN_WINDOW_MS,
  consumeOutsideAgentTurnBudget,
  peekOutsideAgentTurnBudget,
  resetOutsideAgentTurnLimitForTests,
} from "./outside-turn-limit.js";

afterEach(() => {
  resetOutsideAgentTurnLimitForTests();
});

describe("outside-turn-limit", () => {
  it("allows up to the default limit (10 per 60s) and refuses the next with retryAfter", () => {
    const start = 1_700_000_000_000;
    for (let i = 0; i < OUTSIDE_AGENT_TURN_MAX; i += 1) {
      const res = consumeOutsideAgentTurnBudget({
        callerKey: "software:product:fold",
        nowMs: start + i * 1_000,
      });
      expect(res.allowed).toBe(true);
      if (res.allowed) {
        expect(res.remaining).toBe(OUTSIDE_AGENT_TURN_MAX - i - 1);
      }
    }

    const denied = consumeOutsideAgentTurnBudget({
      callerKey: "software:product:fold",
      nowMs: start + 15_000,
    });
    expect(denied.allowed).toBe(false);
    if (!denied.allowed) {
      expect(denied.retryAfterMs).toBe(OUTSIDE_AGENT_TURN_WINDOW_MS - 15_000);
      expect(denied.retryAfterSeconds).toBe(45);
      expect(denied.limit).toBe(OUTSIDE_AGENT_TURN_MAX);
      expect(denied.windowMs).toBe(OUTSIDE_AGENT_TURN_WINDOW_MS);
    }

    // Once the first turn slides out of the 60s window, one slot opens again.
    const reopened = consumeOutsideAgentTurnBudget({
      callerKey: "software:product:fold",
      nowMs: start + OUTSIDE_AGENT_TURN_WINDOW_MS,
    });
    expect(reopened.allowed).toBe(true);
  });

  it("isolates buckets per caller key and fails closed on blank caller keys", () => {
    const now = 1_700_000_100_000;
    for (let i = 0; i < OUTSIDE_AGENT_TURN_MAX; i += 1) {
      expect(consumeOutsideAgentTurnBudget({ callerKey: "software:actor-a", nowMs: now }).allowed).toBe(true);
    }
    expect(consumeOutsideAgentTurnBudget({ callerKey: "software:actor-a", nowMs: now }).allowed).toBe(false);
    expect(consumeOutsideAgentTurnBudget({ callerKey: "software:actor-b", nowMs: now }).allowed).toBe(true);

    const blank = consumeOutsideAgentTurnBudget({ callerKey: "   ", nowMs: now });
    expect(blank.allowed).toBe(false);
  });

  it("peekOutsideAgentTurnBudget checks without consuming a slot", () => {
    const now = 1_700_000_200_000;
    expect(peekOutsideAgentTurnBudget({ callerKey: "software:peek-a", nowMs: now })).toMatchObject({
      allowed: true,
      remaining: OUTSIDE_AGENT_TURN_MAX,
    });
    for (let i = 0; i < OUTSIDE_AGENT_TURN_MAX; i += 1) {
      expect(consumeOutsideAgentTurnBudget({ callerKey: "software:peek-a", nowMs: now }).allowed).toBe(true);
    }
    expect(peekOutsideAgentTurnBudget({ callerKey: "software:peek-a", nowMs: now })).toMatchObject({
      allowed: false,
      retryAfterSeconds: 60,
    });
    expect(peekOutsideAgentTurnBudget({ callerKey: " ", nowMs: now }).allowed).toBe(false);
  });
});
