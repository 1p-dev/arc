import { describe, expect, it } from "vitest";
import {
  normalizeUsage,
  hasNonzeroUsage,
  derivePromptTokens,
  deriveLastCallOutputTokens,
  deriveSessionTotalTokens,
  deriveSessionTokenUsageSnapshot,
} from "./usage.js";

describe("normalizeUsage", () => {
  it("normalizes cache fields from provider response", () => {
    const usage = normalizeUsage({
      input: 1000,
      output: 500,
      cacheRead: 2000,
      cacheWrite: 300,
    });
    expect(usage).toEqual({
      input: 1000,
      output: 500,
      cacheRead: 2000,
      cacheWrite: 300,
      total: undefined,
    });
  });

  it("normalizes cache fields from alternate naming", () => {
    const usage = normalizeUsage({
      input_tokens: 1000,
      output_tokens: 500,
      cache_read_input_tokens: 2000,
      cache_creation_input_tokens: 300,
    });
    expect(usage).toEqual({
      input: 1000,
      output: 500,
      cacheRead: 2000,
      cacheWrite: 300,
      total: undefined,
    });
  });

  it("handles cache_read and cache_write naming variants", () => {
    const usage = normalizeUsage({
      input: 1000,
      cache_read: 1500,
      cache_write: 200,
    });
    expect(usage).toEqual({
      input: 1000,
      output: undefined,
      cacheRead: 1500,
      cacheWrite: 200,
      total: undefined,
    });
  });

  it("handles Moonshot/Kimi cached_tokens field", () => {
    // Moonshot v1 returns cached_tokens instead of cache_read_input_tokens
    const usage = normalizeUsage({
      prompt_tokens: 30,
      completion_tokens: 9,
      total_tokens: 39,
      cached_tokens: 19,
    });
    expect(usage).toEqual({
      input: 30,
      output: 9,
      cacheRead: 19,
      cacheWrite: undefined,
      total: 39,
    });
  });

  it("handles Kimi K2 prompt_tokens_details.cached_tokens field", () => {
    // Kimi K2 reports an inclusive prompt total; normalisation separates the cached prefix.
    const usage = normalizeUsage({
      prompt_tokens: 1113,
      completion_tokens: 5,
      total_tokens: 1118,
      prompt_tokens_details: { cached_tokens: 1024 },
    });
    expect(usage).toEqual({
      input: 89,
      output: 5,
      cacheRead: 1024,
      cacheWrite: undefined,
      total: 1118,
    });
  });

  it("clamps negative input to zero (pre-subtracted cached_tokens > prompt_tokens)", () => {
    // pi-ai OpenAI-format providers subtract cached_tokens from prompt_tokens
    // upstream.  When cached_tokens exceeds prompt_tokens the result is negative.
    const usage = normalizeUsage({
      input: -4900,
      output: 200,
      cacheRead: 5000,
    });
    expect(usage).toEqual({
      input: 0,
      output: 200,
      cacheRead: 5000,
      cacheWrite: undefined,
      total: undefined,
    });
  });

  it("clamps negative prompt_tokens alias to zero", () => {
    const usage = normalizeUsage({
      prompt_tokens: -12,
      completion_tokens: 4,
    });
    expect(usage).toEqual({
      input: 0,
      output: 4,
      cacheRead: undefined,
      cacheWrite: undefined,
      total: undefined,
    });
  });

  it("returns undefined when no valid fields are provided", () => {
    const usage = normalizeUsage(null);
    expect(usage).toBeUndefined();
  });

  it("handles undefined input", () => {
    const usage = normalizeUsage(undefined);
    expect(usage).toBeUndefined();
  });
});

describe("hasNonzeroUsage", () => {
  it("returns true when cache read is nonzero", () => {
    const usage = { cacheRead: 100 };
    expect(hasNonzeroUsage(usage)).toBe(true);
  });

  it("returns true when cache write is nonzero", () => {
    const usage = { cacheWrite: 50 };
    expect(hasNonzeroUsage(usage)).toBe(true);
  });

  it("returns true when both cache fields are nonzero", () => {
    const usage = { cacheRead: 100, cacheWrite: 50 };
    expect(hasNonzeroUsage(usage)).toBe(true);
  });

  it("returns false when cache fields are zero", () => {
    const usage = { cacheRead: 0, cacheWrite: 0 };
    expect(hasNonzeroUsage(usage)).toBe(false);
  });

  it("returns false for undefined usage", () => {
    expect(hasNonzeroUsage(undefined)).toBe(false);
  });
});

