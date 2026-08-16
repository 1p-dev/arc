import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetLogger, setLoggerOverride } from "../logging/logger.js";
import { FailoverError } from "./failover-error.js";
import type { ModelInputType } from "./model-catalog.js";
import { runWithModelFallback } from "./model-fallback.js";
import { _routerInternals } from "./routing/router.js";
import { makeModelFallbackCfg } from "./test-helpers/model-fallback-config-fixture.js";

/**
 * agency-agent#242. A turn carrying an image must never be handed to a model
 * that only accepts text: the image travels with the persisted user turn, so a
 * fallback continuation resends it and the provider rejects the whole request.
 * These pin the chain's half of the guard -- the candidate is dropped before an
 * attempt is spent, including from the deferred (context-capacity) queue, which
 * is the exact sequence the report describes.
 */
const PRIMARY = { provider: "openai", model: "primary-model" };
const TEXT_ONLY = { provider: "deepseek", model: "text-only-model" };
const VISION = { provider: "groq", model: "vision-model" };

const key = (m: { provider: string; model: string }) => `${m.provider}/${m.model}`;

/**
 * Build the cfg FIRST, then prime: `makeModelFallbackCfg` seeds the routing
 * store through `flushRouterCaches()`, which nulls the primed catalogue, so
 * priming ahead of it is silently discarded and every guard reads "ungraded".
 */
function setup(
  inputs: Record<string, ModelInputType[]>,
  contextWindows: Record<string, number> = {},
) {
  const cfg = makeModelFallbackCfg();
  _routerInternals.primedCatalogForTests = {
    known: new Set(Object.keys(inputs)),
    capabilities: new Map(),
    contextWindows: new Map(Object.entries(contextWindows)),
    inputs: new Map(Object.entries(inputs)),
    firstModelByProvider: new Map(),
    signature: "image-input-fixture",
  };
  return cfg;
}

const rateLimit = (provider: string, model: string) =>
  new FailoverError(`rate limited ${provider}/${model}`, {
    reason: "rate_limit",
    provider,
    model,
    status: 429,
  });

/** The reported sequence: the model the run started on hits its usage limit. */
function failPrimaryThenRecord() {
  const attempted: string[] = [];
  const run = vi.fn(async (provider: string, model: string) => {
    attempted.push(`${provider}/${model}`);
    if (provider === PRIMARY.provider) {
      throw rateLimit(provider, model);
    }
    return `${provider}/${model} ok`;
  });
  return { attempted, run };
}

