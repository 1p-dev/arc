import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type Context, type Model } from "@earendil-works/pi-ai";
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options";
import { afterEach, describe, expect, it, vi } from "vitest";
import { curatedCanonicalContextWindowMatch } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveCompactionBoundaries, type CompactionBoundaries } from "./compaction-boundaries.js";
import { scanCompactionGeneration } from "./compaction-generation.js";
import {
  createPlayerOneCompactionContinuationGate,
  createPlayerOneCompactionScheduler,
} from "./compaction-scheduler.js";
import { describeContextFill } from "./compaction-warning.js";
import { MODEL_CONTEXT_TOKEN_CACHE } from "./context-cache.js";
import { buildContextNoticeText, decideContextNotice } from "./context-notices.js";
import { isConfiguredProviderModelWindowUnknown, resolveContextWindowInfo } from "./context-window-guard.js";
import {
  applyDiscoveredContextWindows,
  resetContextWindowCacheForTest,
  resolveContextTokensForModel,
} from "./context.js";
import { __testing as compactTesting } from "./pi-embedded-runner/compact.js";
import { wrapStreamFnOutputAllowanceGuard } from "./pi-embedded-runner/output-allowance-guard.js";
import { sanitizeEnrichedRouterModels } from "./pi-model-discovery.js";
import { clearDiscoveredModelMetadata, setDiscoveredModelMetadata } from "./providers/discovered-model-metadata.js";

