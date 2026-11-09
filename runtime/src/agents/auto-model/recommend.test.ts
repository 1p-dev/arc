import { describe, expect, it, vi } from "vitest";
import type { JudgementResult } from "../../canon/judgement-contract.js";
import type { judge as judgeFn } from "../../judge/service.js";
import { JudgementError } from "../../judge/types.js";
import type { AutoModelChoice } from "./candidates.js";
import { recommendModel } from "./recommend.js";
import type { AutoModelInputs } from "./run.js";

/**
 * An agent asked to find a model gets a recommendation, never a switch, from
 * the decision service with its chat fallback switched on: the decision
 * model's choice with the top options, or a chat model's when none answered.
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

function reply(model: Record<string, number>, extra: Partial<JudgementResult> = {}): JudgementResult {
  const top = Object.entries(model).toSorted((a, b) => b[1] - a[1])[0][0];
  return {
    provider: "typesafe",
    model: "jev-1.13.0",
    latencyMs: 280,
    answers: {
      model: { type: "choice", choice: top, probabilities: model, confidence: 0.8 },
      effort: { type: "choice", choice: "high", probabilities: { high: 1 }, confidence: 1 },
    },
    ...extra,
  };
}

const cfg = {};
const chatFallback = {
  context: { agentId: "main" },
  job: { scope: "model-recommend", label: "model recommendations" },
};

describe("recommendModel", () => {
  it("asks the decision service with the chat fallback switched on", async () => {
    const judge = vi.fn(async (_request: JudgeRequest) => reply({ opus: 0.7, flash: 0.3 }));
    await recommendModel({ cfg, work: "Refactor billing", chatFallback }, { judge, inputs: () => inputs });
    expect(judge.mock.calls[0][0]).toMatchObject({ chatFallback });
  });

  it("recommends the decision model's choice, with its effort and the top options", async () => {
    const judge = vi.fn(async (_request: JudgeRequest) => reply({ opus: 0.7, flash: 0.3 }));
    const result = await recommendModel(
      { cfg, work: "Refactor billing", chatFallback },
      { judge, inputs: () => inputs },
    );
    expect(result).toMatchObject({
      answeredBy: "typesafe/jev-1.13.0",
      recommendation: { model: "anthropic/claude-opus-5-5", name: "OPUS", effort: "high", probability: 0.7 },
      ranked: [
        { model: "anthropic/claude-opus-5-5", name: "OPUS", probability: 0.7 },
        { model: "zai/glm-5.3-flash", name: "FLASH", probability: 0.3 },
      ],
    });
    expect(String(result.note)).toContain("recommendation only");
  });

  it("says a chat model answered, and claims no probabilities for it", async () => {
    const judge = vi.fn(async (_request: JudgeRequest) =>
      reply({ opus: 0, flash: 1 }, { provider: "fast", model: "chat-1", chat: true }),
    );
    const result = await recommendModel({ cfg, work: "Help", chatFallback }, { judge, inputs: () => inputs });
    expect(result.answeredBy).toContain("a chat model");
    expect(result.recommendation).toEqual({ model: "zai/glm-5.3-flash", name: "FLASH", effort: "high" });
    expect(result).not.toHaveProperty("ranked");
  });

  it("says when the decision model is unsure, and still shows what it weighed", async () => {
    const judge = vi.fn(async (_request: JudgeRequest) => reply({ opus: 0.26, flash: 0.25, a: 0.25, b: 0.24 }));
    const many: AutoModelInputs = {
      ...inputs,
      choices: [...inputs.choices, choice("a", "p", "a"), choice("b", "p", "b")],
    };
    const result = await recommendModel({ cfg, work: "Help", chatFallback }, { judge, inputs: () => many });
    expect(result).toMatchObject({ recommendation: null, unsure: true });
    expect((result.ranked as unknown[]).length).toBe(3);
  });

  it("fails by name when neither a decision model nor a chat model answered", async () => {
    const judge = vi.fn(async (_request: JudgeRequest): Promise<JudgementResult> => {
      throw new JudgementError("transient", "no chat model answered: timed out");
    });
    const result = await recommendModel({ cfg, work: "Help", chatFallback }, { judge, inputs: () => inputs });
    expect(result).toMatchObject({ status: "error", error: "recommend_failed" });
  });

  it("says so when no connected provider has an eligible model", async () => {
    const judge = vi.fn(async (_request: JudgeRequest) => reply({ opus: 1 }));
    const result = await recommendModel(
      { cfg, work: "Help", chatFallback },
      { judge, inputs: () => ({ choices: [], accounts: "", routing: "" }) },
    );
    expect(result).toMatchObject({ recommendation: null });
    expect(judge).not.toHaveBeenCalled();
  });
});