describe("runWithModelFallback image-input admission", () => {
  beforeEach(() => {
    setLoggerOverride({ level: "silent" });
  });

  afterEach(() => {
    _routerInternals.primedCatalogForTests = null;
    setLoggerOverride(null);
    resetLogger();
  });

  it("skips a fallback candidate the catalogue says cannot accept images", async () => {
    const cfg = setup({
      [key(PRIMARY)]: ["text", "image"],
      [key(TEXT_ONLY)]: ["text"],
    });
    const { attempted, run } = failPrimaryThenRecord();

    await expect(
      runWithModelFallback({
        cfg,
        provider: PRIMARY.provider,
        model: PRIMARY.model,
        fallbacksOverride: [key(TEXT_ONLY)],
        requiresImageInput: true,
        run,
      }),
    ).rejects.toThrow(/All models failed/);

    // Never dispatched: the provider rejects the image-bearing request there.
    expect(attempted).toEqual([key(PRIMARY)]);
  });

  it("names the loss in the failure summary", async () => {
    const cfg = setup({
      [key(PRIMARY)]: ["text", "image"],
      [key(TEXT_ONLY)]: ["text"],
    });
    const { run } = failPrimaryThenRecord();

    await expect(
      runWithModelFallback({
        cfg,
        provider: PRIMARY.provider,
        model: PRIMARY.model,
        fallbacksOverride: [key(TEXT_ONLY)],
        requiresImageInput: true,
        run,
      }),
    ).rejects.toThrow(/cannot accept image input/);
  });

  it("reaches a vision-capable candidate that sits after a text-only one", async () => {
    const cfg = setup({
      [key(PRIMARY)]: ["text", "image"],
      [key(TEXT_ONLY)]: ["text"],
      [key(VISION)]: ["text", "image"],
    });
    const { attempted, run } = failPrimaryThenRecord();

    const result = await runWithModelFallback({
      cfg,
      provider: PRIMARY.provider,
      model: PRIMARY.model,
      fallbacksOverride: [key(TEXT_ONLY), key(VISION)],
      requiresImageInput: true,
      run,
    });

    expect(result.provider).toBe(VISION.provider);
    expect(attempted).toEqual([key(PRIMARY), key(VISION)]);
  });

  /**
   * The report's exact sequence: the text-only candidate is first DEFERRED for
   * context capacity, then reached again through the deferred queue once the
   * fit-first pass is exhausted. The modality gate has to hold on that second
   * pass too, or the guard only moves where the rejection happens.
   */
  it("keeps a deferred text-only candidate out of the deferred queue too", async () => {
    const cfg = setup(
      {
        [key(PRIMARY)]: ["text", "image"],
        [key(TEXT_ONLY)]: ["text"],
      },
      // 98k * the 5% estimate cushion overflows a 100k window, so the candidate
      // is deferred for capacity -- but it physically fits, so the deferred pass
      // would otherwise admit and dispatch it.
      { [key(PRIMARY)]: 200_000, [key(TEXT_ONLY)]: 100_000 },
    );
    const { attempted, run } = failPrimaryThenRecord();

    await expect(
      runWithModelFallback({
        cfg,
        provider: PRIMARY.provider,
        model: PRIMARY.model,
        fallbacksOverride: [key(TEXT_ONLY)],
        sessionInputTokens: 98_000,
        requiresImageInput: true,
        run,
      }),
    ).rejects.toThrow(/All models failed/);

    expect(attempted).toEqual([key(PRIMARY)]);
  });

  it("leaves a chain whose primary is itself text-only alone", async () => {
    // Nothing to preserve, so a working (if degraded) chain must not break.
    const cfg = setup({
      [key(PRIMARY)]: ["text"],
      [key(TEXT_ONLY)]: ["text"],
    });
    const { attempted, run } = failPrimaryThenRecord();

    const result = await runWithModelFallback({
      cfg,
      provider: PRIMARY.provider,
      model: PRIMARY.model,
      fallbacksOverride: [key(TEXT_ONLY)],
      requiresImageInput: true,
      run,
    });

    expect(result.provider).toBe(TEXT_ONLY.provider);
    expect(attempted).toEqual([key(PRIMARY), key(TEXT_ONLY)]);
  });

  it("leaves a run that carries no image alone", async () => {
    const cfg = setup({
      [key(PRIMARY)]: ["text", "image"],
      [key(TEXT_ONLY)]: ["text"],
    });
    const { attempted, run } = failPrimaryThenRecord();

    const result = await runWithModelFallback({
      cfg,
      provider: PRIMARY.provider,
      model: PRIMARY.model,
      fallbacksOverride: [key(TEXT_ONLY)],
      run,
    });

    expect(result.provider).toBe(TEXT_ONLY.provider);
    expect(attempted).toEqual([key(PRIMARY), key(TEXT_ONLY)]);
  });

  it("still runs a text-only model the caller selected directly", async () => {
    // A deliberate degraded choice, not a fallback losing anything.
    const cfg = setup({ [key(TEXT_ONLY)]: ["text"] });
    const attempted: string[] = [];
    const run = vi.fn(async (provider: string, model: string) => {
      attempted.push(`${provider}/${model}`);
      return "ok";
    });

    const result = await runWithModelFallback({
      cfg,
      provider: TEXT_ONLY.provider,
      model: TEXT_ONLY.model,
      fallbacksOverride: [],
      requiresImageInput: true,
      run,
    });

    expect(result.provider).toBe(TEXT_ONLY.provider);
    expect(attempted).toEqual([key(TEXT_ONLY)]);
  });

  it("does not block a candidate whose input modalities are unknown", async () => {
    // Discovered and operator-defined models can arrive with no declared input
    // list at all; refusing them would break working chains over a data gap.
    const cfg = setup({ [key(PRIMARY)]: ["text", "image"] });
    const { attempted, run } = failPrimaryThenRecord();

    const result = await runWithModelFallback({
      cfg,
      provider: PRIMARY.provider,
      model: PRIMARY.model,
      fallbacksOverride: [key(VISION)],
      requiresImageInput: true,
      run,
    });

    expect(result.provider).toBe(VISION.provider);
    expect(attempted).toEqual([key(PRIMARY), key(VISION)]);
  });
});
