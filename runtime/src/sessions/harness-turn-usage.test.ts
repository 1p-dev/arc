import { describe, expect, it } from "vitest";
import { harnessTurnUsageFromPromptResult } from "./harness-turn-usage.js";

/**
 * Antigravity CLI reports its turn's usage in its `session/prompt` answer, since Arc's endpoint never sees its calls.
 * The report becomes the turn's usage with nothing counted twice: thoughts and cache reads go in once, wherever the
 * report's own total says they already are.
 */
describe("a harness's own usage report", () => {
  it("maps the report seen on agy 1.5.18, thoughts already inside the output", () => {
    // total 10179 = input 10146 + output 33: the 28 thought tokens are inside the 33.
    expect(
      harnessTurnUsageFromPromptResult({
        inputTokens: 10_146,
        outputTokens: 33,
        thoughtTokens: 28,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        totalTokens: 10_179,
      }),
    ).toEqual({ calls: 1, input: 10_146, output: 33, cacheRead: 0, cacheWrite: 0, costUsd: 0 });
  });

  it("adds thoughts to the output only when the total counts them apart", () => {
    expect(
      harnessTurnUsageFromPromptResult({ inputTokens: 100, outputTokens: 5, thoughtTokens: 28, totalTokens: 133 }),
    ).toMatchObject({ input: 100, output: 33 });
    // No total to say: the output is taken as it is, never with thoughts added on a guess.
    expect(harnessTurnUsageFromPromptResult({ inputTokens: 100, outputTokens: 5, thoughtTokens: 28 })).toMatchObject({
      output: 5,
    });
  });

  it("counts cache reads once: out of the input, unless the total counts them apart", () => {
    // Inside the prompt (Gemini's way): total = input + output.
    expect(
      harnessTurnUsageFromPromptResult({
        inputTokens: 10_000,
        outputTokens: 50,
        cachedReadTokens: 8_000,
        totalTokens: 10_050,
      }),
    ).toMatchObject({ input: 2_000, output: 50, cacheRead: 8_000 });
    // Apart: total = input + output + cache read.
    expect(
      harnessTurnUsageFromPromptResult({
        inputTokens: 2_000,
        outputTokens: 50,
        cachedReadTokens: 8_000,
        totalTokens: 10_050,
      }),
    ).toMatchObject({ input: 2_000, output: 50, cacheRead: 8_000 });
    // More cache reads than input never goes below zero.
    expect(harnessTurnUsageFromPromptResult({ inputTokens: 10, outputTokens: 1, cachedReadTokens: 50 })).toMatchObject({
      input: 0,
      cacheRead: 50,
    });
  });

  it.each([
    ["no usage field", undefined],
    ["null", null],
    ["an array", [1, 2]],
    ["text", "10146"],
    ["no input or output", { totalTokens: 10 }],
    ["counts that are not numbers", { inputTokens: "10", outputTokens: "2" }],
    ["all zero", { inputTokens: 0, outputTokens: 0, totalTokens: 0 }],
  ])("is none for %s", (_what, raw) => {
    expect(harnessTurnUsageFromPromptResult(raw)).toBeUndefined();
  });

  it("drops negative and unknown fields", () => {
    expect(
      harnessTurnUsageFromPromptResult({ inputTokens: 7, outputTokens: -3, cachedReadTokens: -1, extra: 99 }),
    ).toEqual({ calls: 1, input: 7, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 });
  });
});
