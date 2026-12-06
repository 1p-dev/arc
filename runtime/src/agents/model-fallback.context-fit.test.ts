import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { resetLogger, setLoggerOverride } from "../logging/logger.js";
import { MODEL_CONTEXT_TOKEN_CACHE } from "./context-cache.js";
import { FailoverError } from "./failover-error.js";
import {
  createModelFallbackCompactionController,
  resolveModelFallbackInitialInputTokens,
} from "./model-fallback-compaction.js";
import {
  resolveSessionActiveModelCandidate,
  runWithModelFallback,
  type ModelFallbackRunOptions,
} from "./model-fallback.js";
import { _routerInternals, getPrimedContextWindow } from "./routing/router.js";
import { setModelSwitch } from "./routing/store.js";
import { makeModelFallbackCfg } from "./test-helpers/model-fallback-config-fixture.js";

// Fixture chain: primary openai/gpt-4.1-mini -> fallback anthropic/claude-haiku-3-5.
const FALLBACK_MODEL = "claude-haiku-3-5";
const SMALL_MODEL = "small-context";
const FIT_MODEL = "large-context";

/**
 * The fixture cfg plus an auth profile for every provider its chain names:
 * real connection state, so the router keeps those chain rows (it keeps only
 * connected providers'). With no override the fixture chain is openai -> anthropic.
 */