describe("derivePromptTokens", () => {
  it("includes cache tokens in prompt total", () => {
    const usage = {
      input: 1000,
      cacheRead: 500,
      cacheWrite: 200,
    };
    const promptTokens = derivePromptTokens(usage);
    expect(promptTokens).toBe(1700); // 1000 + 500 + 200
  });

  it("handles missing cache fields", () => {
    const usage = {
      input: 1000,
    };
    const promptTokens = derivePromptTokens(usage);
    expect(promptTokens).toBe(1000);
  });

  it("returns undefined for empty usage", () => {
    const promptTokens = derivePromptTokens({});
    expect(promptTokens).toBeUndefined();
  });

  it("ignores negative cache counters and saturates oversized totals", () => {
    expect(derivePromptTokens({ input: 100, cacheRead: -50 })).toBe(100);
    expect(derivePromptTokens({ input: Number.MAX_VALUE, cacheRead: Number.MAX_VALUE })).toBe(Number.MAX_SAFE_INTEGER);
  });
});

describe("deriveLastCallOutputTokens", () => {
  it("normalises the final call without using accumulated run output", () => {
    expect(deriveLastCallOutputTokens({ output: 750.9 })).toBe(750);
    expect(deriveLastCallOutputTokens({ output: 0 })).toBe(0);
    expect(deriveLastCallOutputTokens({ output: -1 })).toBeUndefined();
    expect(deriveLastCallOutputTokens({})).toBeUndefined();
    expect(deriveLastCallOutputTokens(undefined)).toBeUndefined();
  });
});

describe("deriveSessionTokenUsageSnapshot", () => {
  it("remembers that the account which produced the snapshot was on a plan", () => {
    const usage = { input: 1_000, output: 200 };
    const lastCallUsage = { input: 1_000, output: 200 };
    const onPlan = deriveSessionTokenUsageSnapshot({
      usage,
      lastCallUsage,
      measuredOn: { provider: "player-one-fixture-l5-plan", model: "plan-priced", accountPlan: true },
    });
    expect(onPlan).toMatchObject({ usageModelProvider: "player-one-fixture-l5-plan", usageAccountPlan: true });

    for (const accountPlan of [false, undefined]) {
      const perToken = deriveSessionTokenUsageSnapshot({
        usage,
        lastCallUsage,
        measuredOn: { provider: "player-one-fixture-l5-plan", model: "plan-priced", accountPlan },
      });
      expect(perToken?.usageAccountPlan).toBeUndefined();
    }
  });

  it("ignores an all-zero synthetic completion instead of replacing provider usage", () => {
    expect(
      deriveSessionTokenUsageSnapshot({
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        lastCallUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }),
    ).toBeUndefined();
  });

  it("ignores a trailing all-zero synthetic error even after accumulated multi-call usage (T-1211)", () => {
    // Repro of the 11.5M poisoned session row: ~50 tool-loop calls accumulated
    // 11.3M cacheRead, then the run died on an account-removed synthetic error
    // with all-zero usage. Falling back to accumulated `usage` wrote 11.3M into
    // SessionEntry.cacheRead with totalTokensFresh=false.
    expect(
      deriveSessionTokenUsageSnapshot({
        usage: { input: 250, output: 449_485, cacheRead: 11_317_345, cacheWrite: 231_134 },
        lastCallUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      }),
    ).toBeUndefined();
  });

  it("keeps a real completion that has non-zero prompt usage and zero output tokens", () => {
    expect(
      deriveSessionTokenUsageSnapshot({
        usage: { input: 100, output: 0, cacheRead: 500, cacheWrite: 0 },
        lastCallUsage: { input: 100, output: 0, cacheRead: 500, cacheWrite: 0 },
      }),
    ).toMatchObject({
      inputTokens: 100,
      outputTokens: 0,
      lastCallOutputTokens: 0,
      totalTokens: 600,
      totalTokensFresh: true,
      cacheRead: 500,
      cacheWrite: 0,
    });
  });

  it("uses accumulated prompt buckets when final-call telemetry is output-only", () => {
    expect(
      deriveSessionTokenUsageSnapshot({
        usage: { input: 5_000, output: 900, cacheRead: 100_000, cacheWrite: 2_000 },
        lastCallUsage: { output: 250 },
      }),
    ).toEqual({
      inputTokens: 5_000,
      outputTokens: 900,
      lastCallOutputTokens: 250,
      totalTokens: undefined,
      totalTokensFresh: false,
      cacheRead: 100_000,
      cacheWrite: 2_000,
    });
  });

  it("blocks admission when completion-only telemetry has no prompt bound", () => {
    expect(deriveSessionTokenUsageSnapshot({ lastCallUsage: { output: 250 } })).toMatchObject({
      inputTokens: Number.MAX_SAFE_INTEGER,
      outputTokens: 250,
      lastCallOutputTokens: 250,
      totalTokensFresh: false,
    });
  });

  it("blocks admission when a known prompt has no valid completion bound", () => {
    expect(
      deriveSessionTokenUsageSnapshot({
        usage: { input: 100, output: -1 },
        lastCallUsage: { input: 100, output: -1 },
      }),
    ).toEqual({
      inputTokens: Number.MAX_SAFE_INTEGER,
      outputTokens: undefined,
      lastCallOutputTokens: undefined,
      totalTokens: undefined,
      totalTokensFresh: false,
      cacheRead: undefined,
      cacheWrite: undefined,
    });
    expect(deriveSessionTokenUsageSnapshot({ promptTokens: 100 })).toMatchObject({
      inputTokens: Number.MAX_SAFE_INTEGER,
      totalTokensFresh: false,
    });
  });

  it("blocks admission when a present final call has invalid completion telemetry", () => {
    expect(
      deriveSessionTokenUsageSnapshot({
        usage: { input: 5_000, output: 900 },
        lastCallUsage: { input: 4_000, output: -1 },
      }),
    ).toMatchObject({
      inputTokens: Number.MAX_SAFE_INTEGER,
      outputTokens: 900,
      lastCallOutputTokens: undefined,
      totalTokens: undefined,
      totalTokensFresh: false,
    });
  });

  it("uses complete aggregate output when no final-call record exists", () => {
    expect(
      deriveSessionTokenUsageSnapshot({
        usage: { input: 5_000, output: 900 },
        promptTokens: 4_000,
      }),
    ).toMatchObject({
      inputTokens: 5_000,
      outputTokens: 900,
      lastCallOutputTokens: undefined,
      totalTokens: 4_000,
      totalTokensFresh: true,
    });
  });
});

