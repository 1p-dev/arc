import type { AgentTool } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import {
  COMPACTION_WARNING_LEAD_TOKENS,
  COMPACTOR_HEADROOM_TOKENS,
  DEFAULT_CHECKPOINT_OUTPUT_ALLOWANCE_TOKENS,
  estimateCompactionImmutablePromptTokens,
  resolveCompactionBoundaries,
  WARNING_REARM_WINDOW_RATIO,
} from "./compaction-boundaries.js";
import {
  composeSystemPromptTerminalContext,
  composeSystemPromptWithHookContext,
} from "./pi-embedded-runner/run/attempt.thread-helpers.js";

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
    [32_000, 12_000, 7_000],
    [64_000, 44_000, 39_000],
    [128_000, 108_000, 103_000],
    [200_000, 180_000, 175_000],
    [1_000_000, 980_000, 975_000],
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
      warningBoundaryTokens: 103_000,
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
      warningBoundaryTokens: 103_000,
      reasons: expect.arrayContaining([
        "compaction_trigger:configured_clamped_to_effective_window_minus_reserve",
      ]),
    });
  });

  it("defers a tight-window trigger until compaction can replace a checkpoint reductively", () => {
    expect(
      resolveCompactionBoundaries({
        cfg: undefined,
        provider: "test",
        model: "tight-32k",
        modelContextWindow: 32_000,
        effectiveContextWindowTokens: 32_000,
        compactionReserveTokens: 16_384,
        managedCompaction: true,
        estimatedImmutablePromptTokens: 16_584,
        compactionKeepRecentTokens: 20_000,
      }),
    ).toMatchObject({
      compactionTriggerTokens: 32_000,
      warningBoundaryTokens: 27_000,
      reasons: expect.arrayContaining([
        "compaction_trigger:managed_physical_window",
        "compaction_viability:provider_output_allowance_guard",
        "compaction_viability:latest_safe_cap_applied",
      ]),
      diagnostics: {
        contextWindowTokens: 32_000,
        estimatedImmutablePromptTokens: 16_584,
        retainedHistoryTargetTokens: 20_000,
        checkpointAllowanceTokens: 10_000,
        replyHeadroomTokens: 0,
        minimumSavingsTokens: 1_000,
        compactionTriggerTokens: 32_000,
        reasons: expect.arrayContaining([
          "compaction_trigger:managed_physical_window",
          "compaction_viability:latest_safe_cap_applied",
        ]),
      },
    });
  });

  it("uses a configured checkpoint allowance in the viability floor", () => {
    expect(
      resolveCompactionBoundaries({
        cfg: undefined,
        provider: "test",
        model: "custom-checkpoint-allowance",
        modelContextWindow: 64_000,
        effectiveContextWindowTokens: 64_000,
        compactionReserveTokens: 20_000,
        managedCompaction: true,
        estimatedImmutablePromptTokens: 20_000,
        compactionKeepRecentTokens: 20_000,
        checkpointOutputAllowanceTokens: 6_000,
        compactionTriggerTokens: 40_000,
      }),
    ).toMatchObject({
      compactionTriggerTokens: 47_000,
      diagnostics: {
        checkpointAllowanceTokens: 6_000,
        compactionTriggerTokens: 47_000,
      },
    });
  });

  it("uses the final hook-adjusted prompt and complete offered tools for viability", () => {
    const withContextEngine = `context-engine:${"c".repeat(8_000)}\n\nbase system`;
    const withHookContext = composeSystemPromptWithHookContext({
      baseSystemPrompt: withContextEngine,
      prependSystemContext: `hook-prepend:${"p".repeat(4_000)}`,
      appendSystemContext: `hook-append:${"a".repeat(4_000)}`,
    });
    expect(withHookContext).toBeDefined();
    const finalSystemPrompt = composeSystemPromptTerminalContext({
      baseSystemPrompt: withHookContext ?? "",
      standingSystemContext: "mid-turn guidance",
      finalSystemContext: `hook-final:${"f".repeat(4_000)}`,
    });
    const tools = [
      {
        name: "lookup_plan_state",
        label: "Lookup plan state",
        description: `Long offered-tool description ${"d".repeat(12_000)}`,
        parameters: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"],
          additionalProperties: false,
        },
        execute: () => Promise.resolve({ content: [] }),
      } as unknown as AgentTool,
    ];

    // The compacting family's currency, when the caller knows it: a 4.7+
    // Claude costs ~2.9 chars per token, so the fixed 4 under-states the
    // prompt by ~28% -- the direction that keeps too much and overflows.
    expect(
      estimateCompactionImmutablePromptTokens({
        systemPrompt: finalSystemPrompt,
        tools,
        charsPerToken: 2.9,
      }),
    ).toBe(
      Math.ceil(finalSystemPrompt.length / 2.9) + Math.ceil(JSON.stringify(tools).length / 2.9),
    );
    expect(
      estimateCompactionImmutablePromptTokens({
        systemPrompt: finalSystemPrompt,
        tools,
        charsPerToken: 0,
      }),
    ).toBe(Math.ceil(finalSystemPrompt.length / 4) + Math.ceil(JSON.stringify(tools).length / 4));

    const estimatedImmutablePromptTokens =
      /* secret-scan-ok -- token count */ estimateCompactionImmutablePromptTokens({
        systemPrompt: finalSystemPrompt,
        tools,
      });
    expect(estimatedImmutablePromptTokens).toBe(
      Math.ceil(finalSystemPrompt.length / 4) + Math.ceil(JSON.stringify(tools).length / 4),
    );
    expect(estimatedImmutablePromptTokens).toBeGreaterThan(
      estimateCompactionImmutablePromptTokens({
        systemPrompt: "base system",
        tools,
      }),
    );
    expect(estimatedImmutablePromptTokens).toBeGreaterThan(
      estimateCompactionImmutablePromptTokens({
        systemPrompt: finalSystemPrompt,
        tools: [{ ...tools[0], name: "x", description: "" }],
      }),
    );

    const commonBoundaryParams = {
      cfg: undefined,
      provider: "test",
      model: "tight-32k",
      modelContextWindow: 32_000,
      effectiveContextWindowTokens: 32_000,
      compactionReserveTokens: 16_384,
      managedCompaction: true,
      compactionKeepRecentTokens: 10_000,
      compactionTriggerTokens: 0,
    };
    const finalBoundaries = resolveCompactionBoundaries({
      ...commonBoundaryParams,
      estimatedImmutablePromptTokens,
    });
    const baseBoundaries = resolveCompactionBoundaries({
      ...commonBoundaryParams,
      estimatedImmutablePromptTokens:
        /* secret-scan-ok -- token count */ estimateCompactionImmutablePromptTokens({
          systemPrompt: "base system",
          tools: [],
        }),
    });
    expect(finalBoundaries.compactionTriggerTokens).toBeGreaterThan(
      baseBoundaries.compactionTriggerTokens,
    );
  });

  it("re-resolves the managed trigger when the immutable tool prefix grows", () => {
    const common = {
      cfg: undefined,
      provider: "test",
      model: "dynamic-tools-64k",
      modelContextWindow: 64_000,
      effectiveContextWindowTokens: 64_000,
      compactionReserveTokens: 20_000,
      managedCompaction: true,
      compactionKeepRecentTokens: 20_000,
      compactionTriggerTokens: 1,
    };

    const initial = resolveCompactionBoundaries({
      ...common,
      estimatedImmutablePromptTokens: 10_000,
    });
    const afterToolLoad = resolveCompactionBoundaries({
      ...common,
      estimatedImmutablePromptTokens: 20_000,
    });

    expect(initial.compactionTriggerTokens).toBe(41_000);
    expect(afterToolLoad).toMatchObject({
      compactionTriggerTokens: 51_000,
      diagnostics: {
        estimatedImmutablePromptTokens: 20_000,
        compactionTriggerTokens: 51_000,
      },
    });
  });

  it("ignores the Pi reserve for the default managed trigger", () => {
    expect(
      resolveCompactionBoundaries({
        cfg: undefined,
        provider: "test",
        model: "roomy-64k",
        modelContextWindow: 64_000,
        effectiveContextWindowTokens: 64_000,
        compactionReserveTokens: 20_000,
        managedCompaction: true,
        estimatedImmutablePromptTokens: 10_000,
        compactionKeepRecentTokens: 20_000,
      }),
    ).toMatchObject({
      compactionTriggerTokens: 64_000,
      warningBoundaryTokens: 59_000,
      reasons: expect.arrayContaining([
        "compaction_trigger:managed_physical_window",
        "compaction_viability:provider_output_allowance_guard",
      ]),
    });
  });

  it("warns 5,000 tokens before a 200,000-token managed physical boundary", () => {
    expect(
      resolveCompactionBoundaries({
        cfg: undefined,
        provider: "test",
        model: "managed-200k",
        modelContextWindow: 200_000,
        effectiveContextWindowTokens: 200_000,
        compactionReserveTokens: 20_000,
        managedCompaction: true,
        estimatedImmutablePromptTokens: 20_000,
        compactionKeepRecentTokens: 5_000,
      }),
    ).toMatchObject({
      contextWindowTokens: 200_000,
      compactionTriggerTokens: 200_000,
      warningBoundaryTokens: 195_000,
    });
  });

  it("raises an explicitly early trigger to the model-relative viability floor", () => {
    expect(
      resolveCompactionBoundaries({
        cfg: undefined,
        provider: "test",
        model: "tight-custom",
        modelContextWindow: 64_000,
        effectiveContextWindowTokens: 64_000,
        compactionReserveTokens: 20_000,
        managedCompaction: true,
        estimatedImmutablePromptTokens: 25_000,
        compactionKeepRecentTokens: 20_000,
        compactionTriggerTokens: 30_000,
      }),
    ).toMatchObject({
      compactionTriggerTokens: 56_000,
      warningBoundaryTokens: 51_000,
      reasons: expect.arrayContaining([
        "compaction_trigger:configured_raised_to_model_relative_viability_floor",
      ]),
    });
  });

  it("honors an explicitly late trigger when it remains viable", () => {
    expect(
      resolveCompactionBoundaries({
        cfg: undefined,
        provider: "test",
        model: "tight-custom-late",
        modelContextWindow: 64_000,
        effectiveContextWindowTokens: 64_000,
        compactionReserveTokens: 20_000,
        managedCompaction: true,
        estimatedImmutablePromptTokens: 25_000,
        compactionKeepRecentTokens: 20_000,
        compactionTriggerTokens: 60_000,
      }),
    ).toMatchObject({
      compactionTriggerTokens: 60_000,
      warningBoundaryTokens: 55_000,
      reasons: expect.arrayContaining(["compaction_trigger:configured"]),
    });
  });

  it("honors an explicitly earlier trigger when it remains above the viability floor", () => {
    expect(
      resolveCompactionBoundaries({
        cfg: undefined,
        provider: "test",
        model: "roomy-custom",
        modelContextWindow: 64_000,
        effectiveContextWindowTokens: 64_000,
        compactionReserveTokens: 20_000,
        managedCompaction: true,
        estimatedImmutablePromptTokens: 10_000,
        compactionKeepRecentTokens: 20_000,
        compactionTriggerTokens: 42_000,
      }),
    ).toMatchObject({
      compactionTriggerTokens: 42_000,
      warningBoundaryTokens: 37_000,
      reasons: expect.arrayContaining(["compaction_trigger:configured"]),
    });
  });

  it("does not impose reply headroom on the managed physical trigger", () => {
    expect(
      resolveCompactionBoundaries({
        cfg: undefined,
        provider: "test",
        model: "low-reserve",
        modelContextWindow: 32_000,
        effectiveContextWindowTokens: 32_000,
        compactionReserveTokens: 100,
        managedCompaction: true,
        estimatedImmutablePromptTokens: 10_000,
        compactionKeepRecentTokens: 10_000,
      }),
    ).toMatchObject({
      compactionTriggerTokens: 32_000,
      warningBoundaryTokens: 27_000,
    });
  });

  it("keeps Pi-native low-reserve boundaries aligned with Pi", () => {
    const resolved = resolveCompactionBoundaries({
      cfg: undefined,
      provider: "test",
      model: "pi-native-low-reserve",
      modelContextWindow: 32_000,
      effectiveContextWindowTokens: 32_000,
      compactionReserveTokens: 100,
    });

    expect(resolved).toMatchObject({
      compactionTriggerTokens: 31_900,
      warningBoundaryTokens: 26_900,
    });
    expect(resolved.diagnostics).toBeUndefined();
  });

  it("lets the provider confirm a mandatory prompt that still fits physically", () => {
    expect(
      resolveCompactionBoundaries({
        cfg: undefined,
        provider: "test",
        model: "impossible-16k",
        modelContextWindow: 16_000,
        effectiveContextWindowTokens: 16_000,
        compactionReserveTokens: 16_384,
        managedCompaction: true,
        estimatedImmutablePromptTokens: 15_000,
        compactionKeepRecentTokens: 20_000,
      }),
    ).toMatchObject({
      compactionTriggerTokens: 16_000,
      warningBoundaryTokens: 11_000,
      reasons: expect.not.arrayContaining([
        "compaction_viability:base_prompt_exceeds_model_window",
      ]),
    });
  });

  it("marks a managed mandatory prompt that fills the physical window", () => {
    expect(
      resolveCompactionBoundaries({
        cfg: undefined,
        provider: "test",
        model: "impossible-16k",
        modelContextWindow: 16_000,
        effectiveContextWindowTokens: 16_000,
        compactionReserveTokens: 16_384,
        managedCompaction: true,
        estimatedImmutablePromptTokens: 16_000,
        compactionKeepRecentTokens: 20_000,
      }),
    ).toMatchObject({
      compactionTriggerTokens: 16_000,
      impossibleFitReason: "base_prompt_exceeds_model_window",
      reasons: expect.arrayContaining(["compaction_viability:base_prompt_exceeds_model_window"]),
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
      warningBoundaryTokens: 175_000,
    });
  });

  it("warns 5,000 tokens before the physical window when automatic compaction is disabled", () => {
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
      warningBoundaryTokens: 195_000,
    });
  });

  it("exports the locked policy constants", () => {
    expect(COMPACTION_WARNING_LEAD_TOKENS).toBe(5_000);
    expect(WARNING_REARM_WINDOW_RATIO).toBe(0.05);
    expect(COMPACTOR_HEADROOM_TOKENS).toBe(1_000);
    expect(DEFAULT_CHECKPOINT_OUTPUT_ALLOWANCE_TOKENS).toBe(10_000);
  });
});
