import { describe, expect, it, vi } from "vitest";
import type { JudgementResult } from "../../canon/judgement-contract.js";
import type { judge as judgeFn } from "../../judge/service.js";
import { JudgementError } from "../../judge/types.js";
import type { AutoModelChoice } from "./candidates.js";
import { AUTO_MIN_PROBABILITY, AUTO_PROMPT_MAX_CHARS, type AutoWorkChoice, chooseAutoModel } from "./choose.js";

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

/** A reply with the platform answer beside the others. */
function withPlatform(result: JudgementResult, platform: Record<string, number>): JudgementResult {
  const top = Object.entries(platform).toSorted((a, b) => b[1] - a[1])[0][0];
  return {
    ...result,
    answers: { ...result.answers, platform: { type: "choice", choice: top, probabilities: platform, confidence: 0.8 } },
  };
}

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
      effort: { level: "high", baseline: "low", change: "raised" },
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

  it("raises the effort along the levels the chosen model has", async () => {
    const judge = vi.fn(async (_request: JudgeRequest) => reply({ opus: 0.1, flash: 0.9 }, { max: 0.9, low: 0.1 }));
    const outcome = await chooseAutoModel({ ...base, choices: [opus, flash] }, { judge });
    expect(outcome).toMatchObject({ kind: "chosen", key: "flash", thinking: "high", effort: { change: "raised" } });
  });

  it("writes no level for ordinary work: routing's level stands", async () => {
    const judge = vi.fn(async (_request: JudgeRequest) => reply({ opus: 0.9, flash: 0.1 }, { medium: 0.9, low: 0.1 }));
    const outcome = await chooseAutoModel(
      { ...base, choices: [opus, flash], routeThinking: { "anthropic/claude-opus-5-5": "high" } },
      { judge },
    );
    expect(outcome).toMatchObject({
      kind: "chosen",
      key: "opus",
      effort: { level: "high", baseline: "high", change: "kept" },
    });
    expect(outcome).not.toHaveProperty("thinking");
  });

  it("lowers routing's level for a clearly basic request, and only then", async () => {
    const routeThinking = { "anthropic/claude-opus-5-5": "high" as const };
    const basic = vi.fn(async (_request: JudgeRequest) => reply({ opus: 0.9, flash: 0.1 }, { low: 0.9, medium: 0.1 }));
    expect(await chooseAutoModel({ ...base, choices: [opus, flash], routeThinking }, { judge: basic })).toMatchObject({
      thinking: "low",
      effort: { baseline: "high", change: "lowered" },
    });
    const maybe = vi.fn(async (_request: JudgeRequest) => reply({ opus: 0.9, flash: 0.1 }, { low: 0.5, medium: 0.5 }));
    const kept = await chooseAutoModel({ ...base, choices: [opus, flash], routeThinking }, { judge: maybe });
    expect(kept).toMatchObject({ effort: { change: "kept" } });
    expect(kept).not.toHaveProperty("thinking");
  });

  it("raises routing's level for complex work, read through the defaults when no entry carries one", async () => {
    const judge = vi.fn(async (_request: JudgeRequest) => reply({ opus: 0.9, flash: 0.1 }, { high: 0.8, max: 0.2 }));
    const effortBaseline = vi.fn(
      (_provider: string, _model: string, entry: string | undefined) => (entry ?? "medium") as "medium",
    );
    const outcome = await chooseAutoModel({ ...base, choices: [opus, flash], effortBaseline }, { judge });
    expect(effortBaseline).toHaveBeenCalledWith("anthropic", "claude-opus-5-5", undefined);
    expect(outcome).toMatchObject({ thinking: "high", effort: { baseline: "medium", change: "raised" } });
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
    expect(Object.keys((judge.mock.calls[0][0] as unknown as { questions: object }).questions)).toEqual([
      "effort",
      "platform",
    ]);
    // Opus's own default here is already low, so a basic request leaves it.
    expect(outcome).toMatchObject({ kind: "chosen", key: "opus", probability: 1, effort: { change: "kept" } });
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

  it("runs a simple question about the platform at medium or above, even when its effort answer is low", async () => {
    const judge = vi.fn(async (_request: JudgeRequest) =>
      withPlatform(reply({ opus: 0.9, flash: 0.1 }, { low: 1 }), { none: 0.05, simple: 0.9, complex: 0.05 }),
    );
    const outcome = await chooseAutoModel(
      { ...base, prompt: "Can Arc send email?", choices: [opus, flash] },
      { judge },
    );
    const questions = (judge.mock.calls[0][0] as unknown as { questions: Record<string, { criteria: object }> })
      .questions;
    expect(Object.keys(questions.platform.criteria)).toEqual(["none", "simple", "complex"]);
    // Opus's default here is low: the platform floor raises it.
    expect(outcome).toMatchObject({
      kind: "chosen",
      key: "opus",
      thinking: "medium",
      effort: { level: "medium", baseline: "low", change: "raised" },
    });
  });

  it("does not lower routing's level below medium for a simple platform question", async () => {
    const judge = vi.fn(async (_request: JudgeRequest) =>
      withPlatform(reply({ opus: 0.9, flash: 0.1 }, { low: 1 }), { simple: 1 }),
    );
    const outcome = await chooseAutoModel(
      {
        ...base,
        prompt: "Do we have a calendar tool?",
        choices: [opus, flash],
        routeThinking: { "anthropic/claude-opus-5-5": "high" },
      },
      { judge },
    );
    expect(outcome).toMatchObject({ thinking: "medium", effort: { level: "medium", change: "lowered" } });
  });

  it("runs a complicated question about the platform at high", async () => {
    const judge = vi.fn(async (_request: JudgeRequest) =>
      withPlatform(reply({ opus: 0.9, flash: 0.1 }, { medium: 0.8, low: 0.2 }), {
        none: 0.1,
        simple: 0.2,
        complex: 0.7,
      }),
    );
    const outcome = await chooseAutoModel(
      {
        ...base,
        prompt: "How do Auto, the routing rules and the agents' own models decide which model a teammate runs on?",
        choices: [opus, flash],
      },
      { judge },
    );
    expect(outcome).toMatchObject({
      kind: "chosen",
      key: "opus",
      thinking: "high",
      effort: { level: "high", baseline: "low", change: "raised" },
    });
  });

  it("leaves other basic requests low", async () => {
    const judge = vi.fn(async (_request: JudgeRequest) =>
      withPlatform(reply({ opus: 0.9, flash: 0.1 }, { low: 1 }), { none: 0.95, simple: 0.05 }),
    );
    const outcome = await chooseAutoModel(
      {
        ...base,
        prompt: "Translate 'good morning' into Maltese.",
        choices: [opus, flash],
        routeThinking: { "anthropic/claude-opus-5-5": "high" },
      },
      { judge },
    );
    expect(outcome).toMatchObject({ thinking: "low", effort: { change: "lowered" } });
  });

  it("asks nothing when no model is eligible", async () => {
    const judge = vi.fn(async (_request: JudgeRequest): Promise<JudgementResult> => reply(undefined, { low: 1 }));
    expect(await chooseAutoModel({ ...base, choices: [] }, { judge })).toEqual({ kind: "kept", reason: "no-models" });
    expect(judge).not.toHaveBeenCalled();
  });
});

