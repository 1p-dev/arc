import { describe, expect, it, vi, type Mock } from "vitest";
import type { JudgementQuestions } from "../canon/judgement-contract.js";
import { judge, type JudgeServiceDeps } from "./service.js";
import { JudgementError, type JudgementAdapter } from "./types.js";

/**
 * The decision service splits a request too large for the decision model that
 * answers, against that model's own budget, asks the parts side by side and
 * returns one answer saying how many parts there were and how many failed.
 */

const criteria = Object.fromEntries(
  Array.from({ length: 40 }, (_, i) => [`m${i}`, `model ${i}: ${"words ".repeat(40)}`]),
);
const questions: JudgementQuestions = { model: { type: "choice", instructions: "Which model?", criteria } };

function deps(adapter: JudgementAdapter, overrides: Partial<JudgeServiceDeps> = {}): JudgeServiceDeps {
  return {
    chain: () => ["typesafe/jev-1.13.0"],
    adapters: [adapter],
    isConnected: () => true,
    isSwitchedOff: () => false,
    resolveApiKey: async () => "k",
    resolveBaseUrl: () => undefined,
    sleep: async () => {},
    now: () => 0,
    // Small enough that 40 long options need several calls.
    budget: () => ({ question: 1_500, total: 3_000 }),
    tokenizerFamily: () => "test",
    ...overrides,
  };
}

// judge as a property, not the interface's method, so asserting on the mock is not an unbound method.
type MockAdapter = Omit<JudgementAdapter, "judge"> & { judge: Mock<JudgementAdapter["judge"]> };

/** Answers each slice with its first option, surer the later the slice. */
function slicing(failOn?: number): MockAdapter {
  let call = 0;
  return {
    provider: "typesafe",
    supports: ["choice", "score", "noul"],
    judge: vi.fn<JudgementAdapter["judge"]>(async ({ questions: asked }) => {
      call += 1;
      if (call === failOn) {
        // Not a retryable kind, so the part fails rather than being asked again.
        throw new JudgementError("bad_response", "unreadable answer");
      }
      const answers = Object.fromEntries(
        Object.entries(asked).map(([id, question]) => {
          const options = Object.keys((question as { criteria: Record<string, string> }).criteria);
          const surest = 0.5 + call / 100;
          return [
            id,
            {
              type: "choice" as const,
              choice: options[0],
              probabilities: Object.fromEntries(
                options.map((option, i) => [option, i === 0 ? surest : (1 - surest) / (options.length - 1)]),
              ),
              confidence: 0.5,
            },
          ];
        }),
      );
      return { model: "jev-1.13.0", answers, usage: { inputTokens: 100, outputTokens: 0 } };
    }),
  };
}

describe("judge splits a request too large for one call", () => {
  it("asks the parts side by side and merges them into one answer when asked to merge", async () => {
    const adapter = slicing();
    const result = await judge({ state: "work", questions, split: "merge" }, deps(adapter));
    const calls = vi.mocked(adapter.judge).mock.calls.length;
    expect(calls).toBeGreaterThan(1);
    expect(result.parts).toEqual({ total: calls, failed: 0 });
    expect(result.answers.model?.type).toBe("choice");
    expect(result.usage?.inputTokens).toBe(100 * calls);
  });

  it("costs a failed part only its own options", async () => {
    const result = await judge({ state: "work", questions }, deps(slicing(1)));
    expect(result.parts?.failed).toBe(1);
    expect(result.answers.model?.type).toBe("choice");
  });

  it("holds a final round between the parts' choices unless told to merge: slices' numbers do not compare", async () => {
    const adapter = slicing();
    const result = await judge({ state: "work", questions }, deps(adapter));
    const asked = vi
      .mocked(adapter.judge)
      .mock.calls.map(
        ([request]) => Object.keys((Object.values(request.questions)[0] as { criteria: object }).criteria).length,
      );
    expect(asked.at(-1)).toBeLessThan(asked[0]);
    expect(result.answers.model?.type).toBe("choice");
  });

  it("sends a request that fits in one call, as before", async () => {
    const adapter = slicing();
    const result = await judge(
      { state: "work", questions },
      deps(adapter, { budget: () => ({ question: 1e9, total: 1e9 }) }),
    );
    expect(vi.mocked(adapter.judge)).toHaveBeenCalledTimes(1);
    expect(result).not.toHaveProperty("parts");
  });
});