describe("current context size = final sub-call only (gauge fix)", () => {
  // The llm_output hook used to derive `lastTurnPromptTokens` from the
  // per-turn SUMMED usage. The runner emits the FINAL sub-call's usage as
  // `lastCallPromptTokens` = derivePromptTokens(normalizeUsage(lastAssistant.usage)).
  // This locks that the final-call figure is the true ~357k context, while the
  // summed figure (~1.07M) is what falsely tripped the gauge to 100% on a 1M
  // window. Numbers are the live tenant-1a2b3c4e session.
  const subCalls = [
    { input: 2, cacheRead: 0, cacheWrite: 354_979 },
    { input: 2, cacheRead: 354_979, cacheWrite: 1_344 },
    { input: 2, cacheRead: 356_323, cacheWrite: 750 },
  ];

  it("uses ONLY the final sub-call, not the per-turn sum", () => {
    const lastCall = subCalls[subCalls.length - 1];
    expect(derivePromptTokens(normalizeUsage(lastCall))).toBe(357_075);

    const summed = subCalls.reduce(
      (acc, c) => ({
        input: acc.input + c.input,
        cacheRead: acc.cacheRead + c.cacheRead,
        cacheWrite: acc.cacheWrite + c.cacheWrite,
      }),
      { input: 0, cacheRead: 0, cacheWrite: 0 },
    );
    // The old (wrong) summed figure exceeds a 1M window -> what pinned the gauge.
    expect(derivePromptTokens(normalizeUsage(summed))).toBe(1_068_381);
  });

  it("derives the final-call figure from raw snake_case provider usage", () => {
    expect(
      derivePromptTokens(
        normalizeUsage({
          input_tokens: 2,
          cache_read_input_tokens: 356_323,
          cache_creation_input_tokens: 750,
        }),
      ),
    ).toBe(357_075);
  });
});

describe("deriveSessionTotalTokens", () => {
  it("includes cache tokens in total calculation", () => {
    const totalTokens = deriveSessionTotalTokens({
      usage: {
        input: 1000,
        cacheRead: 500,
        cacheWrite: 200,
      },
      contextTokens: 4000,
    });
    expect(totalTokens).toBe(1700); // 1000 + 500 + 200
  });

  it("prefers promptTokens override over derived total", () => {
    const totalTokens = deriveSessionTotalTokens({
      usage: {
        input: 1000,
        cacheRead: 500,
        cacheWrite: 200,
      },
      contextTokens: 4000,
      promptTokens: 2500, // Override
    });
    expect(totalTokens).toBe(2500);
  });
});
