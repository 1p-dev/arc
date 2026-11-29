import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type Context, type Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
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
import { resolveContextWindowInfo } from "./context-window-guard.js";
import {
  applyDiscoveredContextWindows,
  resetContextWindowCacheForTest,
  resolveContextTokensForModel,
} from "./context.js";
import { __testing as compactTesting } from "./pi-embedded-runner/compact.js";
import { wrapStreamFnOutputAllowanceGuard } from "./pi-embedded-runner/output-allowance-guard.js";
import { sanitizeEnrichedRouterModels } from "./pi-model-discovery.js";
import { clearDiscoveredModelMetadata, setDiscoveredModelMetadata } from "./providers/router-feature-carry.js";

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
