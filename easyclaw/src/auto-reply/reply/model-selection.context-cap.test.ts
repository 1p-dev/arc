import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * #573, the third defect. `agents.defaults.contextTokens` is declared as a
 * context window CAP and the runner applies it as one (only when smaller). This
 * reader took it as an override -- config first, unconditionally -- so a
 * 372,000-token model on an instance with the cap set to 1,000,000 recorded a
 * 1,000,000 window, and the context gauge divided by it.
 */
const lookup = vi.hoisted(() => ({ value: undefined as number | undefined }));
vi.mock("../../agents/context.js", () => ({
  lookupContextTokens: () => lookup.value,
}));

import { resolveContextTokens } from "./model-selection.js";
import { DEFAULT_CONTEXT_TOKENS } from "../../agents/defaults.js";

afterEach(() => {
  lookup.value = undefined;
});

describe("resolveContextTokens applies agents.defaults.contextTokens as a cap", () => {
  it("a cap above the model's window leaves the window alone", () => {
    // The mai shape: codex terra at 372,000, cap at 1,000,000. Fails on the
    // override read, which returned 1,000,000.
    lookup.value = 372_000;
    expect(resolveContextTokens({ agentCfg: { contextTokens: 1_000_000 }, model: "gpt-5.6-terra" }))
      .toBe(372_000);
  });

  it("a cap below the model's window caps it", () => {
    lookup.value = 2_000_000;
    expect(resolveContextTokens({ agentCfg: { contextTokens: 1_000_000 }, model: "big" }))
      .toBe(1_000_000);
  });

  it("no cap reports the model's own window", () => {
    lookup.value = 372_000;
    expect(resolveContextTokens({ agentCfg: {}, model: "gpt-5.6-terra" })).toBe(372_000);
    expect(resolveContextTokens({ agentCfg: undefined, model: "gpt-5.6-terra" })).toBe(372_000);
  });

  it("an unknown model falls back to the default, still under the cap", () => {
    lookup.value = undefined;
    expect(resolveContextTokens({ agentCfg: {}, model: "nope" })).toBe(DEFAULT_CONTEXT_TOKENS);
    expect(resolveContextTokens({ agentCfg: { contextTokens: 50_000 }, model: "nope" })).toBe(50_000);
  });

  it("a non-positive cap is ignored rather than zeroing the window", () => {
    lookup.value = 372_000;
    expect(resolveContextTokens({ agentCfg: { contextTokens: 0 }, model: "m" })).toBe(372_000);
  });
});

// The same field reaches the status summary as `contextTokensOverride`, and
// that reader had the same override-first shape. One rule, both readers.
import { statusSummaryRuntime } from "../../commands/status.summary.runtime.js";

describe("status summary applies the same field as a cap", () => {
  const cfg = {
    models: { providers: { openai: { models: [{ id: "terra", contextWindow: 372_000 }] } } },
  } as never;

  it("a cap above the configured window leaves the window alone", () => {
    expect(
      statusSummaryRuntime.resolveContextTokensForModel({
        cfg,
        provider: "openai",
        model: "terra",
        contextTokensOverride: 1_000_000,
      }),
    ).toBe(372_000);
  });

  it("a cap below the configured window caps it", () => {
    expect(
      statusSummaryRuntime.resolveContextTokensForModel({
        cfg,
        provider: "openai",
        model: "terra",
        contextTokensOverride: 100_000,
      }),
    ).toBe(100_000);
  });
});