function makeConnectedCfg(overrides: Partial<PlayerOneConfig> = {}): PlayerOneConfig {
  type Legacy = { agents?: { defaults?: { model?: { primary?: string; fallbacks?: string[] } } } };
  const legacy = (overrides as unknown as Legacy).agents?.defaults?.model;
  const chain = legacy
    ? [legacy.primary, ...(legacy.fallbacks ?? [])]
    : ["openai/gpt-4.1-mini", `anthropic/${FALLBACK_MODEL}`];
  const providers = [...new Set(chain.flatMap((ref) => (ref ? [ref.slice(0, ref.indexOf("/"))] : [])))];
  const cfg = makeModelFallbackCfg(overrides);
  return {
    ...cfg,
    auth: {
      ...cfg.auth,
      profiles: Object.fromEntries(
        providers.map((provider) => [`${provider}:default`, { provider, mode: "api_key" as const }]),
      ),
    },
  };
}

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
    _routerInternals.primedCatalogForTests = null;
    MODEL_CONTEXT_TOKEN_CACHE.delete(FALLBACK_MODEL);
    MODEL_CONTEXT_TOKEN_CACHE.delete("openai/gpt-4.1-mini");
    MODEL_CONTEXT_TOKEN_CACHE.delete(`anthropic/${SMALL_MODEL}`);
    MODEL_CONTEXT_TOKEN_CACHE.delete(`google/${FIT_MODEL}`);
    MODEL_CONTEXT_TOKEN_CACHE.delete(`provider-a/shared-model`);
    MODEL_CONTEXT_TOKEN_CACHE.delete(`provider-b/shared-model`);
    MODEL_CONTEXT_TOKEN_CACHE.delete("custom/foo");
    MODEL_CONTEXT_TOKEN_CACHE.delete("anthropic/previous-large-model");
    delete process.env.PLAYER_ONE_FALLBACK_CANDIDATE_TIMEOUT_MS;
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
        cfg: makeConnectedCfg(),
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
        cfg: makeConnectedCfg(),
        provider: "openai",
        model: "gpt-4.1-mini",
        sessionInputTokens: 180_000,
        run,
      }),
    ).rejects.toThrow(/context window 8k can't hold this thread/);
  });

  it("attempts a fallback whose window comfortably holds the thread", async () => {
    MODEL_CONTEXT_TOKEN_CACHE.set(FALLBACK_MODEL, 1_000_000);
    const run = vi.fn().mockRejectedValueOnce(rateLimit("openai", "gpt-4.1-mini")).mockResolvedValueOnce("ok");

    const result = await runWithModelFallback({
      cfg: makeConnectedCfg(),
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
    const run = vi.fn().mockRejectedValueOnce(rateLimit("openai", "gpt-4.1-mini")).mockResolvedValueOnce("ok");

    const result = await runWithModelFallback({
      cfg: makeConnectedCfg(),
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
    const run = vi.fn().mockRejectedValueOnce(rateLimit("openai", "gpt-4.1-mini")).mockResolvedValueOnce("ok");

    const result = await runWithModelFallback({
      cfg: makeConnectedCfg(),
      provider: "openai",
      model: "gpt-4.1-mini",
      run,
    });

    expect(result.result).toBe("ok");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("leaves normal compaction timing to an unchanged active primary", async () => {
    MODEL_CONTEXT_TOKEN_CACHE.set("openai/gpt-4.1-mini", 32_000);
    const beforeUndersizedCandidate = vi.fn(async () => ({
      compacted: true,
      projectedInputTokens: 4_000,
    }));
    const run = vi.fn(async (provider: string, model: string) => `${provider}/${model}`);

    const result = await runWithModelFallback({
      cfg: makeConnectedCfg(),
      provider: "openai",
      model: "gpt-4.1-mini",
      fallbacksOverride: [],
      sessionInputTokens: 29_227,
      activeCandidate: { provider: "openai", model: "gpt-4.1-mini" },
      beforeUndersizedCandidate,
      run,
    });

    expect(result.result).toBe("openai/gpt-4.1-mini");
    expect(beforeUndersizedCandidate).not.toHaveBeenCalled();
    expect(run.mock.calls.map((call) => `${call[0]}/${call[1]}`)).toEqual(["openai/gpt-4.1-mini"]);
  });

  it("keeps the requested primary on an estimate within the error band (#503)", async () => {
    // The projection is family-blind: this 191k was counted by the PREVIOUS
    // model's tokenizer (anthropic active), not the requested primary's. An
    // estimate that close to the window is not evidence the primary cannot
    // hold the thread -- live on 2026-08-20, an anthropic-counted ~360k
    // demoted a requested 372k-window codex model that then served the same
    // thread. The requested primary is only demoted beyond the estimate
    // error band; the provider's own overflow error is the honest refusal.
    MODEL_CONTEXT_TOKEN_CACHE.set("anthropic/previous-large-model", 250_000);
    MODEL_CONTEXT_TOKEN_CACHE.set("openai/gpt-4.1-mini", 200_000);
    MODEL_CONTEXT_TOKEN_CACHE.set(`google/${FIT_MODEL}`, 250_000);
    const cfg = makeConnectedCfg({
      agents: {
        defaults: {
          model: {
            primary: "openai/gpt-4.1-mini",
            fallbacks: [`google/${FIT_MODEL}`],
          },
        },
      },
    } as never);
    const run = vi.fn(async (provider: string, model: string) => `${provider}/${model}`);

    const result = await runWithModelFallback({
      cfg,
      provider: "openai",
      model: "gpt-4.1-mini",
      sessionInputTokens: 191_000,
      // The count was taken by the anthropic tokenizer -- not evidence about
      // an openai window. (Omitting provenance behaves identically.)
      getProjectedInputMeasurement: () => ({
        tokens: 191_000,
        measuredOn: { provider: "anthropic", model: "previous-large-model" },
      }),
      activeCandidate: { provider: "anthropic", model: "previous-large-model" },
      run,
    });

    expect(result.result).toBe("openai/gpt-4.1-mini");
    expect(run.mock.calls.map((call) => `${call[0]}/${call[1]}`)).toEqual(["openai/gpt-4.1-mini"]);
  });

  it("same-family evidence still defers the requested primary at the boundary (#503)", async () => {
    // The other side of the rule: when the projection WAS counted inside the
    // primary's own tokenizer family, it is real evidence and the tight
    // cushion stands -- 191k * 1.05 exceeds a 200k window.
    MODEL_CONTEXT_TOKEN_CACHE.set("anthropic/previous-large-model", 250_000);
    MODEL_CONTEXT_TOKEN_CACHE.set("openai/gpt-4.1-mini", 200_000);
    MODEL_CONTEXT_TOKEN_CACHE.set(`google/${FIT_MODEL}`, 500_000);
    const cfg = makeConnectedCfg({
      agents: {
        defaults: {
          model: {
            primary: "openai/gpt-4.1-mini",
            fallbacks: [`google/${FIT_MODEL}`],
          },
        },
      },
    } as never);
    const run = vi.fn(async (provider: string, model: string) => `${provider}/${model}`);

    const result = await runWithModelFallback({
      cfg,
      provider: "openai",
      model: "gpt-4.1-mini",
      sessionInputTokens: 191_000,
      getProjectedInputMeasurement: () => ({
        tokens: 191_000,
        measuredOn: { provider: "openai", model: "gpt-4o" },
      }),
      activeCandidate: { provider: "anthropic", model: "previous-large-model" },
      run,
    });

    expect(result.result).toBe(`google/${FIT_MODEL}`);
    expect(run.mock.calls.map((call) => `${call[0]}/${call[1]}`)).toEqual([`google/${FIT_MODEL}`]);
  });

  it("still defers the requested primary beyond the estimate error band (#503)", async () => {
    MODEL_CONTEXT_TOKEN_CACHE.set("anthropic/previous-large-model", 500_000);
    MODEL_CONTEXT_TOKEN_CACHE.set("openai/gpt-4.1-mini", 200_000);
    MODEL_CONTEXT_TOKEN_CACHE.set(`google/${FIT_MODEL}`, 500_000);
    const cfg = makeConnectedCfg({
      agents: {
        defaults: {
          model: {
            primary: "openai/gpt-4.1-mini",
            fallbacks: [`google/${FIT_MODEL}`],
          },
        },
      },
    } as never);
    const run = vi.fn(async (provider: string, model: string) => `${provider}/${model}`);

    const result = await runWithModelFallback({
      cfg,
      provider: "openai",
      model: "gpt-4.1-mini",
      // 200k * 1.15 = 230k; 250k exceeds the band -- no tokenizer-family
      // disagreement at this scale is plausible, so the demotion stands.
      sessionInputTokens: 250_000,
      activeCandidate: { provider: "anthropic", model: "previous-large-model" },
      run,
    });

    expect(result.result).toBe(`google/${FIT_MODEL}`);
    expect(run.mock.calls.map((call) => `${call[0]}/${call[1]}`)).toEqual([`google/${FIT_MODEL}`]);
  });

  it("allows an equal-window candidate at high occupancy", async () => {
    MODEL_CONTEXT_TOKEN_CACHE.set("anthropic/previous-large-model", 200_000);
    MODEL_CONTEXT_TOKEN_CACHE.set("openai/gpt-4.1-mini", 200_000);
    const run = vi.fn(async (provider: string, model: string) => `${provider}/${model}`);

    const result = await runWithModelFallback({
      cfg: makeConnectedCfg(),
      provider: "openai",
      model: "gpt-4.1-mini",
      fallbacksOverride: [],
      sessionInputTokens: 195_000,
      activeCandidate: { provider: "anthropic", model: "previous-large-model" },
      run,
    });

    expect(result.result).toBe("openai/gpt-4.1-mini");
    expect(run).toHaveBeenCalledOnce();
  });

  it("allows a larger-window candidate at high occupancy", async () => {
    MODEL_CONTEXT_TOKEN_CACHE.set("anthropic/previous-large-model", 200_000);
    MODEL_CONTEXT_TOKEN_CACHE.set("openai/gpt-4.1-mini", 250_000);
    const run = vi.fn(async (provider: string, model: string) => `${provider}/${model}`);

    const result = await runWithModelFallback({
      cfg: makeConnectedCfg(),
      provider: "openai",
      model: "gpt-4.1-mini",
      fallbacksOverride: [],
      sessionInputTokens: 240_000,
      activeCandidate: { provider: "anthropic", model: "previous-large-model" },
      run,
    });

    expect(result.result).toBe("openai/gpt-4.1-mini");
    expect(run).toHaveBeenCalledOnce();
  });

  it("allows a downsize within the 5% cushion", async () => {
    MODEL_CONTEXT_TOKEN_CACHE.set("anthropic/previous-large-model", 250_000);
    MODEL_CONTEXT_TOKEN_CACHE.set("openai/gpt-4.1-mini", 200_000);
    const run = vi.fn(async (provider: string, model: string) => `${provider}/${model}`);

    const result = await runWithModelFallback({
      cfg: makeConnectedCfg(),
      provider: "openai",
      model: "gpt-4.1-mini",
      fallbacksOverride: [],
      sessionInputTokens: 190_000,
      activeCandidate: { provider: "anthropic", model: "previous-large-model" },
      run,
    });

    expect(result.result).toBe("openai/gpt-4.1-mini");
    expect(run).toHaveBeenCalledOnce();
  });

  it("keeps the conservative margin when active identity is unknown", async () => {
    MODEL_CONTEXT_TOKEN_CACHE.set("openai/gpt-4.1-mini", 32_000);
    MODEL_CONTEXT_TOKEN_CACHE.set(`google/${FIT_MODEL}`, 64_000);
    const cfg = makeConnectedCfg({
      agents: {
        defaults: {
          model: {
            primary: "openai/gpt-4.1-mini",
            fallbacks: [`google/${FIT_MODEL}`],
          },
        },
      },
    } as never);
    const run = vi.fn(async (provider: string, model: string) => `${provider}/${model}`);

    const result = await runWithModelFallback({
      cfg,
      provider: "openai",
      model: "gpt-4.1-mini",
      sessionInputTokens: 30_500,
      // Same-family evidence (#503): the tight margin may demote the primary.
      getProjectedInputMeasurement: () => ({
        tokens: 30_500,
        measuredOn: { provider: "openai", model: "gpt-4o" },
      }),
      run,
    });

    expect(result.result).toBe(`google/${FIT_MODEL}`);
    expect(run.mock.calls.map((call) => `${call[0]}/${call[1]}`)).toEqual([`google/${FIT_MODEL}`]);
  });

  it("dispatches a last-resort candidate that physically fits but misses the cushion", async () => {
    // 2026-08-04: a 198,073-token thread on its own 200k model was unsendable.
    // Nothing else was routed, so the cushion (198,073 * 1.05 > 200,000) turned
    // a tight-but-valid fit into "All models failed (1) ... context_too_small".
    MODEL_CONTEXT_TOKEN_CACHE.set("anthropic/claude-haiku-4-5-20251001", 200_000);
    const run = vi.fn(async (provider: string, model: string) => `${provider}/${model}`);

    const result = await runWithModelFallback({
      cfg: makeConnectedCfg(),
      provider: "anthropic",
      model: "claude-haiku-4-5-20251001",
      fallbacksOverride: [],
      sessionInputTokens: 198_073,
      run,
    });

    expect(result.result).toBe("anthropic/claude-haiku-4-5-20251001");
    expect(run).toHaveBeenCalledOnce();
  });

  it("recovers an unchanged active primary that no longer physically fits", async () => {
    MODEL_CONTEXT_TOKEN_CACHE.set("openai/gpt-4.1-mini", 32_000);
    let projected = 32_000;
    const beforeUndersizedCandidate = vi.fn(async () => {
      projected = 30_000;
      return { compacted: true, projectedInputTokens: projected };
    });
    const run = vi.fn(async (provider: string, model: string) => `${provider}/${model}`);

    const result = await runWithModelFallback({
      cfg: makeConnectedCfg(),
      provider: "openai",
      model: "gpt-4.1-mini",
      fallbacksOverride: [],
      sessionInputTokens: projected,
      getProjectedInputTokens: () => projected,
      activeCandidate: { provider: "openai", model: "openai/gpt-4.1-mini" },
      beforeUndersizedCandidate,
      run,
    });

    expect(result.result).toBe("openai/gpt-4.1-mini");
    expect(beforeUndersizedCandidate).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledOnce();
  });

  it("preserves and recognises a slash-bearing custom active model ID", async () => {
    MODEL_CONTEXT_TOKEN_CACHE.set("custom/foo", 32_000);
    const activeCandidate = resolveSessionActiveModelCandidate({
      modelProvider: "custom",
      model: "custom/foo",
    });
    const beforeUndersizedCandidate = vi.fn(async () => ({
      compacted: true,
      projectedInputTokens: 4_000,
    }));
    const run = vi.fn(async (provider: string, model: string) => `${provider}/${model}`);

    expect(activeCandidate).toEqual({ provider: "custom", model: "custom/foo" });

    const result = await runWithModelFallback({
      cfg: makeConnectedCfg(),
      provider: "custom",
      model: "custom/foo",
      fallbacksOverride: [],
      sessionInputTokens: 29_227,
      activeCandidate,
      beforeUndersizedCandidate,
      run,
    });

    expect(result.result).toBe("custom/custom/foo");
    expect(beforeUndersizedCandidate).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledOnce();
  });

  it("tries a later fitting candidate before an earlier smaller-window candidate", async () => {
    MODEL_CONTEXT_TOKEN_CACHE.set(`anthropic/${SMALL_MODEL}`, 8_000);
    MODEL_CONTEXT_TOKEN_CACHE.set(`google/${FIT_MODEL}`, 1_000_000);
    const cfg = makeConnectedCfg({
      agents: {
        defaults: {
          model: {
            primary: "openai/gpt-4.1-mini",
            fallbacks: [`anthropic/${SMALL_MODEL}`, `google/${FIT_MODEL}`],
          },
        },
      },
    } as never);
    const run = vi.fn(async (provider: string, model: string) => {
      if (provider === "openai") {
        throw rateLimit(provider, model);
      }
      return `${provider}/${model}`;
    });

    const result = await runWithModelFallback({
      cfg,
      provider: "openai",
      model: "gpt-4.1-mini",
      sessionInputTokens: 180_000,
      run,
    });

    expect(result.result).toBe(`google/${FIT_MODEL}`);
    expect(run.mock.calls.map((call) => `${call[0]}/${call[1]}`)).toEqual([
      "openai/gpt-4.1-mini",
      `google/${FIT_MODEL}`,
    ]);
  });

  it("uses primed catalogue windows for runtime-only fallback candidates", async () => {
    const cfg = makeConnectedCfg();
    _routerInternals.primedCatalogForTests = {
      known: new Set(["player-one-test-harness/chat-32k", "player-one-dev-fake/echo-64k"]),
      capabilities: new Map(),
      contextWindows: new Map([
        ["player-one-test-harness/chat-32k", 32_000],
        ["player-one-dev-fake/echo-64k", 64_000],
      ]),
      firstModelByProvider: new Map(),
      signature: "runtime-only-context-windows",
    };
    expect(getPrimedContextWindow("player-one-test-harness", "chat-32k")).toBe(32_000);
    const run = vi.fn(async (provider: string, model: string) => `${provider}/${model}`);
    // A fixture provider is never a fallback by itself (canon/fixture-providers.ts): the operator allows the model.
    setModelSwitch("chat", "player-one-dev-fake/echo-64k", "always");

    const result = await runWithModelFallback({
      cfg,
      provider: "player-one-test-harness",
      model: "chat-32k",
      fallbacksOverride: ["player-one-dev-fake/echo-64k"],
      sessionInputTokens: 34_000,
      // Same-family evidence (#503) so the primed 32k window may demote the
      // primary; the subject here is the primed-window read, not the doctrine.
      getProjectedInputMeasurement: () => ({
        tokens: 34_000,
        measuredOn: { provider: "player-one-test-harness", model: "chat-32k" },
      }),
      activeCandidate: { provider: "player-one-dev-fake", model: "echo-128k" },
      run,
    });

    setModelSwitch("chat", "player-one-dev-fake/echo-64k", null);
    expect(result.result).toBe("player-one-dev-fake/echo-64k");
    expect(run.mock.calls.map((call) => `${call[0]}/${call[1]}`)).toEqual(["player-one-dev-fake/echo-64k"]);
  });

  it("dispatches a later fitting candidate before an undersized selected primary", async () => {
    MODEL_CONTEXT_TOKEN_CACHE.set("openai/gpt-4.1-mini", 8_000);
    MODEL_CONTEXT_TOKEN_CACHE.set(`google/${FIT_MODEL}`, 1_000_000);
    const cfg = makeConnectedCfg({
      agents: {
        defaults: {
          model: {
            primary: "openai/gpt-4.1-mini",
            fallbacks: [`google/${FIT_MODEL}`],
          },
        },
      },
    } as never);
    const run = vi.fn(
      async (provider: string, model: string, _options?: ModelFallbackRunOptions) => `${provider}/${model}`,
    );

    const result = await runWithModelFallback({
      cfg,
      provider: "openai",
      model: "gpt-4.1-mini",
      sessionInputTokens: 180_000,
      includeFallbackTransition: true,
      run,
    });

    expect(result.result).toBe(`google/${FIT_MODEL}`);
    expect(run.mock.calls.map((call) => `${call[0]}/${call[1]}`)).toEqual([`google/${FIT_MODEL}`]);
    const transition = run.mock.calls[0]?.[2]?.fallbackTransition;
    expect(transition).toMatchObject({
      fromProvider: "openai",
      fromModel: "gpt-4.1-mini",
      toProvider: "google",
      toModel: FIT_MODEL,
      attempt: 1,
    });
    // The deferral is part of the turn's decision sequence (live, 2026-08-21:
    // the card said nothing about the chat being too large for the pick): the
    // reason carries the measurement, the trace shows the passed-over primary
    // with it, and the WHY leads with it in the operator's words.
    expect(transition?.reason).toMatch(
      /^Selected model context too small \(context window .* can't hold this thread \(~180k tokens\)\)$/,
    );
    expect(transition?.trace).toEqual([
      {
        ref: "openai/gpt-4.1-mini",
        outcome: "skipped",
        reason: "context_too_small",
        note: expect.stringMatching(/can't hold this thread \(~180k tokens\)/),
      },
      { ref: `google/${FIT_MODEL}`, outcome: "served" },
    ]);
    expect(transition?.why).toContain(
      "Why: openai/gpt-4.1-mini: too large for its context window (compaction) — context window ",
    );
    expect(transition?.why).toContain(`To: openai/gpt-4.1-mini → google/${FIT_MODEL} (serving).`);
    expect(transition?.why).toContain("compact the conversation or start a new chat");
    expect(transition?.errors?.[0]).toMatchObject({ ref: "openai/gpt-4.1-mini", cause: true });
  });

  it("includes the final persisted completion before fit-first candidate ordering", async () => {
    MODEL_CONTEXT_TOKEN_CACHE.set(`anthropic/${SMALL_MODEL}`, 32_000);
    MODEL_CONTEXT_TOKEN_CACHE.set(`google/${FIT_MODEL}`, 64_000);
    const cfg = makeConnectedCfg({
      agents: {
        defaults: {
          model: {
            primary: `anthropic/${SMALL_MODEL}`,
            fallbacks: [`google/${FIT_MODEL}`],
          },
        },
      },
    } as never);
    const compact = vi.fn(async () => ({ compacted: true, result: { tokensAfter: 4_000 } }));
    const controller = createModelFallbackCompactionController({
      initialProjectedInputTokens: resolveModelFallbackInitialInputTokens({
        totalTokens: 30_000,
        totalTokensFresh: true,
        outputTokens: 6_000,
        lastCallOutputTokens: 1_000,
      }),
      compact,
    });
    const run = vi.fn(async (provider: string, model: string) => `${provider}/${model}`);

    const result = await runWithModelFallback({
      cfg,
      provider: "anthropic",
      model: SMALL_MODEL,
      sessionInputTokens: controller.getProjectedInputTokens(),
      getProjectedInputTokens: () => controller.getProjectedInputTokens(),
      // Same-family evidence (#503); the subject here is controller wiring
      // and fit-first ordering, not the estimate-band doctrine.
      getProjectedInputMeasurement: () => ({
        tokens: controller.getProjectedInputTokens(),
        measuredOn: { provider: "anthropic", model: SMALL_MODEL },
      }),
      activeCandidate: { provider: "player-one-dev-fake", model: "echo-128k" },
      beforeUndersizedCandidate: (candidate) => controller.beforeUndersizedCandidate(candidate),
      run,
    });

    expect(result.result).toBe(`google/${FIT_MODEL}`);
    expect(run.mock.calls.map((call) => `${call[0]}/${call[1]}`)).toEqual([`google/${FIT_MODEL}`]);
    expect(compact).not.toHaveBeenCalled();
  });

  it("compacts and dispatches the selected primary when every candidate is undersized", async () => {
    MODEL_CONTEXT_TOKEN_CACHE.set("openai/gpt-4.1-mini", 8_000);
    MODEL_CONTEXT_TOKEN_CACHE.set(`anthropic/${SMALL_MODEL}`, 8_000);
    const cfg = makeConnectedCfg({
      agents: {
        defaults: {
          model: {
            primary: "openai/gpt-4.1-mini",
            fallbacks: [`anthropic/${SMALL_MODEL}`],
          },
        },
      },
    } as never);
    let projected = 180_000;
    const beforeUndersizedCandidate = vi.fn(async () => {
      projected = 4_000;
      return { compacted: true, projectedInputTokens: projected };
    });
    const run = vi.fn(
      async (provider: string, model: string, _options?: ModelFallbackRunOptions) => `${provider}/${model}`,
    );

    const result = await runWithModelFallback({
      cfg,
      provider: "openai",
      model: "gpt-4.1-mini",
      sessionInputTokens: projected,
      getProjectedInputTokens: () => projected,
      beforeUndersizedCandidate,
      includeFallbackTransition: true,
      run,
    });

    expect(result.result).toBe("openai/gpt-4.1-mini");
    expect(beforeUndersizedCandidate).toHaveBeenCalledOnce();
    expect(beforeUndersizedCandidate).toHaveBeenCalledWith({
      provider: "openai",
      model: "gpt-4.1-mini",
      projectedInputTokens: 180_000,
      contextWindowTokens: 8_000,
    });
    expect(run.mock.calls.map((call) => `${call[0]}/${call[1]}`)).toEqual(["openai/gpt-4.1-mini"]);
    expect(run.mock.calls[0]?.[2]?.fallbackTransition).toBeUndefined();
  });

  it("compacts once when every remaining candidate is too small, then dispatches that model", async () => {
    MODEL_CONTEXT_TOKEN_CACHE.set(`anthropic/${SMALL_MODEL}`, 8_000);
    const cfg = makeConnectedCfg({
      agents: {
        defaults: {
          model: {
            primary: "openai/gpt-4.1-mini",
            fallbacks: [`anthropic/${SMALL_MODEL}`],
          },
        },
      },
    } as never);
    let projected = 180_000;
    const beforeUndersizedCandidate = vi.fn(async () => {
      projected = 4_000;
      return { compacted: true, projectedInputTokens: projected };
    });
    const run = vi.fn().mockRejectedValueOnce(rateLimit("openai", "gpt-4.1-mini")).mockResolvedValueOnce("ok");

    const result = await runWithModelFallback({
      cfg,
      provider: "openai",
      model: "gpt-4.1-mini",
      sessionInputTokens: projected,
      getProjectedInputTokens: () => projected,
      beforeUndersizedCandidate,
      run,
    });

    expect(result.result).toBe("ok");
    expect(beforeUndersizedCandidate).toHaveBeenCalledOnce();
    expect(beforeUndersizedCandidate).toHaveBeenCalledWith({
      provider: "anthropic",
      model: SMALL_MODEL,
      projectedInputTokens: 180_000,
      contextWindowTokens: 8_000,
    });
    expect(run.mock.calls[1]?.slice(0, 2)).toEqual(["anthropic", SMALL_MODEL]);
  });

  it("uses provider-qualified windows for identical model ids", async () => {
    MODEL_CONTEXT_TOKEN_CACHE.set("provider-a/shared-model", 8_000);
    MODEL_CONTEXT_TOKEN_CACHE.set("provider-b/shared-model", 1_000_000);
    const cfg = makeConnectedCfg({
      agents: {
        defaults: {
          model: {
            primary: "openai/gpt-4.1-mini",
            fallbacks: ["provider-a/shared-model", "provider-b/shared-model"],
          },
        },
      },
    } as never);
    const run = vi.fn(async (provider: string, model: string) => {
      if (provider === "openai") {
        throw rateLimit(provider, model);
      }
      return provider;
    });

    const result = await runWithModelFallback({
      cfg,
      provider: "openai",
      model: "gpt-4.1-mini",
      sessionInputTokens: 180_000,
      run,
    });

    expect(result.result).toBe("provider-b");
    expect(run.mock.calls.map((call) => call[0])).toEqual(["openai", "provider-b"]);
  });

  it("keeps compaction outside the fallback candidate timeout", async () => {
    process.env.PLAYER_ONE_FALLBACK_CANDIDATE_TIMEOUT_MS = "5";
    MODEL_CONTEXT_TOKEN_CACHE.set(`anthropic/${SMALL_MODEL}`, 8_000);
    const cfg = makeConnectedCfg({
      agents: {
        defaults: {
          model: {
            primary: "openai/gpt-4.1-mini",
            fallbacks: [`anthropic/${SMALL_MODEL}`],
          },
        },
      },
    } as never);
    let projected = 180_000;
    const run = vi.fn().mockRejectedValueOnce(rateLimit("openai", "gpt-4.1-mini")).mockResolvedValueOnce("ok");

    const result = await runWithModelFallback({
      cfg,
      provider: "openai",
      model: "gpt-4.1-mini",
      sessionInputTokens: projected,
      getProjectedInputTokens: () => projected,
      beforeUndersizedCandidate: async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
        projected = 4_000;
        return { compacted: true, projectedInputTokens: projected };
      },
      run,
    });

    expect(result.result).toBe("ok");
  });

  it("builds the deferred transition from the last model actually dispatched", async () => {
    MODEL_CONTEXT_TOKEN_CACHE.set(`anthropic/${SMALL_MODEL}`, 8_000);
    MODEL_CONTEXT_TOKEN_CACHE.set(`google/${FIT_MODEL}`, 1_000_000);
    const cfg = makeConnectedCfg({
      agents: {
        defaults: {
          model: {
            primary: "openai/gpt-4.1-mini",
            fallbacks: [`anthropic/${SMALL_MODEL}`, `google/${FIT_MODEL}`],
          },
        },
      },
    } as never);
    let projected = 180_000;
    const run = vi
      .fn()
      .mockRejectedValueOnce(rateLimit("openai", "gpt-4.1-mini"))
      .mockRejectedValueOnce(rateLimit("google", FIT_MODEL))
      .mockResolvedValueOnce("ok");

    await runWithModelFallback({
      cfg,
      provider: "openai",
      model: "gpt-4.1-mini",
      sessionInputTokens: projected,
      getProjectedInputTokens: () => projected,
      beforeUndersizedCandidate: async () => {
        projected = 4_000;
        return { compacted: true, projectedInputTokens: projected };
      },
      includeFallbackTransition: true,
      run,
    });

    expect(run.mock.calls[2]?.[2]?.fallbackTransition).toMatchObject({
      fromProvider: "google",
      fromModel: FIT_MODEL,
      toProvider: "anthropic",
      toModel: SMALL_MODEL,
      attempt: 2,
    });
  });
});