describe("custom model context window resolution and compaction agreement", () => {
  afterEach(() => {
    clearDiscoveredModelMetadata();
    resetContextWindowCacheForTest();
  });

  it("ignores fabricated 128k placeholder on a discovered custom model and resolves its curated catalogue window", () => {
    setDiscoveredModelMetadata("1p-provider-openai", "gemini-4-neon-xhigh", {
      contextWindowKnown: false,
    });

    const info = resolveContextWindowInfo({
      cfg: undefined,
      provider: "1p-provider-openai",
      modelId: "gemini-4-neon-xhigh",
      modelContextWindow: 128_000,
      defaultTokens: 200_000,
    });

    expect(info.tokens).toBe(1_048_576);
    expect(info.source).toBe("catalog");
    expect((info as { estimated?: boolean }).estimated).not.toBe(true);

    // applyDiscoveredContextWindows must not poison the shared lookup cache with the fabricated 128k placeholder.
    applyDiscoveredContextWindows({
      cache: MODEL_CONTEXT_TOKEN_CACHE,
      models: [{ provider: "1p-provider-openai", id: "gemini-4-neon-xhigh", contextWindow: 128_000 }],
    });
    expect(
      resolveContextTokensForModel({
        cfg: undefined,
        provider: "1p-provider-openai",
        model: "gemini-4-neon-xhigh",
        allowAsyncLoad: false,
      }),
    ).toBe(1_048_576);
  });

  it("honors an explicit 1M configured custom model window over a 128k discovered placeholder", () => {
    setDiscoveredModelMetadata("1p-provider-openai", "custom-1m-model", {
      contextWindowKnown: false,
    });
    const cfg = {
      models: {
        providers: {
          "1p-provider-openai": {
            baseUrl: "https://providers.1p.dev/v1",
            models: [
              {
                id: "custom-1m-model",
                name: "Custom 1M",
                reasoning: true,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 1_000_000,
                maxTokens: 64_000,
              },
            ],
          },
        },
      },
    } satisfies PlayerOneConfig;

    const info = resolveContextWindowInfo({
      cfg,
      provider: "1p-provider-openai",
      modelId: "custom-1m-model",
      modelContextWindow: 128_000,
      defaultTokens: 200_000,
    });
    expect(info).toMatchObject({ tokens: 1_000_000, source: "modelsConfig" });
    expect(
      resolveContextTokensForModel({
        cfg,
        provider: "1p-provider-openai",
        model: "custom-1m-model",
        allowAsyncLoad: false,
      }),
    ).toBe(1_000_000);

    const boundaries = resolveCompactionBoundaries({
      cfg,
      provider: "1p-provider-openai",
      model: "custom-1m-model",
      modelContextWindow: 128_000,
      effectiveContextWindowTokens: info.tokens, // secret-scan-ok -- token count
      compactionReserveTokens: 20_000,
      managedCompaction: true,
      estimatedImmutablePromptTokens: 100_000,
      compactionKeepRecentTokens: 5_000,
      compactionTriggerTokens: 955_000,
    });
    expect(boundaries.contextWindowTokens).toBe(1_000_000);
    expect(boundaries.compactionTriggerTokens).toBe(955_000);
  });

  it("falls back to an estimated safe default (not 128k) when a discovered model window truly cannot be known", () => {
    setDiscoveredModelMetadata("custom-local", "mystery-private-llm", {
      contextWindowKnown: false,
    });

    const info = resolveContextWindowInfo({
      cfg: undefined,
      provider: "custom-local",
      modelId: "mystery-private-llm",
      modelContextWindow: 128_000,
      defaultTokens: 200_000,
    });

    expect(info.tokens).toBe(200_000);
    expect(info.source).toBe("default");
    expect((info as { estimated?: boolean }).estimated).toBe(true);

    // Curated models stay unchanged.
    const curated = resolveContextWindowInfo({
      cfg: undefined,
      provider: "anthropic",
      modelId: "claude-haiku-5-5",
      modelContextWindow: 200_000,
      defaultTokens: 200_000,
    });
    expect(curated.tokens).toBe(200_000);
    expect(curated.source).toBe("model");
    expect((curated as { estimated?: boolean }).estimated).toBeUndefined();
  });

  it("marks notices as using an estimated window when contextWindowEstimated is true", () => {
    const boundaries = {
      contextWindowTokens: 200_000,
      compactionTriggerTokens: 190_000,
      contextWindowEstimated: true,
    } as CompactionBoundaries;

    const text = describeContextFill(150_000, boundaries);
    expect(text).toContain("estimated 200,000");
  });

  it("does not fire output_allowance_exhausted against an estimated default window", () => {
    const model: Model<"openai-completions"> = {
      id: "mystery-private-llm",
      name: "Mystery",
      api: "openai-completions",
      provider: "custom-local",
      baseUrl: "https://example.invalid",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8_000,
      maxTokens: 2_048,
    };
    const boundaries = {
      contextWindowTokens: 8_000,
      warningBoundaryTokens: 7_000,
      compactionTriggerTokens: 8_000,
      contextWindowEstimated: true,
      reasons: [],
    } as CompactionBoundaries;
    const scheduler = createPlayerOneCompactionScheduler({ boundaries });
    const providerCall = vi.fn<StreamFn>(() => createAssistantMessageEventStream());
    const wrapped = wrapStreamFnOutputAllowanceGuard(providerCall, {
      getScheduler: () => scheduler,
      getBoundaries: () => boundaries,
    });
    const largeContext: Context = { systemPrompt: "x".repeat(32_000), messages: [] };

    expect(() => wrapped(model, largeContext, { maxTokens: 2_048 })).not.toThrow();
    expect(providerCall).toHaveBeenCalledOnce();
    expect(scheduler.getPendingRequest()).toBeUndefined();
    // P2: estimated-window requests must pass pi-ai's unknown sentinel (contextWindow: 0)
    // so buildBaseOptions / clampMaxTokensToContext does not clamp max_tokens to 1.
    const forwardedModel = providerCall.mock.calls[0]?.[0] as Model<"openai-completions">;
    expect(forwardedModel.contextWindow).toBe(0);
    expect(clampMaxTokensToContext(forwardedModel, largeContext, 2_048)).toBe(2_048);
  });

  it("compares output_allowance_exhausted on the same whole-prompt basis and fails closed when tokensAfter is undefined", () => {
    // Same-basis whole-prompt tokensBefore: 100k immutable + 80k transcript = 180k -> 115k after (15k transcript)
    // is genuinely reductive and must resume rather than falsely aborting as impossible_fit.
    const wholeBefore = compactTesting.resolveWholePromptTokensBefore({
      observedTokenCount: undefined,
      fullSessionTokensBefore: 80_000,
      immutablePromptTokens: 100_000, // secret-scan-ok -- token count
      fallbackTokensBefore: 80_000,
    });
    expect(wholeBefore).toBe(180_000);
    const reductiveGate = createPlayerOneCompactionContinuationGate();
    expect(
      reductiveGate.resolvePausedCompaction({
        ok: true,
        compacted: true,
        cause: "output_allowance_exhausted",
        tokensBefore: wholeBefore,
        tokensAfter: 115_000,
        triggerTokens: 150_000, // secret-scan-ok -- token count
      }),
    ).toEqual({ action: "resume_after_compaction" });

    // Non-reductive compaction where >10% transcript growth drops tokensAfter to undefined:
    // explicit nonReductive stops immediately.
    const grownGate = createPlayerOneCompactionContinuationGate();
    expect(
      grownGate.resolvePausedCompaction({
        ok: true,
        compacted: true,
        cause: "output_allowance_exhausted",
        tokensBefore: 180_000,
        tokensAfter: undefined,
        nonReductive: true,
        triggerTokens: 150_000, // secret-scan-ok -- token count
      }),
    ).toEqual({ action: "impossible_fit", reason: "base_prompt_exceeds_model_window" });

    // Even without explicit nonReductive, repeated output_allowance_exhausted with undefined
    // tokensAfter fails closed instead of looping forever.
    const unknownAfterGate = createPlayerOneCompactionContinuationGate();
    expect(
      unknownAfterGate.resolvePausedCompaction({
        ok: true,
        compacted: true,
        cause: "output_allowance_exhausted",
        tokensBefore: 180_000,
        tokensAfter: undefined,
        triggerTokens: 150_000, // secret-scan-ok -- token count
      }),
    ).toEqual({ action: "resume_after_compaction" });
    expect(
      unknownAfterGate.resolvePausedCompaction({
        ok: true,
        compacted: true,
        cause: "output_allowance_exhausted",
        tokensBefore: 180_000,
        tokensAfter: undefined,
        triggerTokens: 150_000, // secret-scan-ok -- token count
      }),
    ).toEqual({ action: "impossible_fit", reason: "base_prompt_exceeds_model_window" });
  });

  it("ignores contextWindowKnown: false on inline models.providers entries and marks unmapped models estimated", () => {
    const cfg = {
      models: {
        providers: {
          "custom-inline": {
            models: [
              { id: "private-inline-llm", contextWindow: 200_000, contextWindowKnown: false },
              { id: "gemini-4-neon-xhigh", contextWindow: 200_000, contextWindowKnown: false },
              { id: "operator-sized-llm", contextWindow: 512_000 },
            ],
          },
        },
      },
    } as unknown as PlayerOneConfig;

    expect(isConfiguredProviderModelWindowUnknown(cfg, "custom-inline", "private-inline-llm")).toBe(true);
    expect(isConfiguredProviderModelWindowUnknown(cfg, "custom-inline", "operator-sized-llm")).toBe(false);

    // No setDiscoveredModelMetadata call (inline models.providers resolution path).
    const unmapped = resolveContextWindowInfo({
      cfg,
      provider: "custom-inline",
      modelId: "private-inline-llm",
      modelContextWindow: 200_000,
      defaultTokens: 200_000,
    });
    expect(unmapped).toEqual({ tokens: 200_000, source: "default", estimated: true });

    const catalogueMatched = resolveContextWindowInfo({
      cfg,
      provider: "custom-inline",
      modelId: "gemini-4-neon-xhigh",
      modelContextWindow: 200_000,
      defaultTokens: 200_000,
    });
    expect(catalogueMatched).toEqual({ tokens: 1_048_576, source: "catalog" });

    const operatorConfigured = resolveContextWindowInfo({
      cfg,
      provider: "custom-inline",
      modelId: "operator-sized-llm",
      modelContextWindow: 512_000,
      defaultTokens: 200_000,
    });
    expect(operatorConfigured).toEqual({ tokens: 512_000, source: "modelsConfig" });
  });

  it("strictly matches canonical rows without hyphenated prefix over-matching and handles slash-prefixed maker aliases", () => {
    // Hyphenated custom ids must never prefix-match a 1M curated row.
    expect(curatedCanonicalContextWindowMatch("k3-8k")).toBeUndefined();
    expect(curatedCanonicalContextWindowMatch("gemini-4-neon-32k")).toBeUndefined();
    expect(curatedCanonicalContextWindowMatch("gpt-6-sol-mini")).toBeUndefined();
    expect(curatedCanonicalContextWindowMatch("gemini-4-neon-custom")).toBeUndefined();

    // Effort suffixes still strip to the exact canonical row.
    expect(curatedCanonicalContextWindowMatch("gemini-4-neon-xhigh")?.contextWindow).toBe(1_048_576);
    expect(curatedCanonicalContextWindowMatch("gemini-4-neon(high)")?.contextWindow).toBe(1_048_576);

    // Slash-prefixed maker aliases resolve to their canonical rows.
    expect(curatedCanonicalContextWindowMatch("x-ai/grok-4.7")).toEqual({
      canonicalRef: "xai/grok-4.7",
      contextWindow: 500_000,
    });
    expect(curatedCanonicalContextWindowMatch("moonshotai/kimi-k3")).toEqual({
      canonicalRef: "moonshot/kimi-k3",
      contextWindow: 1_048_576,
    });
    expect(curatedCanonicalContextWindowMatch("moonshotai/k3-256k")).toEqual({
      canonicalRef: "kimi/k3-256k",
      contextWindow: 262_144,
    });
    expect(curatedCanonicalContextWindowMatch("mistralai/mistral-large-2512")).toEqual({
      canonicalRef: "mistral/mistral-large-2512",
      contextWindow: 262_144,
    });
    expect(curatedCanonicalContextWindowMatch("zhipu/glm-5.3")).toEqual({
      canonicalRef: "zai/glm-5.3",
      contextWindow: 1_310_720,
    });
  });

  it("stops looping output_allowance_exhausted when compaction fails to reduce prompt size", () => {
    const gate = createPlayerOneCompactionContinuationGate();
    const first = gate.resolvePausedCompaction({
      ok: true,
      compacted: true,
      cause: "output_allowance_exhausted",
      tokensBefore: 120_000,
      tokensAfter: 126_000,
    });
    expect(first.action).toBe("impossible_fit");
  });

  it("includes immutable base/system prompt tokens in post-compaction token basis when standalone compactor has empty prompt", () => {
    const resolved = compactTesting.resolveCompactionImmutablePromptTokens({
      measuredBranchImmutablePromptTokens: undefined,
      recordedBasePromptTokens: undefined,
      callerEstimatedImmutablePromptTokens: 100_000, // secret-scan-ok -- token count
      localEstimatedImmutablePromptTokens: 0, // secret-scan-ok -- token count
    });
    expect(resolved).toEqual({ tokens: 100_000, source: "caller_estimate" });

    const messagesAfter: AgentMessage[] = [
      { role: "user", content: "post-compaction checkpoint", timestamp: 1 } as AgentMessage,
    ];
    const wholePromptAfter = compactTesting.estimateTokensAfterCompaction({
      messagesAfter,
      immutablePromptTokens: resolved.tokens, // secret-scan-ok -- token count
      observedTokenCount: 125_000,
      fullSessionTokensBefore: 125_000,
      estimateTokensFn: () => 18_113,
    });
    // Whole prompt (100k immutable + 18,113 transcript), NOT transcript-only 18,113.
    expect(wholePromptAfter).toBe(118_113);
  });

  it("prefers recorded measuredBasePrompt over caller estimate when branch has no assistant usage yet", () => {
    const resolved = compactTesting.resolveCompactionImmutablePromptTokens({
      measuredBranchImmutablePromptTokens: undefined,
      recordedBasePromptTokens: 96_500, // secret-scan-ok -- token count
      callerEstimatedImmutablePromptTokens: 100_000, // secret-scan-ok -- token count
      localEstimatedImmutablePromptTokens: 0, // secret-scan-ok -- token count
    });
    expect(resolved).toEqual({ tokens: 96_500, source: "recorded_base" });
  });

  it("mentions estimated window in context notices when window truly cannot be known", () => {
    const boundaries = resolveCompactionBoundaries({
      cfg: undefined,
      provider: "custom-local",
      model: "mystery-private-llm",
      effectiveContextWindowTokens: 200_000,
      contextWindowEstimated: true,
      compactionReserveTokens: 20_000,
      managedCompaction: true,
      estimatedImmutablePromptTokens: 20_000,
      compactionKeepRecentTokens: 5_000,
      compactionTriggerTokens: 190_000,
    });
    expect(boundaries.contextWindowEstimated).toBe(true);
    const notice = decideContextNotice({
      usedTokens: 155_000,
      boundaries,
      highestGiven: 0,
      warningGiven: false,
    });
    expect(notice?.contextWindowEstimated).toBe(true);
    const text = buildContextNoticeText(notice!, { compact: false, save: false, pin: false, skill: false });
    expect(text).toContain("estimated 200,000");
  });

  it("scans non-reductive or still-over-trigger compactions so cross-turn triggers wait for a reply under threshold", () => {
    const completedEntry = {
      type: "message",
      message: {
        role: "custom",
        playerOneSystem: {
          type: "compaction",
          data: {
            source: "compaction",
            event: "status",
            state: "completed",
            operationId: "op-1",
            details: {
              tokensAfter: 192_000,
              reductiveness: {
                sourcePrefixTokens: 5_000,
                replacementTokens: 11_000,
                minimumSavingsTokens: 1_000,
                savingsTokens: -6_000,
              },
            },
          },
        },
      },
    };
    const scan = scanCompactionGeneration({
      entries: [completedEntry],
      model: "custom-local/mystery-private-llm",
      rearmBoundaryTokens: 170_000,
      triggerBoundaryTokens: 190_000,
    });
    expect(scan.latestCompactionTokensAfter).toBe(192_000);
    expect(scan.latestCompactionNonReductive).toBe(true);
    expect(scan.observedBelowTrigger).toBe(false);
  });

  it("enriches unmapped router models with canonical catalogue window when suffix-stripped id matches", () => {
    const sanitized = sanitizeEnrichedRouterModels({
      anchorBaseUrl: "https://providers.1p.dev/v1",
      defaultApi: "openai-completions",
      rawModels: [{ id: "gemini-4-neon-xhigh", ownedBy: "google" }],
      enriched: [
        {
          id: "gemini-4-neon-xhigh",
          name: "gemini-4-neon-xhigh",
          api: "openai-completions",
          reasoning: true,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 8_192,
          mappingStatus: "unmapped",
          contextWindowKnown: false,
          maxTokensKnown: false,
          costUnknown: true,
          costMode: "unknown",
        },
      ],
    });
    expect(sanitized).toHaveLength(1);
    expect(sanitized[0]?.contextWindow).toBe(1_048_576);
    expect(sanitized[0]?.contextWindowKnown).toBe(true);
  });
});
