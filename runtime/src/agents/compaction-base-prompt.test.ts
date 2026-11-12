import { describe, expect, it, vi } from "vitest";
import { basePromptTokensOn, isMeasuredBasePrompt, readSessionBasePrompt } from "./compaction-base-prompt.js";

function reply(usage: { input?: number; cacheRead?: number; cacheWrite?: number } | undefined, model = "model-a") {
  return { type: "message", message: { role: "assistant", provider: "test", model, usage } };
}
const user = { type: "message", message: { role: "user" } };
const compaction = { type: "compaction" };

describe("readSessionBasePrompt", () => {
  it("takes the recorded base and does not read the transcript", () => {
    const readBranch = vi.fn(() => []);
    const recorded = { tokens: 41_000, provider: "test", model: "model-a" };

    expect(readSessionBasePrompt({ recorded, readBranch })).toEqual({ state: "measured", base: recorded });
    expect(readBranch).not.toHaveBeenCalled();
  });

  it("finds the provider's count of the first request on the transcript: input, cache read and cache write", () => {
    const branch = [user, reply({ input: 1_200, cacheRead: 0, cacheWrite: 38_000 }), user, reply({ input: 90_000 })];

    expect(readSessionBasePrompt({ recorded: undefined, readBranch: () => branch })).toEqual({
      state: "measured",
      base: { tokens: 39_200, provider: "test", model: "model-a" },
    });
  });

  it("still finds it after a compaction, which the append-only transcript records after it", () => {
    const branch = [user, reply({ input: 30_000 }), compaction, user, reply({ input: 45_000 })];

    expect(readSessionBasePrompt({ recorded: undefined, readBranch: () => branch })).toMatchObject({
      state: "measured",
      base: { tokens: 30_000 },
    });
  });

  it("passes over a reply that counted nothing, such as an error", () => {
    const branch = [user, reply({ input: 0, cacheRead: 0, cacheWrite: 0 }), reply(undefined), reply({ input: 31_000 })];

    expect(readSessionBasePrompt({ recorded: undefined, readBranch: () => branch })).toMatchObject({
      state: "measured",
      base: { tokens: 31_000 },
    });
  });

  it("waits for the first reply when no request is measured yet", () => {
    expect(readSessionBasePrompt({ recorded: undefined, readBranch: () => [user] })).toEqual({
      state: "awaiting_first_reply",
    });
    expect(readSessionBasePrompt({ recorded: undefined, readBranch: () => [] })).toEqual({
      state: "awaiting_first_reply",
    });
  });

  it("is unmeasured when a compaction precedes every measured reply: the first request was never counted", () => {
    const branch = [user, compaction, reply({ input: 50_000 })];

    expect(readSessionBasePrompt({ recorded: undefined, readBranch: () => branch })).toEqual({ state: "unmeasured" });
  });

  it.each([
    { tokens: 0, provider: "test", model: "model-a" },
    { tokens: 1.5, provider: "test", model: "model-a" },
    { tokens: 40_000, provider: "", model: "model-a" },
    { tokens: 40_000, provider: "test" },
    "40000",
  ])("does not trust a malformed record %j, and reads the transcript instead", (recorded) => {
    expect(isMeasuredBasePrompt(recorded)).toBe(false);
    expect(readSessionBasePrompt({ recorded, readBranch: () => [reply({ input: 33_000 })] })).toMatchObject({
      state: "measured",
      base: { tokens: 33_000 },
    });
  });
});

describe("basePromptTokensOn", () => {
  const ratios: Record<string, number> = { "model-a": 4, "model-b": 2 };
  const charsPerToken = (model: { provider: string; id: string }) => ratios[model.id] ?? 0;
  const base = { tokens: 30_000, provider: "test", model: "model-a" };

  it("is the recorded count on a model of the same tokeniser", () => {
    expect(basePromptTokensOn(base, { provider: "test", id: "model-a" }, charsPerToken)).toBe(30_000);
  });

  it("is carried into another tokeniser by the two families' characters per token", () => {
    expect(basePromptTokensOn(base, { provider: "test", id: "model-b" }, charsPerToken)).toBe(60_000);
  });

  it("is the recorded count when either ratio is unknown", () => {
    expect(basePromptTokensOn(base, { provider: "test", id: "model-c" }, charsPerToken)).toBe(30_000);
  });
});
