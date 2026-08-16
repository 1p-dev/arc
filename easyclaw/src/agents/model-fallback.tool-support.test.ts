import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelCapabilityGrade } from "../config/types.models.js";
import { resetLogger, setLoggerOverride } from "../logging/logger.js";
import { FailoverError } from "./failover-error.js";
import { runWithModelFallback } from "./model-fallback.js";
import { _routerInternals } from "./routing/router.js";
import { makeModelFallbackCfg } from "./test-helpers/model-fallback-config-fixture.js";

/**
 * agency-agent#283. A model the catalogue grades `tool-use: "unsupported"` gets
 * an EMPTY tool array, so a chain must not quietly fall onto one: the chat stays
 * online while every tool answers "Tool <name> not found". These pin the chain's
 * half of the guard -- the candidate is dropped before an attempt is spent.
 */
const PRIMARY = { provider: "openai", model: "primary-model" };
const TOOL_LESS = { provider: "venice", model: "tool-less-model" };
const TOOL_CAPABLE = { provider: "groq", model: "capable-model" };

const key = (m: { provider: string; model: string }) => `${m.provider}/${m.model}`;

/**
 * Build the cfg FIRST, then prime: `makeModelFallbackCfg` seeds the routing
 * store through `flushRouterCaches()`, which nulls the primed catalogue, so
 * priming ahead of it is silently discarded and every guard reads "ungraded".
 */
function setup(grades: Record<string, Record<string, ModelCapabilityGrade>>) {
  const cfg = makeModelFallbackCfg();
  _routerInternals.primedCatalogForTests = {
    known: new Set(Object.keys(grades)),
    capabilities: new Map(Object.entries(grades)),
    contextWindows: new Map(),
    firstModelByProvider: new Map(),
    signature: "tool-support-fixture",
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

describe("runWithModelFallback tool-support admission", () => {
  beforeEach(() => {
    setLoggerOverride({ level: "silent" });
  });

  afterEach(() => {
    _routerInternals.primedCatalogForTests = null;
    setLoggerOverride(null);
    resetLogger();
  });

  it("skips a fallback candidate the catalogue says cannot use tools", async () => {
    const cfg = setup({
      [key(PRIMARY)]: { "tool-use": "native" },
      [key(TOOL_LESS)]: { "tool-use": "unsupported" },
    });
    const { attempted, run } = failPrimaryThenRecord();

    await expect(
      runWithModelFallback({
        cfg,
        provider: PRIMARY.provider,
        model: PRIMARY.model,
        fallbacksOverride: [key(TOOL_LESS)],
        run,
      }),
    ).rejects.toThrow(/All models failed/);

    // Never dispatched: answering there is the failure, not a success.
    expect(attempted).toEqual([key(PRIMARY)]);
  });

  it("names the loss in the failure summary", async () => {
    const cfg = setup({
      [key(PRIMARY)]: { "tool-use": "native" },
      [key(TOOL_LESS)]: { "tool-use": "unsupported" },
    });
    const { run } = failPrimaryThenRecord();

    await expect(
      runWithModelFallback({
        cfg,
        provider: PRIMARY.provider,
        model: PRIMARY.model,
        fallbacksOverride: [key(TOOL_LESS)],
        run,
      }),
    ).rejects.toThrow(/cannot use tools/);
  });

  it("reaches a tool-capable candidate that sits after a tool-less one", async () => {
    const cfg = setup({
      [key(PRIMARY)]: { "tool-use": "native" },
      [key(TOOL_LESS)]: { "tool-use": "unsupported" },
      [key(TOOL_CAPABLE)]: { "tool-use": "native" },
    });
    const { attempted, run } = failPrimaryThenRecord();

    const result = await runWithModelFallback({
      cfg,
      provider: PRIMARY.provider,
      model: PRIMARY.model,
      fallbacksOverride: [key(TOOL_LESS), key(TOOL_CAPABLE)],
      run,
    });

    expect(result.provider).toBe(TOOL_CAPABLE.provider);
    expect(attempted).toEqual([key(PRIMARY), key(TOOL_CAPABLE)]);
  });

  it("leaves a chain whose primary is itself tool-less alone", async () => {
    // Nothing to preserve, so a working (if degraded) chain must not break.
    const cfg = setup({
      [key(PRIMARY)]: { "tool-use": "unsupported" },
      [key(TOOL_LESS)]: { "tool-use": "unsupported" },
    });
    const { attempted, run } = failPrimaryThenRecord();

    const result = await runWithModelFallback({
      cfg,
      provider: PRIMARY.provider,
      model: PRIMARY.model,
      fallbacksOverride: [key(TOOL_LESS)],
      run,
    });

    expect(result.provider).toBe(TOOL_LESS.provider);
    expect(attempted).toEqual([key(PRIMARY), key(TOOL_LESS)]);
  });

  it("leaves a run that wants no tools alone", async () => {
    const cfg = setup({
      [key(PRIMARY)]: { "tool-use": "native" },
      [key(TOOL_LESS)]: { "tool-use": "unsupported" },
    });
    const { attempted, run } = failPrimaryThenRecord();

    const result = await runWithModelFallback({
      cfg,
      provider: PRIMARY.provider,
      model: PRIMARY.model,
      fallbacksOverride: [key(TOOL_LESS)],
      requiresTools: false,
      run,
    });

    expect(result.provider).toBe(TOOL_LESS.provider);
    expect(attempted).toEqual([key(PRIMARY), key(TOOL_LESS)]);
  });

  it("still runs a tool-less model the caller selected directly", async () => {
    // A deliberate degraded choice, not a fallback losing anything.
    const cfg = setup({ [key(TOOL_LESS)]: { "tool-use": "unsupported" } });
    const attempted: string[] = [];
    const run = vi.fn(async (provider: string, model: string) => {
      attempted.push(`${provider}/${model}`);
      return "ok";
    });

    const result = await runWithModelFallback({
      cfg,
      provider: TOOL_LESS.provider,
      model: TOOL_LESS.model,
      fallbacksOverride: [],
      run,
    });

    expect(result.provider).toBe(TOOL_LESS.provider);
    expect(attempted).toEqual([key(TOOL_LESS)]);
  });

  it("does not block an ungraded candidate", async () => {
    // Discovered and operator-defined models have no catalogue row at all; the
    // runner's own guard covers them, so the chain must stay lenient here.
    const cfg = setup({ [key(PRIMARY)]: { "tool-use": "native" } });
    const { attempted, run } = failPrimaryThenRecord();

    const result = await runWithModelFallback({
      cfg,
      provider: PRIMARY.provider,
      model: PRIMARY.model,
      fallbacksOverride: [key(TOOL_CAPABLE)],
      run,
    });

    expect(result.provider).toBe(TOOL_CAPABLE.provider);
    expect(attempted).toEqual([key(PRIMARY), key(TOOL_CAPABLE)]);
  });
});
