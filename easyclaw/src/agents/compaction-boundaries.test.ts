import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import {
  COMPACTOR_HEADROOM_TOKENS,
  MINIMUM_WARNING_GAP_TOKENS,
  resolveCompactionBoundaries,
  WARNING_REARM_WINDOW_RATIO,
  WARNING_WINDOW_RATIO,
} from "./compaction-boundaries.js";

function resolveForWindow(contextWindowTokens: number) {
  return resolveCompactionBoundaries({
    cfg: undefined,
    provider: "test",
    model: `window-${contextWindowTokens}`,
    modelContextWindow: contextWindowTokens,
    effectiveContextWindowTokens: contextWindowTokens, // secret-scan-ok
    compactionReserveTokens: 20_000,
  });
}

describe("resolveCompactionBoundaries", () => {
  it.each([
    [16_000, 0, 0],
    [32_000, 12_000, 2_000],
    [64_000, 44_000, 34_000],
    [128_000, 108_000, 98_000],
    [200_000, 180_000, 170_000],
    [1_000_000, 980_000, 900_000],
  ])(
    "resolves the interim trigger and warning boundary for a %i-token window",
    (window, trigger, warning) => {
      expect(resolveForWindow(window)).toMatchObject({
        contextWindowTokens: window,
        compactionTriggerTokens: trigger,
        warningBoundaryTokens: warning,
      });
    },
  );

  it("uses the uncapped configured model window while deriving the trigger from the effective window", () => {
    expect(
      resolveCompactionBoundaries({
        cfg: {
          models: {
            providers: {
              test: { models: [{ id: "large", contextWindow: 200_000 }] },
            },
          },
        } as unknown as OpenClawConfig,
        provider: "test",
        model: "large",
        modelContextWindow: 128_000,
        effectiveContextWindowTokens: 128_000,
        compactionReserveTokens: 20_000,
      }),
    ).toMatchObject({
      contextWindowTokens: 200_000,
      compactionTriggerTokens: 108_000,
      warningBoundaryTokens: 98_000,
    });
  });

  it("clamps a custom trigger to a non-negative warning boundary", () => {
    expect(
      resolveCompactionBoundaries({
        cfg: undefined,
        provider: "test",
        model: "custom",
        modelContextWindow: 200_000,
        effectiveContextWindowTokens: 200_000,
        compactionReserveTokens: 20_000,
        compactionTriggerTokens: 5_000,
      }),
    ).toMatchObject({
      compactionTriggerTokens: 5_000,
      warningBoundaryTokens: 0,
    });
  });

  it("clamps a configured trigger to the latest safe model-relative threshold", () => {
    expect(
      resolveCompactionBoundaries({
        cfg: undefined,
        provider: "test",
        model: "custom-too-late",
        modelContextWindow: 128_000,
        effectiveContextWindowTokens: 128_000,
        compactionReserveTokens: 20_000,
        compactionTriggerTokens: 200_000,
      }),
    ).toMatchObject({
      compactionTriggerTokens: 108_000,
      warningBoundaryTokens: 98_000,
      reasons: expect.arrayContaining([
        "compaction_trigger:configured_clamped_to_effective_window_minus_reserve",
      ]),
    });
  });

  it("returns the typed OpenAI server suppression without changing the policy values", () => {
    expect(
      resolveCompactionBoundaries({
        cfg: undefined,
        provider: "openai",
        model: "gpt-test",
        modelContextWindow: 200_000,
        effectiveContextWindowTokens: 200_000,
        compactionReserveTokens: 20_000,
        openAIResponsesServerCompactionEnabled: true,
      }),
    ).toMatchObject({
      suppression: "openai_server",
      compactionTriggerTokens: 180_000,
      warningBoundaryTokens: 170_000,
    });
  });

  it("uses the 90 percent boundary alone when automatic compaction is disabled", () => {
    expect(
      resolveCompactionBoundaries({
        cfg: undefined,
        provider: "test",
        model: "manual-only",
        modelContextWindow: 200_000,
        effectiveContextWindowTokens: 200_000,
        compactionReserveTokens: 20_000,
        automaticCompactionEnabled: false,
      }),
    ).toMatchObject({
      compactionTriggerTokens: 180_000,
      warningBoundaryTokens: 180_000,
    });
  });

  it("exports the locked policy constants", () => {
    expect(WARNING_WINDOW_RATIO).toBe(0.9);
    expect(MINIMUM_WARNING_GAP_TOKENS).toBe(10_000);
    expect(WARNING_REARM_WINDOW_RATIO).toBe(0.05);
    expect(COMPACTOR_HEADROOM_TOKENS).toBe(1_000);
  });
});
