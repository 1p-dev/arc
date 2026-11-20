import type { AgentTool } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import {
  COMPACTION_WARNING_LEAD_RATIO,
  COMPACTION_WARNING_MIN_LEAD_MAX_RATIO,
  COMPACTION_WARNING_MIN_LEAD_TOKENS,
  COMPACTOR_HEADROOM_TOKENS,
  DEFAULT_CHECKPOINT_OUTPUT_ALLOWANCE_TOKENS,
  estimateCompactionImmutablePromptTokens,
  providerImmutablePrefixTokens,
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
    [32_000, 12_000, 10_800],
    [64_000, 44_000, 39_600],
    [128_000, 108_000, 98_000],
    [200_000, 180_000, 170_000],
    [1_000_000, 980_000, 950_600],
  ])("resolves the interim trigger and warning boundary for a %i-token window", (window, trigger, warning) => {
    expect(resolveForWindow(window)).toMatchObject({
      contextWindowTokens: window,
      compactionTriggerTokens: trigger,
      warningBoundaryTokens: warning,
    });
  });

  it("uses the uncapped configured model window while deriving the trigger from the effective window", () => {
    expect(
      resolveCompactionBoundaries({
        cfg: {
          models: {
            providers: {
              test: { models: [{ id: "large", contextWindow: 200_000 }] },
            },
          },
        } as unknown as PlayerOneConfig,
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

  it("a small custom trigger's lead is capped at a tenth of it, so the 10,000-token floor does not swallow its warning", () => {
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
      warningBoundaryTokens: 4_500,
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
      reasons: expect.arrayContaining(["compaction_trigger:configured_clamped_to_effective_window_minus_reserve"]),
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
      warningBoundaryTokens: 28_800,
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
    // Claude costs ~2.5 chars per token, so the fixed 4 under-states the
    // prompt by ~38% -- the direction that keeps too much and overflows.
    expect(
      estimateCompactionImmutablePromptTokens({
        systemPrompt: finalSystemPrompt,
        tools,
        charsPerToken: 2.5,
      }),
    ).toBe(Math.ceil(finalSystemPrompt.length / 2.5) + Math.ceil(JSON.stringify(tools).length / 2.5));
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
    expect(finalBoundaries.compactionTriggerTokens).toBeGreaterThan(baseBoundaries.compactionTriggerTokens);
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
      warningBoundaryTokens: 57_600,
      reasons: expect.arrayContaining([
        "compaction_trigger:managed_physical_window",
        "compaction_viability:provider_output_allowance_guard",
      ]),
    });
  });

  it.each([
    // A point too small for the 10,000-token floor: a tenth of it is the lead, never more.
    { window: 32_000, lead: 3_200 },
    { window: 64_000, lead: 6_400 },
    { window: 99_999, lead: 9_999 },
    // The floor: 10,000 tokens, for a point from 100,000 up to where 3% of it passes 10,000.
    { window: 100_000, lead: 10_000 },
    { window: 200_000, lead: 10_000 },
    { window: 333_333, lead: 10_000 },
    // Beyond that the share is the lead.
    { window: 400_000, lead: 12_000 },
    { window: 1_000_000, lead: 30_000 },
  ])("the warning comes $lead tokens before the compaction point on a $window-token window", ({ window, lead }) => {
    const resolved = resolveCompactionBoundaries({
      cfg: undefined,
      provider: "test",
      model: `managed-${window}`,
      modelContextWindow: window,
      effectiveContextWindowTokens: window,
      compactionReserveTokens: 20_000,
      managedCompaction: true,
      estimatedImmutablePromptTokens: 20_000,
      compactionKeepRecentTokens: 5_000,
    });
    expect(resolved).toMatchObject({
      contextWindowTokens: window,
      compactionTriggerTokens: window,
      warningBoundaryTokens: window - lead,
      reasons: expect.arrayContaining(["warning:trigger_lead"]),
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
      warningBoundaryTokens: 50_400,
      reasons: expect.arrayContaining(["compaction_trigger:configured_raised_to_model_relative_viability_floor"]),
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
      warningBoundaryTokens: 54_000,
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
      warningBoundaryTokens: 37_800,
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
      warningBoundaryTokens: 28_800,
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
      warningBoundaryTokens: 28_710,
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
      warningBoundaryTokens: 14_400,
      reasons: expect.not.arrayContaining(["compaction_viability:base_prompt_exceeds_model_window"]),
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
      warningBoundaryTokens: 170_000,
    });
  });

  it("warns the same lead before the physical window when automatic compaction is disabled", () => {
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
      warningBoundaryTokens: 190_000,
      reasons: expect.arrayContaining(["warning:physical_window_lead_auto_compaction_disabled"]),
    });
  });

  it("exports the locked policy constants", () => {
    expect(COMPACTION_WARNING_LEAD_RATIO).toBe(0.03);
    expect(COMPACTION_WARNING_MIN_LEAD_TOKENS).toBe(10_000);
    expect(COMPACTION_WARNING_MIN_LEAD_MAX_RATIO).toBe(0.1);
    expect(WARNING_REARM_WINDOW_RATIO).toBe(0.05);
    expect(COMPACTOR_HEADROOM_TOKENS).toBe(1_000);
    expect(DEFAULT_CHECKPOINT_OUTPUT_ALLOWANCE_TOKENS).toBe(10_000);
  });
});

