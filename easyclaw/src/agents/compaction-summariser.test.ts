import { describe, expect, it } from "vitest";
import {
  planChunks,
  resolvePassBudgetTokens,
  SourceUnitTooLargeError,
  summariseSource,
  summariserCharsPerToken,
} from "./compaction-summariser.js";

type Model = Parameters<typeof summariserCharsPerToken>[0];

const HAIKU = {
  provider: "anthropic",
  id: "claude-haiku-4-5-20251001",
  contextWindow: 200_000,
} as unknown as Model;
const SONNET_5 = {
  provider: "anthropic",
  id: "claude-sonnet-5",
  contextWindow: 1_000_000,
} as unknown as Model;

function recorder(reply = "summary") {
  const calls: { instructions: string; text: string; maxOutputTokens: number }[] = [];
  const call = async (r: {
    instructions: string;
    text: string;
    maxOutputTokens: number;
  }) => {
    calls.push({ instructions: r.instructions, text: r.text, maxOutputTokens: r.maxOutputTokens }); // secret-scan-ok -- token count
    return reply;
  };
  return { calls, call };
}

const signal = new AbortController().signal;

describe("budget", () => {
  it("reserves only instructions, the answer, and framing headroom", () => {
    const budget = resolvePassBudgetTokens({
      model: HAIKU,
      instructionsChars: 4_200, // 1,000 tokens at Haiku's 4.2
      targetTokens: 10_000,
    });
    expect(budget).toBe(200_000 - 1_000 - 10_000 - 1_000);
  });

  it("charges the same instructions differently per tokeniser family", () => {
    const pre = resolvePassBudgetTokens({
      model: HAIKU,
      instructionsChars: 42_000,
      targetTokens: 0,
    });
    const post = resolvePassBudgetTokens({
      model: { ...SONNET_5, contextWindow: 200_000 } as Model,
      instructionsChars: 42_000,
      targetTokens: 0,
    });
    // Sonnet 5 counts the same instructions higher, so less room for source.
    expect(post).toBeLessThan(pre);
  });

  it("never goes negative on a tiny window", () => {
    const budget = resolvePassBudgetTokens({
      model: { ...HAIKU, contextWindow: 100 } as Model,
      instructionsChars: 10_000,
      targetTokens: 10_000,
    });
    expect(budget).toBe(0);
  });
});

describe("planChunks", () => {
  const charsPerToken = 4;

  it("keeps everything in one chunk when it fits", () => {
    const source = ["a".repeat(400), "b".repeat(400)];
    expect(planChunks({ source, charsPerToken, passBudgetTokens: 1_000 })).toHaveLength(1);
  });

  it("divides when it does not, without splitting a unit", () => {
    const source = Array.from({ length: 10 }, () => "x".repeat(400)); // 100 tokens each
    const chunks = planChunks({ source, charsPerToken, passBudgetTokens: 300 });
    expect(chunks.length).toBeGreaterThan(1);
    // Every unit appears exactly once, intact and in order.
    expect(chunks.flat()).toEqual(source);
  });

  it("leaves margin rather than filling a chunk to the last token", () => {
    // 10 units of 100 tokens against a 1,000-token budget. Filled to the brim
    // that is one chunk; with the fill margin it must not be.
    const source = Array.from({ length: 10 }, () => "x".repeat(400));
    const chunks = planChunks({ source, charsPerToken, passBudgetTokens: 1_000 });
    expect(chunks.length).toBeGreaterThan(1);
  });

  it("rejects a single unit that cannot fit any request", () => {
    const source = ["x".repeat(40_000)]; // 10,000 tokens
    expect(() => planChunks({ source, charsPerToken, passBudgetTokens: 5_000 })).toThrow(
      SourceUnitTooLargeError,
    );
  });
});

describe("summariseSource", () => {
  const instructions = "Summarise.";

  it("makes exactly one call when the source fits", async () => {
    const { calls, call } = recorder();
    const result = await summariseSource({
      source: ["hello", "world"],
      model: HAIKU,
      instructions,
      targetTokens: 1_000,
      signal,
      call,
    });
    expect(calls).toHaveLength(1);
    expect(result).toMatchObject({ summary: "summary", passes: 1, chunks: 1 });
  });

  it("chunks, summarises each, then combines into one summary", async () => {
    const { calls, call } = recorder();
    // Far more source than one request can carry.
    const source = Array.from({ length: 200 }, (_, i) => `unit ${i} ${"y".repeat(20_000)}`);
    const result = await summariseSource({
      source,
      model: HAIKU,
      instructions,
      combineInstructions: "Combine.",
      targetTokens: 10_000,
      signal,
      call,
    });
    expect(result.chunks).toBeGreaterThan(1);
    // One call per chunk, plus the combine.
    expect(calls).toHaveLength(result.chunks + 1);
    expect(result.passes).toBe(result.chunks + 1);
    // The last call is the reduce step, and it uses the combine wording.
    expect(calls.at(-1)?.instructions).toBe("Combine.");
    // One summary out, regardless of how many went in.
    expect(result.summary).toBe("summary");
  });

  it("returns a summary that overshot the target rather than failing", async () => {
    const { call } = recorder("z".repeat(40_000));
    const result = await summariseSource({
      source: ["hello"],
      model: HAIKU,
      instructions,
      targetTokens: 100,
      signal,
      call,
    });
    // Compaction must never fail because its own answer came back long.
    expect(result.overTarget).toBe(true);
    expect(result.summary).toHaveLength(40_000);
  });

  it("accepts no token count from the caller", async () => {
    // Same source, same model: the result cannot depend on anything a caller
    // believes about size, because there is nothing to pass.
    const a = recorder();
    const b = recorder();
    const source = Array.from({ length: 60 }, (_, i) => `unit ${i} ${"y".repeat(20_000)}`);
    const first = await summariseSource({
      source,
      model: HAIKU,
      instructions,
      targetTokens: 5_000,
      signal,
      call: a.call,
    });
    const second = await summariseSource({
      source,
      model: HAIKU,
      instructions,
      targetTokens: 5_000,
      signal,
      call: b.call,
    });
    expect(first.chunks).toBe(second.chunks);
    expect(a.calls.length).toBe(b.calls.length);
  });

  it("needs more chunks on the denser tokeniser family", async () => {
    const source = Array.from({ length: 120 }, (_, i) => `unit ${i} ${"y".repeat(20_000)}`);
    const pre = await summariseSource({
      source,
      model: HAIKU,
      instructions,
      targetTokens: 5_000,
      signal,
      call: recorder().call,
    });
    const post = await summariseSource({
      source,
      model: { ...SONNET_5, contextWindow: 200_000 } as Model,
      instructions,
      targetTokens: 5_000,
      signal,
      call: recorder().call,
    });
    expect(post.chunks).toBeGreaterThanOrEqual(pre.chunks);
  });

  it("handles an empty source without calling the provider", async () => {
    const { calls, call } = recorder();
    const result = await summariseSource({
      source: ["", "   "],
      model: HAIKU,
      instructions,
      targetTokens: 100,
      signal,
      call,
    });
    expect(calls).toHaveLength(0);
    expect(result).toMatchObject({ summary: "", passes: 0, chunks: 0 });
  });

  it("fails only when one indivisible unit cannot fit a request", async () => {
    const { call } = recorder();
    await expect(
      summariseSource({
        source: ["x".repeat(4_000_000)],
        model: HAIKU,
        instructions,
        targetTokens: 10_000,
        signal,
        call,
      }),
    ).rejects.toBeInstanceOf(SourceUnitTooLargeError);
  });
});
