import { describe, expect, it } from "vitest";
import {
  firstAndEveryMatchingTurn,
  InboundTurnCadenceTracker,
  type InboundTurnCadencePolicy,
} from "./inbound-turn-cadence.js";

type TestContext = { scope: string };

function policy(
  sources: InboundTurnCadencePolicy<TestContext>["sources"],
  interval = 3,
): InboundTurnCadencePolicy<TestContext> {
  return {
    id: `test:${sources.join("+")}:${interval}`,
    sources,
    scopeKey: ({ context }) => context.scope,
    shouldTrigger: firstAndEveryMatchingTurn(interval),
  };
}

function event(source: "user" | "teammate", scope = "session-a", nowMs = 1) {
  return { source, sessionKey: scope, context: { scope }, nowMs } as const;
}

describe("InboundTurnCadenceTracker", () => {
  it("can count user turns, teammate turns, or both", () => {
    const userTracker = new InboundTurnCadenceTracker();
    const teammateTracker = new InboundTurnCadenceTracker();
    const bothTracker = new InboundTurnCadenceTracker();

    expect(userTracker.evaluate(policy(["user"]), event("teammate"))).toBe(false);
    expect(userTracker.evaluate(policy(["user"]), event("user"))).toBe(true);
    expect(teammateTracker.evaluate(policy(["teammate"]), event("user"))).toBe(false);
    expect(teammateTracker.evaluate(policy(["teammate"]), event("teammate"))).toBe(true);

    const both = policy(["user", "teammate"]);
    expect(bothTracker.evaluate(both, event("user"))).toBe(true);
    expect(bothTracker.evaluate(both, event("teammate"))).toBe(false);
    expect(bothTracker.evaluate(both, event("user"))).toBe(true);
  });

  it("keeps cadence state independent per policy scope", () => {
    const tracker = new InboundTurnCadenceTracker();
    const everyFive = policy(["teammate"], 5);

    expect(tracker.evaluate(everyFive, event("teammate", "session-a"))).toBe(true);
    expect(tracker.evaluate(everyFive, event("teammate", "session-a"))).toBe(false);
    expect(tracker.evaluate(everyFive, event("teammate", "session-b"))).toBe(true);
  });

  it("supports time-aware algorithms without changing the tracker", () => {
    const tracker = new InboundTurnCadenceTracker();
    const elapsedPolicy: InboundTurnCadencePolicy<TestContext> = {
      id: "test:elapsed",
      sources: ["user", "teammate"],
      scopeKey: ({ context }) => context.scope,
      shouldTrigger: ({ state }) =>
        state.matchingTurnCount === 1 ||
        (state.lastTriggeredAt !== undefined &&
          state.lastMatchedAt - state.lastTriggeredAt >= 1_000),
    };

    expect(tracker.evaluate(elapsedPolicy, event("user", "session-a", 1_000))).toBe(true);
    expect(tracker.evaluate(elapsedPolicy, event("teammate", "session-a", 1_500))).toBe(false);
    expect(tracker.evaluate(elapsedPolicy, event("user", "session-a", 2_000))).toBe(true);
  });

  it("bounds retained scopes", () => {
    const tracker = new InboundTurnCadenceTracker(1);
    const everyFive = policy(["user"], 5);

    expect(tracker.evaluate(everyFive, event("user", "session-a"))).toBe(true);
    expect(tracker.evaluate(everyFive, event("user", "session-b"))).toBe(true);
    expect(tracker.evaluate(everyFive, event("user", "session-a"))).toBe(true);
  });
});
