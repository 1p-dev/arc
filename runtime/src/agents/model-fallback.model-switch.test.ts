import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetLogger, setLoggerOverride } from "../logging/logger.js";
import { FailoverError } from "./failover-error.js";
import { type ModelFallbackRunOptions, runWithModelFallback } from "./model-fallback.js";
import { ModelSwitchRequest } from "./pi-embedded-runner/run/model-switch-seam.js";
import { makeModelFallbackCfg } from "./test-helpers/model-fallback-config-fixture.js";

/**
 * An agent's own mid-turn model switch (private-repo/1p/tasks/model-switch-mid-turn.md):
 * the runner raises a ModelSwitchRequest at a safe seam, and the walk runs the
 * target next, which resumes the turn. A target that cannot serve hands the
 * turn back to the model that switched.
 */
const FROM = { provider: "openai", model: "gpt-4.1-mini" };
const TO = { provider: "anthropic", model: "claude-opus-5-5" };
const ref = (m: { provider: string; model: string }) => `${m.provider}/${m.model}`;

type Call = { ref: string; options?: ModelFallbackRunOptions };

describe("runWithModelFallback: an agent's mid-turn model switch", () => {
  beforeEach(() => {
    setLoggerOverride({ level: "silent" });
  });
  afterEach(() => {
    setLoggerOverride(null);
    resetLogger();
  });

  it("runs the target next and returns its result, with no transition card", async () => {
    const cfg = makeModelFallbackCfg();
    const calls: Call[] = [];
    const run = vi.fn(async (provider: string, model: string, options?: ModelFallbackRunOptions) => {
      calls.push({ ref: `${provider}/${model}`, options });
      if (calls.length === 1) {
        throw new ModelSwitchRequest({ from: FROM, target: TO });
      }
      return "resumed";
    });

    const result = await runWithModelFallback({
      cfg,
      provider: FROM.provider,
      model: FROM.model,
      includeFallbackTransition: true,
      run,
    });

    expect(calls.map((c) => c.ref)).toEqual([ref(FROM), ref(TO)]);
    expect(result).toMatchObject({ result: "resumed", provider: TO.provider, model: TO.model });
    // The agent's choice, not a fault: no attempt row and no card.
    expect(result.attempts).toEqual([]);
    expect(calls[1]?.options?.fallbackTransition).toBeUndefined();
  });

  it("hands the turn back to the model that switched when the target fails", async () => {
    const cfg = makeModelFallbackCfg();
    const calls: Call[] = [];
    const run = vi.fn(async (provider: string, model: string, options?: ModelFallbackRunOptions) => {
      calls.push({ ref: `${provider}/${model}`, options });
      if (calls.length === 1) {
        throw new ModelSwitchRequest({ from: FROM, target: TO });
      }
      if (provider === TO.provider) {
        throw new FailoverError("No API key for anthropic", { reason: "auth", provider, model, status: 401 });
      }
      return "back on the old model";
    });

    const result = await runWithModelFallback({
      cfg,
      provider: FROM.provider,
      model: FROM.model,
      includeFallbackTransition: true,
      run,
    });

    expect(calls.map((c) => c.ref)).toEqual([ref(FROM), ref(TO), ref(FROM)]);
    expect(result).toMatchObject({ result: "back on the old model", provider: FROM.provider, model: FROM.model });
    // The hop back is from the target, with its failure as the reason.
    expect(calls[2]?.options?.fallbackTransition).toMatchObject({
      fromProvider: TO.provider,
      fromModel: TO.model,
      toProvider: FROM.provider,
      toModel: FROM.model,
    });
  });
});
