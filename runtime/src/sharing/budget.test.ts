import { describe, expect, it } from "vitest";
import {
  EMPTY_SHARE_CHAT_BUDGET,
  SHARE_DAY_WINDOW_MS,
  decideShareInjection,
  decideShareRemoteTurn,
  type ShareChatBudget,
} from "./budget.js";

const T0 = 1_800_000_000_000;

function apply(budget: ShareChatBudget, next: Partial<ShareChatBudget>): ShareChatBudget {
  return { ...budget, ...next };
}

describe("share chat budget", () => {
  it("one remote-started turn a minute per chat", () => {
    const first = decideShareRemoteTurn(EMPTY_SHARE_CHAT_BUDGET, T0);
    expect(first.verdict).toBe("start");
    if (first.verdict !== "start") {
      return;
    }
    const after = apply(EMPTY_SHARE_CHAT_BUDGET, first.next);
    expect(decideShareRemoteTurn(after, T0 + 30_000)).toEqual({ verdict: "later", dueAt: T0 + 60_000 });
    expect(decideShareRemoteTurn(after, T0 + 60_000).verdict).toBe("start");
  });

  it("a hundred a day, then held until the window rolls", () => {
    let budget = EMPTY_SHARE_CHAT_BUDGET;
    for (let index = 0; index < 100; index += 1) {
      const decision = decideShareRemoteTurn(budget, T0 + index * 61_000);
      expect(decision.verdict).toBe("start");
      if (decision.verdict === "start") {
        budget = apply(budget, decision.next);
      }
    }
    expect(budget.dayCount).toBe(100);
    expect(decideShareRemoteTurn(budget, T0 + 101 * 61_000)).toEqual({
      verdict: "spent",
      resetsAt: T0 + SHARE_DAY_WINDOW_MS,
    });
    const rolled = decideShareRemoteTurn(budget, T0 + SHARE_DAY_WINDOW_MS);
    expect(rolled).toMatchObject({
      verdict: "start",
      next: { dayCount: 1, dayWindowStartedAt: T0 + SHARE_DAY_WINDOW_MS },
    });
  });

  it("a null limit never refuses and still counts", () => {
    let budget: ShareChatBudget = { ...EMPTY_SHARE_CHAT_BUDGET, dayLimit: null };
    for (let index = 0; index < 150; index += 1) {
      const decision = decideShareRemoteTurn(budget, T0 + index * 61_000);
      expect(decision.verdict).toBe("start");
      if (decision.verdict === "start") {
        budget = apply(budget, decision.next);
      }
    }
    expect(budget.dayCount).toBe(150);
  });

  it("a refusal decides nothing to write", () => {
    const held = { ...EMPTY_SHARE_CHAT_BUDGET, lastRemoteStartAt: T0, dayWindowStartedAt: T0, dayCount: 1 };
    const decision = decideShareRemoteTurn(held, T0 + 1_000);
    expect(decision).not.toHaveProperty("next");
  });

  it("ten arrivals in thirty seconds during a run make one injection and nine waiting rows", () => {
    let budget = EMPTY_SHARE_CHAT_BUDGET;
    let steered = 0;
    let appended = 0;
    for (let index = 0; index < 10; index += 1) {
      const decision = decideShareInjection(budget, { runId: "run-1", senderKey: "key-a", now: T0 + index * 3_000 });
      if (decision.verdict === "steer") {
        steered += 1;
        budget = apply(budget, decision.next);
      } else {
        appended += 1;
      }
    }
    expect({ steered, appended }).toEqual({ steered: 1, appended: 9 });
  });

  it("the sixth injection from one sender in one run waits for the next turn", () => {
    let budget = EMPTY_SHARE_CHAT_BUDGET;
    const verdicts: string[] = [];
    for (let index = 0; index < 6; index += 1) {
      const decision = decideShareInjection(budget, { runId: "run-1", senderKey: "key-a", now: T0 + index * 61_000 });
      verdicts.push(decision.verdict);
      if (decision.verdict === "steer") {
        budget = apply(budget, decision.next);
      }
    }
    expect(verdicts).toEqual(["steer", "steer", "steer", "steer", "steer", "append"]);
    // Another sender, and the same sender in the next run, are not held by it.
    expect(decideShareInjection(budget, { runId: "run-1", senderKey: "key-b", now: T0 + 7 * 61_000 }).verdict).toBe(
      "steer",
    );
    expect(decideShareInjection(budget, { runId: "run-2", senderKey: "key-a", now: T0 + 7 * 61_000 }).verdict).toBe(
      "steer",
    );
  });
});
