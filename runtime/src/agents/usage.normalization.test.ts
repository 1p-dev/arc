import { describe, expect, it } from "vitest";
import {
  derivePromptTokens,
  deriveSessionTotalTokens,
  hasNonzeroUsage,
  normalizeUsage,
} from "./usage.js";

describe("normalizeUsage", () => {
  it("normalizes Anthropic-style snake_case usage", () => {
    const usage = normalizeUsage({
      input_tokens: 1200,
      output_tokens: 340,
      cache_creation_input_tokens: 200,
      cache_read_input_tokens: 50,
      total_tokens: 1790,
    });
    expect(usage).toEqual({
      input: 1200,
      output: 340,
      cacheRead: 50,
      cacheWrite: 200,
      total: 1790,
    });
  });

  it("normalizes OpenAI-style prompt/completion usage", () => {
    const usage = normalizeUsage({
      prompt_tokens: 987,
      completion_tokens: 123,
      total_tokens: 1110,
    });
    expect(usage).toEqual({
      input: 987,
      output: 123,
      cacheRead: undefined,
      cacheWrite: undefined,
      total: 1110,
    });
  });

  it("normalizes OpenAI cached read and write token details", () => {
    const usage = normalizeUsage({
      input_tokens: 1250,
      output_tokens: 75,
      total_tokens: 1325,
      input_tokens_details: {
        cached_tokens: 1000,
        cache_write_tokens: 200,
      },
    });
    expect(usage).toEqual({
      input: 50,
      output: 75,
      cacheRead: 1000,
      cacheWrite: 200,
      total: 1325,
    });
    expect(derivePromptTokens(usage)).toBe(1250);
  });

  it("normalizes OpenAI prompt token details without double-counting the cache", () => {
    const usage = normalizeUsage({
      prompt_tokens: 900,
      completion_tokens: 50,
      prompt_tokens_details: {
        cached_tokens: 700,
      },
    });
    expect(usage).toEqual({
      input: 200,
      output: 50,
      cacheRead: 700,
      cacheWrite: undefined,
      total: undefined,
    });
    expect(derivePromptTokens(usage)).toBe(900);
  });

  it("does not subtract cache buckets from Pi's already-exclusive flat input", () => {
    const usage = normalizeUsage({
      input: 50,
      output: 75,
      cacheRead: 1000,
      cacheWrite: 200,
      total: 1325,
    });
    expect(usage).toEqual({
      input: 50,
      output: 75,
      cacheRead: 1000,
      cacheWrite: 200,
      total: 1325,
    });
    expect(derivePromptTokens(usage)).toBe(1250);
  });

  it("returns undefined for empty usage objects", () => {
    expect(normalizeUsage({})).toBeUndefined();
  });

  it("guards against empty/zero usage overwrites", () => {
    expect(hasNonzeroUsage(undefined)).toBe(false);
    expect(hasNonzeroUsage(null)).toBe(false);
    expect(hasNonzeroUsage({})).toBe(false);
    expect(hasNonzeroUsage({ input: 0, output: 0 })).toBe(false);
    expect(hasNonzeroUsage({ input: 1 })).toBe(true);
    expect(hasNonzeroUsage({ total: 1 })).toBe(true);
  });

  it("does not clamp derived session total tokens to the context window", () => {
    expect(
      deriveSessionTotalTokens({
        usage: {
          input: 27,
          cacheRead: 2_400_000,
          cacheWrite: 0,
          total: 2_402_300,
        },
        contextTokens: 200_000,
      }),
    ).toBe(2_400_027);
  });

  it("uses prompt tokens when within context window", () => {
    expect(
      deriveSessionTotalTokens({
        usage: {
          input: 1_200,
          cacheRead: 300,
          cacheWrite: 50,
          total: 2_000,
        },
        contextTokens: 200_000,
      }),
    ).toBe(1_550);
  });

  it("prefers explicit prompt token overrides", () => {
    expect(
      deriveSessionTotalTokens({
        usage: {
          input: 1_200,
          cacheRead: 300,
          cacheWrite: 50,
          total: 9_999,
        },
        promptTokens: 65_000,
        contextTokens: 200_000,
      }),
    ).toBe(65_000);
  });
});
