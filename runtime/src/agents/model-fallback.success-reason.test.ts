import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetLogger, setLoggerOverride } from "../logging/logger.js";
import { MODEL_CONTEXT_TOKEN_CACHE } from "./context-cache.js";
import { FailoverError } from "./failover-error.js";

/**
 * The candidate_succeeded decision record must say WHY the requested model did
 * not serve (#497). The live case: the primary was deferred on context fit --
 * a reason the walk knew precisely -- and the one line an operator greps to
 * answer "why did opus serve instead of sol" read reason=unknown.
 *
 * On candidate_succeeded, `reason` is the requested model's displacement
 * reason: why the model the caller asked for is not the one that served. It is
 * NOT a property of the succeeding candidate, and it is absent when the
 * requested model itself served (a late success is not a displacement).
 */

const logModelFallbackDecision = vi.fn();

vi.mock("./model-fallback-observation.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./model-fallback-observation.js")>();
  return {
    ...actual,
    logModelFallbackDecision: (...args: unknown[]) => logModelFallbackDecision(...args),
  };
});

const { createModelFallbackCompactionController } = await import("./model-fallback-compaction.js");
const { runWithModelFallback } = await import("./model-fallback.js");
const { makeConnectedModelFallbackCfg } = await import("./test-helpers/model-fallback-config-fixture.js");

// Fixture chain: primary openai/gpt-4.1-mini -> fallback anthropic/claude-haiku-3-5.
const PRIMARY = "gpt-4.1-mini";
const FALLBACK_MODEL = "claude-haiku-3-5";

function successRecord(): Record<string, unknown> | undefined {
  return logModelFallbackDecision.mock.calls
    .map((call) => call[0] as Record<string, unknown>)
    .find((record) => record.decision === "candidate_succeeded");
}

describe("candidate_succeeded carries the requested model's displacement reason", () => {
  beforeEach(() => {
    setLoggerOverride({ level: "silent" });
    logModelFallbackDecision.mockClear();
  });

  afterEach(() => {
    MODEL_CONTEXT_TOKEN_CACHE.delete(`openai/${PRIMARY}`);
    MODEL_CONTEXT_TOKEN_CACHE.delete(FALLBACK_MODEL);
    setLoggerOverride(null);
    resetLogger();
  });

  it("reports context_too_small when the primary was deferred on fit (the #497 live case)", async () => {
    MODEL_CONTEXT_TOKEN_CACHE.set(`openai/${PRIMARY}`, 8_000); // far too small
    MODEL_CONTEXT_TOKEN_CACHE.set(FALLBACK_MODEL, 1_000_000);
    const run = vi.fn().mockResolvedValueOnce("ok");

    const result = await runWithModelFallback({
      cfg: makeConnectedModelFallbackCfg(),
      provider: "openai",
      model: PRIMARY,
      sessionInputTokens: 180_000,
      run,
    });

    expect(result.model).toBe(FALLBACK_MODEL);
    const record = successRecord();
    expect(record).toBeDefined();
    expect(record?.reason).toBe("context_too_small");
  });

  it("reports the primary's failure reason when it was tried and failed", async () => {
    MODEL_CONTEXT_TOKEN_CACHE.set(FALLBACK_MODEL, 1_000_000);
    const run = vi
      .fn()
      .mockRejectedValueOnce(
        new FailoverError(`rate limited openai/${PRIMARY}`, {
          reason: "rate_limit",
          provider: "openai",
          model: PRIMARY,
          status: 429,
        }),
      )
      .mockResolvedValueOnce("ok");

    const result = await runWithModelFallback({
      cfg: makeConnectedModelFallbackCfg(),
      provider: "openai",
      model: PRIMARY,
      sessionInputTokens: 1_000,
      run,
    });

    expect(result.model).toBe(FALLBACK_MODEL);
    const record = successRecord();
    expect(record).toBeDefined();
    expect(record?.reason).toBe("rate_limit");
  });

  it("claims NO displacement when the requested model itself served late", async () => {
    // The trap pair for the derivation: the primary WAS fit-deferred (the
    // flag is set) and the attempts list is non-empty (the fallback rate
    // limited) -- yet the requested model served, via compaction from the
    // deferred queue, so a displacement reason would be a lie about the
    // model the operator asked for.
    MODEL_CONTEXT_TOKEN_CACHE.set(`openai/${PRIMARY}`, 8_000);
    MODEL_CONTEXT_TOKEN_CACHE.set(FALLBACK_MODEL, 1_000_000);
    const compact = vi.fn(async () => ({ compacted: true, result: { tokensAfter: 4_000 } }));
    const controller = createModelFallbackCompactionController({
      initialProjectedInputTokens: 180_000,
      compact,
    });
    const run = vi.fn().mockImplementation(async (provider: string) => {
      if (provider === "anthropic") {
        throw new FailoverError("rate limited", {
          reason: "rate_limit",
          provider: "anthropic",
          model: FALLBACK_MODEL,
          status: 429,
        });
      }
      return "ok";
    });

    const result = await runWithModelFallback({
      cfg: makeConnectedModelFallbackCfg(),
      provider: "openai",
      model: PRIMARY,
      sessionInputTokens: controller.getProjectedInputTokens(),
      getProjectedInputTokens: () => controller.getProjectedInputTokens(),
      beforeUndersizedCandidate: (candidate) => controller.beforeUndersizedCandidate(candidate),
      run,
    });

    expect(result.model).toBe(PRIMARY);
    expect(compact).toHaveBeenCalled();
    const record = successRecord();
    expect(record).toBeDefined();
    expect(record?.reason ?? undefined).toBeUndefined();
  });
});
