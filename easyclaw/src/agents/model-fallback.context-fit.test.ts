import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetLogger, setLoggerOverride } from "../logging/logger.js";
import { MODEL_CONTEXT_TOKEN_CACHE } from "./context-cache.js";
import { FailoverError } from "./failover-error.js";
import { runWithModelFallback } from "./model-fallback.js";
import { makeModelFallbackCfg } from "./test-helpers/model-fallback-config-fixture.js";

// Fixture chain: primary openai/gpt-4.1-mini -> fallback anthropic/claude-haiku-3-5.
const FALLBACK_MODEL = "claude-haiku-3-5";

function rateLimit(provider: string, model: string): FailoverError {
  return new FailoverError(`rate limited ${provider}/${model}`, {
    reason: "rate_limit",
    provider,
    model,
    status: 429,
  });
}

describe("runWithModelFallback context-window fit gate", () => {
  beforeEach(() => {
    // Silence the model-fallback decision warn logs for clean test output.
    setLoggerOverride({ level: "silent" });
  });

  afterEach(() => {
    MODEL_CONTEXT_TOKEN_CACHE.delete(FALLBACK_MODEL);
    setLoggerOverride(null);
    resetLogger();
  });

  it("skips a fallback whose known window can't hold the thread", async () => {
    MODEL_CONTEXT_TOKEN_CACHE.set(FALLBACK_MODEL, 8_000); // far too small for a 180k thread
    const run = vi.fn().mockImplementation(async (provider: string, model: string) => {
      if (provider === "openai" && model === "gpt-4.1-mini") {
        throw rateLimit(provider, model);
      }
      throw new Error(`should not have attempted ${provider}/${model}`);
    });

    await expect(
      runWithModelFallback({
        cfg: makeModelFallbackCfg(),
        provider: "openai",
        model: "gpt-4.1-mini",
        sessionInputTokens: 180_000,
        run,
      }),
    ).rejects.toThrow(/All models failed/);

    // Only the primary was attempted; the too-small fallback was skipped.
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[0]).toBe("openai");
  });

  it("surfaces the skipped fallback in the failure summary", async () => {
    MODEL_CONTEXT_TOKEN_CACHE.set(FALLBACK_MODEL, 8_000);
    const run = vi.fn().mockRejectedValue(rateLimit("openai", "gpt-4.1-mini"));

    await expect(
      runWithModelFallback({
        cfg: makeModelFallbackCfg(),
        provider: "openai",
        model: "gpt-4.1-mini",
        sessionInputTokens: 180_000,
        run,
      }),
    ).rejects.toThrow(/context window 8k can't hold this thread/);
  });

  it("attempts a fallback whose window comfortably holds the thread", async () => {
    MODEL_CONTEXT_TOKEN_CACHE.set(FALLBACK_MODEL, 1_000_000);
    const run = vi
      .fn()
      .mockRejectedValueOnce(rateLimit("openai", "gpt-4.1-mini"))
      .mockResolvedValueOnce("ok");

    const result = await runWithModelFallback({
      cfg: makeModelFallbackCfg(),
      provider: "openai",
      model: "gpt-4.1-mini",
      sessionInputTokens: 180_000,
      run,
    });

    expect(result.result).toBe("ok");
    expect(result.model).toBe(FALLBACK_MODEL);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("attempts a fallback with an unknown window (lenient cache miss)", async () => {
    // No cache entry for FALLBACK_MODEL -> window unknown -> not gated.
    const run = vi
      .fn()
      .mockRejectedValueOnce(rateLimit("openai", "gpt-4.1-mini"))
      .mockResolvedValueOnce("ok");

    const result = await runWithModelFallback({
      cfg: makeModelFallbackCfg(),
      provider: "openai",
      model: "gpt-4.1-mini",
      sessionInputTokens: 180_000,
      run,
    });

    expect(result.result).toBe("ok");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("does not gate when sessionInputTokens is omitted (back-compat)", async () => {
    MODEL_CONTEXT_TOKEN_CACHE.set(FALLBACK_MODEL, 8_000); // small, but no thread size provided
    const run = vi
      .fn()
      .mockRejectedValueOnce(rateLimit("openai", "gpt-4.1-mini"))
      .mockResolvedValueOnce("ok");

    const result = await runWithModelFallback({
      cfg: makeModelFallbackCfg(),
      provider: "openai",
      model: "gpt-4.1-mini",
      run,
    });

    expect(result.result).toBe("ok");
    expect(run).toHaveBeenCalledTimes(2);
  });
});