/** A reply with a work answer beside the model and effort ones. */
function replyWithWork(
  model: Record<string, number> | undefined,
  effort: Record<string, number>,
  work: Record<string, number>,
): JudgementResult {
  const base = reply(model, effort);
  const top = Object.entries(work).toSorted((a, b) => b[1] - a[1])[0][0];
  return {
    ...base,
    answers: { ...base.answers, work: { type: "choice", choice: top, probabilities: work, confidence: 0.8 } },
  };
}

const sonnet = choice(
  "sonnet",
  [{ provider: "anthropic", id: "claude-sonnet-5-5", kind: "subscription" }],
  ["low", "medium", "high"],
);
const codingPin: AutoWorkChoice = {
  scope: "coding",
  ruleId: "code",
  serve: {
    pin: {
      provider: "openai-codex",
      model: "gpt-6-sol",
      effort: { levels: ["low", "medium", "high"], native: "medium", default: "medium" },
    },
  },
};

describe("chooseAutoModel, with the operator's note and routes for kinds of work", () => {
  it("says the operator's note in every question", async () => {
    const judge = vi.fn(async (_request: JudgeRequest) =>
      replyWithWork({ opus: 0.9, flash: 0.1 }, { high: 1 }, { coding: 0.2, none: 0.8 }),
    );
    await chooseAutoModel(
      { ...base, choices: [opus, flash], note: "Prefer Claude", workRoutes: [codingPin] },
      { judge },
    );
    const questions = (judge.mock.calls[0][0] as unknown as { questions: Record<string, { instructions: string }> })
      .questions;
    for (const id of ["model", "effort", "work"]) {
      expect(questions[id].instructions).toContain('"Prefer Claude"');
    }
  });

  it("asks which routed kind of work the request is, with none as an option", async () => {
    const judge = vi.fn(async (_request: JudgeRequest) =>
      replyWithWork({ opus: 0.9, flash: 0.1 }, { high: 1 }, { coding: 0.1, none: 0.9 }),
    );
    const outcome = await chooseAutoModel({ ...base, choices: [opus, flash], workRoutes: [codingPin] }, { judge });
    const questions = (judge.mock.calls[0][0] as unknown as { questions: Record<string, { criteria: object }> })
      .questions;
    expect(Object.keys(questions.work.criteria)).toEqual(["coding", "none"]);
    // None: chosen among the chat's own models, as before.
    expect(outcome).toMatchObject({ kind: "chosen", key: "opus" });
    expect(outcome).not.toHaveProperty("route");
  });

  it("pins the route's own model when the request clearly is that work, at the effort clamped to it", async () => {
    const judge = vi.fn(async (_request: JudgeRequest) =>
      replyWithWork({ opus: 0.9, flash: 0.1 }, { max: 1 }, { coding: 0.85, none: 0.15 }),
    );
    const outcome = await chooseAutoModel({ ...base, choices: [opus, flash], workRoutes: [codingPin] }, { judge });
    expect(outcome).toMatchObject({
      kind: "chosen",
      provider: "openai-codex",
      model: "gpt-6-sol",
      thinking: "high",
      probability: 0.85,
      route: { scope: "coding", ruleId: "code" },
    });
  });

  it("writes the route entry's level for a model whose ladder the catalogue does not give", async () => {
    const judge = vi.fn(async (_request: JudgeRequest) =>
      replyWithWork({ opus: 0.9, flash: 0.1 }, { low: 1 }, { coding: 0.9, none: 0.1 }),
    );
    const withLevel: AutoWorkChoice = {
      ...codingPin,
      serve: { pin: { provider: "openai-codex", model: "gpt-6-sol", thinking: "medium" } },
    };
    const outcome = await chooseAutoModel({ ...base, choices: [opus, flash], workRoutes: [withLevel] }, { judge });
    expect(outcome).toMatchObject({ kind: "chosen", model: "gpt-6-sol", thinking: "medium" });
  });

  it("writes the work route's own level when the chat's route would run the model at another", async () => {
    const judge = vi.fn(async (_request: JudgeRequest) =>
      replyWithWork({ opus: 0.9, flash: 0.1 }, { medium: 1 }, { coding: 0.9, none: 0.1 }),
    );
    const pinHigh: AutoWorkChoice = {
      ...codingPin,
      serve: {
        pin: {
          provider: "openai-codex",
          model: "gpt-6-sol",
          thinking: "high",
          effort: { levels: ["low", "medium", "high"], native: "medium", default: "medium" },
        },
      },
    };
    const outcome = await chooseAutoModel({ ...base, choices: [opus, flash], workRoutes: [pinHigh] }, { judge });
    expect(outcome).toMatchObject({
      model: "gpt-6-sol",
      thinking: "high",
      effort: { baseline: "high", change: "kept" },
    });
  });

  it("treats a kind below as-likely-as-not as no match", async () => {
    const judge = vi.fn(async (_request: JudgeRequest) =>
      replyWithWork({ opus: 0.2, flash: 0.8 }, { low: 1 }, { coding: 0.45, none: 0.4, reasoning: 0.15 }),
    );
    const outcome = await chooseAutoModel({ ...base, choices: [opus, flash], workRoutes: [codingPin] }, { judge });
    expect(outcome).toMatchObject({ kind: "chosen", key: "flash" });
    expect(outcome).not.toHaveProperty("route");
  });

  it("chooses among an Auto pick route's own models, asking about them beside the chat's", async () => {
    const judge = vi.fn(async (_request: JudgeRequest) =>
      replyWithWork({ flash: 0.5, opus: 0.2, sonnet: 0.3 }, { high: 1 }, { coding: 0.9, none: 0.1 }),
    );
    const autoCoding: AutoWorkChoice = { scope: "coding", ruleId: "code", serve: { among: [opus, sonnet] } };
    const outcome = await chooseAutoModel({ ...base, choices: [opus, flash], workRoutes: [autoCoding] }, { judge });
    const questions = (judge.mock.calls[0][0] as unknown as { questions: Record<string, { criteria: object }> })
      .questions;
    expect(Object.keys(questions.model.criteria)).toEqual(["opus", "flash", "sonnet"]);
    // Flash led overall but is not the route's: within the route, Sonnet leads (0.3 of 0.5).
    expect(outcome).toMatchObject({ kind: "chosen", key: "sonnet", route: { scope: "coding", ruleId: "code" } });
    expect((outcome as { probability: number }).probability).toBeCloseTo(0.6);
    // One step: the route's own pick is read from the same answer, with no second question.
    expect(judge).toHaveBeenCalledTimes(1);
  });

  it("falls through to Auto's own choice when the route for the work has no model to serve", async () => {
    // The decision model names coding, but the coding route has no model the rule lets run: it is not offered.
    const judge = vi.fn(async (_request: JudgeRequest) =>
      replyWithWork({ opus: 0.8, flash: 0.2 }, { high: 1 }, { coding: 0.9, none: 0.1 }),
    );
    const empty: AutoWorkChoice = { scope: "coding", ruleId: "code", serve: { among: [] } };
    const outcome = await chooseAutoModel({ ...base, choices: [opus, flash], workRoutes: [empty] }, { judge });
    const questions = (judge.mock.calls[0][0] as unknown as { questions: Record<string, unknown> }).questions;
    expect(questions).not.toHaveProperty("work");
    expect(outcome).toMatchObject({ kind: "chosen", key: "opus" });
    expect(outcome).not.toHaveProperty("route");
  });
});