/**
 * The fixed prompt the size after compaction counts, read off the thread's
 * first reply. It read only the cache halves, so a thread whose first reply
 * came from an OpenAI model counted 8,192 of a 60k prompt, or nothing, and the
 * gauge after compaction showed 14k and 5k when the next request measured 66k
 * and 64k (mai, 2026-11-04 and 2026-11-05).
 */
describe("providerImmutablePrefixTokens", () => {
  const user = { role: "user" };
  /** Characters per token by model: a denser tokeniser for the Claude model. */
  const charsPerToken = (model: { provider: string; id: string }) => (model.provider === "anthropic" ? 2.5 : 4.5);
  const onOpus = { to: { provider: "anthropic", id: "claude-opus-5-5" }, charsPerToken };

  it("counts the whole first request where the provider caches implicitly and reports only what it read", () => {
    const messages = [
      user,
      {
        role: "assistant",
        provider: "openai-codex",
        model: "gpt-6-sol",
        usage: { input: 24_119, cacheRead: 8_192, cacheWrite: 0 },
      },
      { role: "assistant", provider: "openai-codex", model: "gpt-6-sol", usage: { input: 900, cacheRead: 40_000 } },
    ];
    expect(providerImmutablePrefixTokens(messages)).toBe(32_311);
    // Nothing cached at all on the first reply still counts the request.
    expect(providerImmutablePrefixTokens([{ role: "assistant", usage: { input: 31_000, cacheRead: 0 } }])).toBe(31_000);
  });

  it("counts the cache write where the provider writes the cache explicitly", () => {
    expect(
      providerImmutablePrefixTokens([
        {
          role: "assistant",
          provider: "anthropic",
          model: "claude-opus-5-5",
          usage: { input: 12, cacheRead: 0, cacheWrite: 59_800 },
        },
      ]),
    ).toBe(59_812);
  });

  it("carries a count from another model's tokeniser into the one the thread runs on now", () => {
    const messages = [
      { role: "assistant", provider: "openai-codex", model: "gpt-6-sol", usage: { input: 24_119, cacheRead: 8_192 } },
    ];
    expect(providerImmutablePrefixTokens(messages, onOpus)).toBe(Math.ceil((32_311 * 4.5) / 2.5));
    // Measured on the model it runs on: no conversion.
    const sameModel = [
      { role: "assistant", provider: "anthropic", model: "claude-opus-5-5", usage: { cacheWrite: 60_000 } },
    ];
    expect(providerImmutablePrefixTokens(sameModel, onOpus)).toBe(60_000);
    // A turn that does not say which model measured it is taken as it is.
    expect(providerImmutablePrefixTokens([{ role: "assistant", usage: { input: 30_000 } }], onOpus)).toBe(30_000);
  });

  it("answers nothing rather than a zero when no reply measured any input", () => {
    expect(providerImmutablePrefixTokens([user])).toBeUndefined();
    expect(
      providerImmutablePrefixTokens([{ role: "assistant", usage: { input: 0, cacheRead: 0, cacheWrite: 0 } }]),
    ).toBeUndefined();
    expect(
      providerImmutablePrefixTokens([{ role: "assistant", usage: { input: Number.NaN, cacheRead: -5 } }]),
    ).toBeUndefined();
  });
});
