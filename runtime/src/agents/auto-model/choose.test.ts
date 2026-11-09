import { describe, expect, it, vi } from "vitest";
import type { JudgementResult } from "../../canon/judgement-contract.js";
import type { judge as judgeFn } from "../../judge/service.js";
import { JudgementError } from "../../judge/types.js";
import type { AutoModelChoice } from "./candidates.js";
import { AUTO_MIN_PROBABILITY, AUTO_PROMPT_MAX_CHARS, chooseAutoModel } from "./choose.js";

/**
 * Auto asks the decision model once, for a model and an effort, and pins the
 * winner's best-placed row. It keeps routing's own answer when the decision
 * model fails or is unsure, so a chat is never held up by choosing its model.
 */

const choice = (
  key: string,
  rows: AutoModelChoice["rows"],
  levels: AutoModelChoice["effort"]["levels"],
): AutoModelChoice => ({
  key,
  name: key.toUpperCase(),
  grades: null,
  vision: true,
  effort: { levels, native: levels[0], default: levels[0] },
  rows,
});

const opus = choice(
  "opus",
  [{ provider: "anthropic", id: "claude-opus-5-5", kind: "subscription" }],
  ["low", "medium", "high", "max"],
);
const flash = choice("flash", [{ provider: "zai", id: "glm-5.3-flash", kind: "api" }], ["off", "high"]);
const fixed = choice("fixed", [{ provider: "x", id: "fixed-1" }], ["medium"]);

/** A recorded decision-model reply for the two questions. */
function reply(model: Record<string, number> | undefined, effort: Record<string, number>): JudgementResult {
  const top = (probabilities: Record<string, number>) =>
    Object.entries(probabilities).toSorted((a, b) => b[1] - a[1])[0][0];
  return {
    provider: "typesafe",
    model: "jev-1.13.0",
    latencyMs: 310,
    answers: {
      ...(model
        ? { model: { type: "choice" as const, choice: top(model), probabilities: model, confidence: 0.8 } }
        : {}),
      effort: { type: "choice" as const, choice: top(effort), probabilities: effort, confidence: 0.7 },
    },
  };
}

type JudgeRequest = Parameters<typeof judgeFn>[0];

const base = { prompt: "Refactor the billing module and add tests.", accounts: "Accounts.", routing: "Routing." };

describe("chooseAutoModel", () => {
  it("pins the winning model's first row at the effort the decision model gave", async () => {
    const judge = vi.fn(async (_request: JudgeRequest) =>
      reply({ opus: 0.8, flash: 0.2 }, { low: 0.1, medium: 0.2, high: 0.6, max: 0.1 }),
    );
    const outcome = await chooseAutoModel({ ...base, choices: [opus, flash] }, { judge });
    expect(outcome).toEqual({
      kind: "chosen",
      key: "opus",
      provider: "anthropic",
      model: "claude-opus-5-5",
      thinking: "high",
      probability: 0.8,
      ranked: [
        { key: "opus", probability: 0.8 },
        { key: "flash", probability: 0.2 },
      ],
      decidedBy: "typesafe/jev-1.13.0",
      latencyMs: 310,
    });
  });

  it("sends the prompt, the accounts and the routing as state, and one option per model", async () => {
    const judge = vi.fn(async (_request: JudgeRequest) => reply({ opus: 0.9, flash: 0.1 }, { medium: 1 }));
    await chooseAutoModel(
      { ...base, prompt: "x".repeat(AUTO_PROMPT_MAX_CHARS + 50), choices: [opus, flash] },
      { judge },
    );
    const request = judge.mock.calls[0][0] as unknown as {
      state: Record<string, string>;
      questions: Record<string, { criteria: object }>;
    };
    expect(request.state.request).toHaveLength(AUTO_PROMPT_MAX_CHARS);
    expect(request.state.accounts).toBe("Accounts.");
    expect(request.state.routing).toBe("Routing.");
    expect(Object.keys(request.questions.model.criteria)).toEqual(["opus", "flash"]);
  });

  it("clamps the effort to the levels the chosen model has", async () => {
    const judge = vi.fn(async (_request: JudgeRequest) => reply({ opus: 0.1, flash: 0.9 }, { medium: 0.9, low: 0.1 }));
    const outcome = await chooseAutoModel({ ...base, choices: [opus, flash] }, { judge });
    expect(outcome).toMatchObject({ kind: "chosen", key: "flash", thinking: "high" });
  });

  it("sets no effort on a model with one fixed level", async () => {
    const judge = vi.fn(async (_request: JudgeRequest) => reply(undefined, { high: 1 }));
    const outcome = await chooseAutoModel({ ...base, choices: [fixed] }, { judge });
    expect(outcome).toMatchObject({ kind: "chosen", key: "fixed" });
    expect(outcome).not.toHaveProperty("thinking");
  });

  it("asks only for the effort when one model is eligible", async () => {
    const judge = vi.fn(async (_request: JudgeRequest) => reply(undefined, { low: 1 }));
    const outcome = await chooseAutoModel({ ...base, choices: [opus] }, { judge });
    expect(Object.keys((judge.mock.calls[0][0] as unknown as { questions: object }).questions)).toEqual(["effort"]);
    expect(outcome).toMatchObject({ kind: "chosen", key: "opus", thinking: "low", probability: 1 });
  });

  it("keeps routing's model when the decision model is unsure", async () => {
    const low = AUTO_MIN_PROBABILITY - 0.05;
    const judge = vi.fn(async (_request: JudgeRequest) =>
      reply({ opus: low, flash: low, other: 1 - 2 * low }, { high: 1 }),
    );
    const outcome = await chooseAutoModel(
      { ...base, choices: [opus, flash, choice("other", [{ provider: "o", id: "o" }], ["high"])] },
      { judge },
    );
    expect(outcome).toMatchObject({ kind: "chosen", key: "other" });
    const unsure = vi.fn(async (_request: JudgeRequest) =>
      reply({ opus: 0.26, flash: 0.25, a: 0.25, b: 0.24 }, { high: 1 }),
    );
    const kept = await chooseAutoModel(
      {
        ...base,
        choices: [
          opus,
          flash,
          choice("a", [{ provider: "a", id: "a" }], ["high"]),
          choice("b", [{ provider: "b", id: "b" }], ["high"]),
        ],
      },
      { judge: unsure },
    );
    expect(kept).toMatchObject({ kind: "kept", reason: "unsure" });
  });

  it("keeps routing's model when the decision model fails", async () => {
    const judge = vi.fn(async (_request: JudgeRequest): Promise<JudgementResult> => {
      throw new JudgementError("not_connected", "no decision model provider is connected");
    });
    expect(await chooseAutoModel({ ...base, choices: [opus, flash] }, { judge })).toEqual({
      kind: "kept",
      reason: "failed",
      detail: "no decision model provider is connected",
    });
  });

  it("keeps routing's model when the answer names an option it was not given", async () => {
    const judge = vi.fn(async (_request: JudgeRequest) => reply({ ghost: 0.9, opus: 0.1 }, { high: 1 }));
    expect(await chooseAutoModel({ ...base, choices: [opus, flash] }, { judge })).toMatchObject({
      kind: "kept",
      reason: "failed",
    });
  });

  it("asks nothing when no model is eligible", async () => {
    const judge = vi.fn(async (_request: JudgeRequest): Promise<JudgementResult> => reply(undefined, { low: 1 }));
    expect(await chooseAutoModel({ ...base, choices: [] }, { judge })).toEqual({ kind: "kept", reason: "no-models" });
    expect(judge).not.toHaveBeenCalled();
  });
});
