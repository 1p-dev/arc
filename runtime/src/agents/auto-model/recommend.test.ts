import { describe, expect, it, vi } from "vitest";
import type { JudgementResult } from "../../canon/judgement-contract.js";
import type { judge as judgeFn } from "../../judge/service.js";
import { JudgementError } from "../../judge/types.js";
import type { AutoModelChoice } from "./candidates.js";
import { recommendModel } from "./recommend.js";
import type { AutoModelInputs } from "./run.js";

/**
 * An agent asked to find a model gets a recommendation, never a switch: the
 * decision model's choice with the top options, or, with none connected or
 * when it fails, the same compact list for the agent's own model to choose from.
 */

type JudgeRequest = Parameters<typeof judgeFn>[0];

const choice = (key: string, provider: string, id: string): AutoModelChoice => ({
  key,
  name: key.toUpperCase(),
  grades: null,
  vision: true,
  effort: { levels: ["low", "medium", "high"], native: "medium", default: "medium" },
  rows: [{ provider, id, kind: "subscription" }],
});

const inputs: AutoModelInputs = {
  choices: [choice("opus", "anthropic", "claude-opus-5-5"), choice("flash", "zai", "glm-5.3-flash")],
  accounts: "Accounts.",
  routing: "Routing.",
};

function reply(model: Record<string, number>): JudgementResult {
  const top = Object.entries(model).toSorted((a, b) => b[1] - a[1])[0][0];
  return {
    provider: "typesafe",
    model: "jev-1.13.0",
    latencyMs: 280,
    answers: {
      model: { type: "choice", choice: top, probabilities: model, confidence: 0.8 },
      effort: { type: "choice", choice: "high", probabilities: { high: 1 }, confidence: 1 },
    },
  };
}

const connected = () => ({ provider: "typesafe", model: "jev-1.13.0" });
const cfg = {};

describe("recommendModel", () => {
  it("recommends the decision model's choice, with its effort and the top options", async () => {
    const judge = vi.fn(async (_request: JudgeRequest) => reply({ opus: 0.7, flash: 0.3 }));
    const result = await recommendModel(
      { cfg, work: "Refactor the billing module" },
      { judge, target: connected, inputs: () => inputs },
    );
    expect(result).toMatchObject({
      decisionModel: "typesafe/jev-1.13.0",
      recommendation: { model: "anthropic/claude-opus-5-5", name: "OPUS", effort: "high", probability: 0.7 },
      ranked: [
        { model: "anthropic/claude-opus-5-5", name: "OPUS", probability: 0.7 },
        { model: "zai/glm-5.3-flash", name: "FLASH", probability: 0.3 },
      ],
    });
    expect(String(result.note)).toContain("recommendation only");
  });

  it("says when the decision model is unsure, and still shows what it weighed", async () => {
    const judge = vi.fn(async (_request: JudgeRequest) => reply({ opus: 0.26, flash: 0.25, a: 0.25, b: 0.24 }));
    const many: AutoModelInputs = {
      ...inputs,
      choices: [...inputs.choices, choice("a", "p", "a"), choice("b", "p", "b")],
    };
    const result = await recommendModel({ cfg, work: "Help" }, { judge, target: connected, inputs: () => many });
    expect(result).toMatchObject({ recommendation: null, unsure: true });
    expect((result.ranked as unknown[]).length).toBe(3);
  });

  it("hands the agent the list to choose from itself when no decision model is connected", async () => {
    const judge = vi.fn(async (_request: JudgeRequest) => reply({ opus: 1 }));
    const result = await recommendModel({ cfg, work: "Help" }, { judge, target: () => null, inputs: () => inputs });
    expect(judge).not.toHaveBeenCalled();
    expect(result).toMatchObject({ decisionModel: null, accounts: "Accounts.", routing: "Routing." });
    expect(result.models).toEqual([
      expect.objectContaining({ model: "anthropic/claude-opus-5-5", name: "OPUS" }),
      expect.objectContaining({ model: "zai/glm-5.3-flash", name: "FLASH" }),
    ]);
    expect(String(result.note)).toContain("Recommend from these yourself");
  });

  it("falls back to the agent's own choice when the decision model fails", async () => {
    const judge = vi.fn(async (_request: JudgeRequest): Promise<JudgementResult> => {
      throw new JudgementError("transient", "overloaded");
    });
    const result = await recommendModel({ cfg, work: "Help" }, { judge, target: connected, inputs: () => inputs });
    expect(result).toMatchObject({ decisionModel: null, reason: "overloaded" });
  });

  it("says so when no connected provider has an eligible model", async () => {
    const judge = vi.fn(async (_request: JudgeRequest) => reply({ opus: 1 }));
    const result = await recommendModel(
      { cfg, work: "Help" },
      { judge, target: connected, inputs: () => ({ choices: [], accounts: "", routing: "" }) },
    );
    expect(result).toMatchObject({ recommendation: null });
    expect(judge).not.toHaveBeenCalled();
  });
});
