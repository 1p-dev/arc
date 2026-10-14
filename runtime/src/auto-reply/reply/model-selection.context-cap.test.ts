import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../../test/helpers/models.js";
import { DEFAULT_CONTEXT_TOKENS } from "../../agents/defaults.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveContextTokens } from "./model-selection.js";

/**
 * #573, the third defect. `agents.defaults.contextTokens` is declared as a
 * context window CAP and the runner applies it as one (only when smaller). This
 * reader took it as an override -- config first, unconditionally -- so a
 * 372,000-token model on an instance with the cap set to 1,000,000 recorded a
 * 1,000,000 window, and the context gauge divided by it.
 */
const configuredWindow = (window: number): PlayerOneConfig =>
  ({
    models: { providers: { openai: { models: [{ id: "terra", contextWindow: window }] } } },
  }) as never;

describe("resolveContextTokens applies agents.defaults.contextTokens as a cap", () => {
  it("a cap above the model's window leaves the window alone", () => {
    // The mai shape: codex terra at 372,000, cap at 1,000,000. Fails on the
    // override read, which returned 1,000,000.
    expect(
      resolveContextTokens({
        cfg: configuredWindow(372_000),
        agentCfg: { contextTokens: 1_000_000 },
        provider: "openai",
        model: "terra",
      }),
    ).toBe(372_000);
  });

  it("a cap below the model's window caps it", () => {
    expect(
      resolveContextTokens({
        cfg: configuredWindow(2_000_000),
        agentCfg: { contextTokens: 1_000_000 },
        provider: "openai",
        model: "terra",
      }),
    ).toBe(1_000_000);
  });

  it("no cap reports the model's own window", () => {
    const cfg = configuredWindow(372_000);
    expect(resolveContextTokens({ cfg, agentCfg: {}, provider: "openai", model: "terra" })).toBe(372_000);
    expect(resolveContextTokens({ cfg, agentCfg: undefined, provider: "openai", model: "terra" })).toBe(372_000);
  });

  it("an unknown model falls back to the default, still under the cap", () => {
    expect(resolveContextTokens({ agentCfg: {}, provider: "nowhere", model: "nope-not-a-model" })).toBe(
      DEFAULT_CONTEXT_TOKENS,
    );
    expect(
      resolveContextTokens({ agentCfg: { contextTokens: 50_000 }, provider: "nowhere", model: "nope-not-a-model" }),
    ).toBe(50_000);
  });

  it("a non-positive cap is ignored rather than zeroing the window", () => {
    expect(
      resolveContextTokens({
        cfg: configuredWindow(372_000),
        agentCfg: { contextTokens: 0 },
        provider: "openai",
        model: "terra",
      }),
    ).toBe(372_000);
  });
});

/**
 * Task #143. This reader asked `lookupContextTokens` for the bare model id, so
 * a per-model parameter never reached it: the runner, the session row and the
 * gauge said one window while /status and the context report said another. It
 * now goes through the model-aware resolver. The context-1m beta that task
 * found is gone (2026-09-24): every current Claude row with a 1M window serves
 * it natively, so `context1m` changes nothing, and the cap still bounds.
 */
describe("resolveContextTokens reads the row's own window, and the cap bounds it", () => {
  const wide = realCatalogue.where(
    "an anthropic row with a 1M window",
    (row) => row.provider === "anthropic" && (row.contextWindow ?? 0) >= 1_000_000,
  );
  const withContext1m = {
    agents: { defaults: { models: { [wide.ref]: { params: { context1m: true } } } } },
  } as never as PlayerOneConfig;

  it("reports the row's own window, and context1m changes nothing", () => {
    for (const cfg of [withContext1m, {} as PlayerOneConfig]) {
      expect(resolveContextTokens({ cfg, agentCfg: {}, provider: wide.provider, model: wide.id })).toBe(
        wide.row.contextWindow,
      );
    }
  });

  it("the cap still bounds the row", () => {
    expect(
      resolveContextTokens({
        cfg: withContext1m,
        agentCfg: { contextTokens: 400_000 },
        provider: wide.provider,
        model: wide.id,
      }),
    ).toBe(400_000);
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
        contextTokensCap: 1_000_000,
      }),
    ).toBe(372_000);
  });

  it("a cap below the configured window caps it", () => {
    expect(
      statusSummaryRuntime.resolveContextTokensForModel({
        cfg,
        provider: "openai",
        model: "terra",
        contextTokensCap: 100_000,
      }),
    ).toBe(100_000);
  });
});
