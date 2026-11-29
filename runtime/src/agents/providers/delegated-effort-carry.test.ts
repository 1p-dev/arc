import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Context, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  listThinkingLevels,
  reconcileThinkLevel,
  resolveThinkingDefaultForModel,
  supportsXHighThinking,
} from "../../auto-reply/thinking.js";

vi.mock("../models-config.js", () => ({
  ensurePlayerOneModelsJson: vi.fn().mockResolvedValue({ agentDir: "/tmp", wrote: false }),
}));

vi.mock("../agent-paths.js", () => ({
  resolvePlayerOneCodingAgentDir: () => "/tmp/player-one",
}));

vi.mock("../model-suppression.runtime.js", () => ({
  shouldSuppressBuiltInModel: () => false,
}));
import { curatedEffortSpec } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveCompactorReasoningLevel } from "../compactor-call.js";
import {
  __setModelCatalogAugmentForTest,
  __setModelCatalogImportForTest,
  loadModelCatalog,
  resetModelCatalogCacheForTest,
} from "../model-catalog.js";
import { resolveThinkingDefault } from "../model-selection.js";
import { streamSimple } from "../pi-api-registry.js";
import { createAnthropicEffortWrapper } from "../pi-embedded-runner/anthropic-stream-wrappers.js";
import { applyExtraParamsToAgent } from "../pi-embedded-runner/extra-params.js";
import { resolvePromptCacheLifetime } from "../pi-embedded-runner/prompt-cache-lifetime.js";
import type { RunToolPlan } from "../pi-embedded-runner/run-tool-plan.js";
import { holdRequestForModel } from "../request-contract.js";
import { prepareModelForSimpleCompletion } from "../simple-completion-transport.js";
import { resolveAttemptThinking } from "../thinking-resolution.js";
import { describeModelLevels } from "../tools/models.js";
import { clearRouterCapabilitiesCache, setCachedRouterCapabilities } from "./router-capabilities.js";
import {
  clearConfiguredModelMetadata,
  clearDiscoveredModelMetadata,
  resolveEffectiveModelIdentity,
  setDiscoveredModelMetadata,
  syncConfiguredModelMetadata,
} from "./router-feature-carry.js";

const TEST_API_KEY = "sk-ant-api03-test-delegated-effort"; // secret-scan-ok: test fixture

function makeOnePProviderConfig(opts?: { withExplicitCanonicalRef?: boolean }): PlayerOneConfig {
  const models = [
    {
      id: "claude-opus-5-5",
      name: "Claude Opus 5.5 (1p-provider)",
      api: "anthropic-messages" as const,
      reasoning: true,
      input: ["text" as const, "image" as const],
      cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
      contextWindow: 1_000_000,
      maxTokens: 128_000, // secret-scan-ok: model output token limit
      ...(opts?.withExplicitCanonicalRef ? { canonicalRef: "anthropic/claude-opus-5-5" } : {}),
    },
    {
      id: "claude-sonnet-5-5",
      name: "Claude Sonnet 5.5 (1p-provider)",
      api: "anthropic-messages" as const,
      reasoning: true,
      input: ["text" as const, "image" as const],
      cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      contextWindow: 1_000_000,
      maxTokens: 128_000, // secret-scan-ok: model output token limit
      ...(opts?.withExplicitCanonicalRef ? { canonicalRef: "anthropic/claude-sonnet-5-5" } : {}),
    },
    {
      id: "claude-haiku-5-5",
      name: "Claude Haiku 5.5 (1p-provider)",
      api: "anthropic-messages" as const,
      reasoning: true,
      input: ["text" as const, "image" as const],
      cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
      contextWindow: 1_000_000,
      maxTokens: 64_000, // secret-scan-ok: model output token limit
      ...(opts?.withExplicitCanonicalRef ? { canonicalRef: "anthropic/claude-haiku-5-5" } : {}),
    },
  ];
  return {
    models: {
      providers: {
        "1p-provider": {
          baseUrl: "https://providers.1p.dev",
          api: "anthropic-messages",
          models,
        },
      },
    },
  };
}

function captureAnthropicPayload(params: {
  provider: string;
  modelId: string;
  thinkingLevel?: string;
  cfg?: PlayerOneConfig;
  initialPayload?: Record<string, unknown>;
}): { payload: Record<string, unknown>; headers?: Record<string, string | null> } {
  const payload: Record<string, unknown> = params.initialPayload ?? {
    thinking: { type: "enabled", budget_tokens: 16_384 },
    temperature: 0.7,
  };
  let capturedHeaders: Record<string, string | null> | undefined;
  const underlying: StreamFn = (model, _context, options) => {
    capturedHeaders = options?.headers;
    options?.onPayload?.(payload, model);
    return {} as ReturnType<StreamFn>;
  };
  const wrapped = createAnthropicEffortWrapper(underlying, params.thinkingLevel, { cfg: params.cfg });
  void wrapped(
    {
      api: "anthropic-messages",
      provider: params.provider,
      id: params.modelId,
    } as Model<"anthropic-messages">,
    { messages: [] } as Context,
    { apiKey: TEST_API_KEY }, // secret-scan-ok: test fixture
  );
  return { payload, headers: capturedHeaders };
}

afterEach(() => {
  clearDiscoveredModelMetadata();
  clearConfiguredModelMetadata();
  clearRouterCapabilitiesCache();
  resetModelCatalogCacheForTest();
});

describe("delegated effort levels, defaults, and thinking facts for custom anthropic-messages and router rows", () => {
  it("stamps catalogue Claude effort specs on configured 1p-provider rows without altering cost or window", async () => {
    const cfg = makeOnePProviderConfig();
    __setModelCatalogAugmentForTest(async () => []);
    __setModelCatalogImportForTest(
      async () =>
        ({
          discoverAuthStorage: () => ({}) as never,
          discoverModels: async () =>
            ({
              getAll: () =>
                (cfg.models?.providers?.["1p-provider"]?.models ?? []).map((model) => ({
                  id: model.id,
                  name: model.name,
                  provider: "1p-provider",
                  api: model.api,
                  contextWindow: model.contextWindow,
                  reasoning: model.reasoning,
                  input: model.input,
                  cost: model.cost,
                })),
            }) as never,
        }) as unknown as typeof import("../pi-model-discovery.js"),
    );

    const catalog = await loadModelCatalog({ config: cfg, useCache: false });
    const opus = catalog.find((entry) => entry.provider === "1p-provider" && entry.id === "claude-opus-5-5");
    const sonnet = catalog.find((entry) => entry.provider === "1p-provider" && entry.id === "claude-sonnet-5-5");
    const haiku = catalog.find((entry) => entry.provider === "1p-provider" && entry.id === "claude-haiku-5-5");

    expect(opus?.effort).toEqual(curatedEffortSpec("anthropic", "claude-opus-5-5"));
    expect(sonnet?.effort).toEqual(curatedEffortSpec("anthropic", "claude-sonnet-5-5"));
    expect(haiku?.effort).toEqual(curatedEffortSpec("anthropic", "claude-haiku-5-5"));

    expect(opus?.name).toBe("Claude Opus 5.5 (1p-provider)");
    expect(opus?.contextWindow).toBe(1_000_000);
    expect(opus?.cost).toEqual({ input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 });
    expect(opus?.billing).toBeUndefined();

    // models.list configuredEffort and models(action=levels) both reflect Anthropic's real defaults and notes.
    expect(resolveThinkingDefault({ cfg, provider: "1p-provider", model: "claude-opus-5-5", catalog })).toBe("high");
    expect(resolveThinkingDefault({ cfg, provider: "1p-provider", model: "claude-sonnet-5-5", catalog })).toBe("high");
    expect(resolveThinkingDefault({ cfg, provider: "1p-provider", model: "claude-haiku-5-5", catalog })).toBe("high");

    const describedOpus = describeModelLevels(
      catalog as unknown as Parameters<typeof describeModelLevels>[0],
      "1p-provider/claude-opus-5-5",
    );
    expect(describedOpus).toMatchObject({
      model: "1p-provider/claude-opus-5-5",
      levels: curatedEffortSpec("anthropic", "claude-opus-5-5")?.levels,
      catalogueDefault: "high",
      native: "adaptive",
      adaptive: true,
    });
    const opusLevels = "levels" in describedOpus ? describedOpus.levels : [];
    expect(opusLevels).not.toContain("off");
    expect(opusLevels).toContain("xhigh");
    expect(opusLevels).toContain("max");
  });

  it("reconciles attempt thinking, clamps off on always-think Opus/Sonnet 5.5, and allows xhigh/max", () => {
    const cfg = makeOnePProviderConfig();

    const defaultOpus = resolveAttemptThinking({ cfg, provider: "1p-provider", model: "claude-opus-5-5" });
    expect(defaultOpus.level).toBe("high");
    expect(defaultOpus.allowed).toEqual(curatedEffortSpec("anthropic", "claude-opus-5-5")?.levels);

    const xhighOpus = resolveAttemptThinking({
      cfg,
      provider: "1p-provider",
      model: "claude-opus-5-5",
      explicit: "xhigh",
    });
    expect(xhighOpus.level).toBe("xhigh");
    expect(xhighOpus.requested).toBeUndefined();

    const maxSonnet = resolveAttemptThinking({
      cfg,
      provider: "1p-provider",
      model: "claude-sonnet-5-5",
      explicit: "max",
    });
    expect(maxSonnet.level).toBe("max");
    expect(maxSonnet.requested).toBeUndefined();

    // Always-think Opus/Sonnet 5.5 must clamp `off` and `minimal` to `low`, never off.
    const offOpus = resolveAttemptThinking({
      cfg,
      provider: "1p-provider",
      model: "claude-opus-5-5",
      explicit: "off",
    });
    expect(offOpus.level).toBe("low");
    expect(offOpus.requested).toBe("off");

    const offHaiku = resolveAttemptThinking({
      cfg,
      provider: "1p-provider",
      model: "claude-haiku-5-5",
      explicit: "off",
    });
    expect(offHaiku.level).toBe("off");

    // Synced global metadata also serves callers that do not pass `cfg` (e.g. directive / slash command choices).
    syncConfiguredModelMetadata(cfg);
    expect(listThinkingLevels("1p-provider", "claude-opus-5-5")).toEqual(
      curatedEffortSpec("anthropic", "claude-opus-5-5")?.levels,
    );
    expect(supportsXHighThinking("1p-provider", "claude-opus-5-5")).toBe(true);
    expect(reconcileThinkLevel({ level: "off", provider: "1p-provider", model: "claude-opus-5-5" }).level).toBe("low");
    expect(reconcileThinkLevel({ level: "max", provider: "1p-provider", model: "claude-opus-5-5" }).level).toBe("max");
    expect(
      resolveCompactorReasoningLevel({
        provider: "1p-provider",
        id: "claude-opus-5-5",
        api: "anthropic-messages",
        reasoning: true,
      } as Model<Api>),
    ).toBe("low");
  });

  it("shapes adaptive thinking and effort on 1p-provider without enabling RunToolPlan or altering 5m interim cache lifetime", async () => {
    const cfg = makeOnePProviderConfig();
    syncConfiguredModelMetadata(cfg);

    // Non-explicit anthropic-wire match must NOT flip full router delegation (keeps RunToolPlan off and 5m lifetime).
    expect(
      resolveEffectiveModelIdentity({ provider: "1p-provider", modelId: "claude-opus-5-5", cfg }).isDelegated,
    ).toBe(false);
    expect(
      resolvePromptCacheLifetime({
        provider: "1p-provider",
        modelId: "claude-opus-5-5",
        api: "anthropic-messages",
        requestParams: undefined,
      }),
    ).toBe(5 * 60 * 1000);

    // Effort wrapper sends adaptive thinking + output_config.effort and clamps `off` to `low`.
    const high = captureAnthropicPayload({
      provider: "1p-provider",
      modelId: "claude-opus-5-5",
      thinkingLevel: "xhigh",
      cfg,
    });
    expect((high.payload.thinking as { type?: string })?.type).toBe("adaptive");
    expect(high.payload.output_config).toEqual({ effort: "xhigh" });
    expect(high.payload.temperature).toBeUndefined();

    const off = captureAnthropicPayload({
      provider: "1p-provider",
      modelId: "claude-opus-5-5",
      thinkingLevel: "off",
      cfg,
    });
    expect((off.payload.thinking as { type?: string })?.type).toBe("adaptive");
    expect(off.payload.output_config).toEqual({ effort: "low" });

    // applyExtraParamsToAgent keeps defer_loading/RunToolPlan off on 1p-provider while shaping adaptive effort.
    let capturedPayload: Record<string, unknown> | undefined;
    const agent: { streamFn?: StreamFn } = {
      streamFn: (model, _context, options) => {
        const payload: Record<string, unknown> = {
          model: model.id,
          system: [{ type: "text", text: "You are Arc." }],
          tools: [
            { name: "z_deferred", input_schema: { type: "object", properties: {} } },
            { name: "read", input_schema: { type: "object", properties: {} } },
          ],
          messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
          thinking: { type: "enabled", budget_tokens: 16_384 },
        };
        options?.onPayload?.(payload, model);
        capturedPayload = payload;
        return {} as ReturnType<StreamFn>;
      },
    };
    const toolPlan: RunToolPlan = {
      kernel: ["read"],
      deferred: ["z_deferred"],
      enabled: true,
      fingerprint: "test-fp",
      origin: "derived",
    };
    applyExtraParamsToAgent(
      agent,
      cfg,
      "1p-provider",
      "claude-opus-5-5",
      undefined,
      "high",
      "main",
      undefined,
      toolPlan,
    );
    void agent.streamFn?.(
      { api: "anthropic-messages", provider: "1p-provider", id: "claude-opus-5-5" } as Model<"anthropic-messages">,
      { messages: [] } as Context,
      { apiKey: TEST_API_KEY }, // secret-scan-ok: test fixture
    );
    expect((capturedPayload?.thinking as { type?: string })?.type).toBe("adaptive");
    expect(capturedPayload?.output_config).toEqual({ effort: "high" });
    const tools = capturedPayload?.tools as Array<{ name: string; defer_loading?: boolean }>;
    expect(tools.every((tool) => tool.defer_loading === undefined)).toBe(true);

    // Simple completions (e.g. health probes) with no thinking level never send `disabled` to always-on Opus 5.5.
    let probePayload: Record<string, unknown> | undefined;
    const prepared = prepareModelForSimpleCompletion({
      model: {
        id: "claude-opus-5-5",
        name: "Claude Opus 5.5 (1p-provider)",
        provider: "1p-provider",
        api: "anthropic-messages",
        baseUrl: "https://providers.1p.dev",
        reasoning: true,
        input: ["text", "image"],
        cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
        contextWindow: 1_000_000,
        maxTokens: 128_000, // secret-scan-ok: model output token limit
      } as Model<Api>,
      cfg,
    });
    const stream = streamSimple(
      prepared,
      { messages: [{ role: "user", content: "ping", timestamp: 0 }] },
      {
        apiKey: TEST_API_KEY, // secret-scan-ok: test fixture
        maxTokens: 16,
        onPayload: (payload) => {
          probePayload = payload as Record<string, unknown>;
          throw new Error("captured");
        },
      },
    );
    for await (const event of stream) {
      if (event.type === "error" || event.type === "done") {
        break;
      }
    }
    expect((probePayload?.thinking as { type?: string })?.type).toBe("adaptive");
    expect(probePayload?.output_config).toEqual({ effort: "low" });

    // Request contract holds Anthropic's refused sampling parameters and effort ladder too.
    const body: Record<string, unknown> = { model: "claude-opus-5-5", top_k: 40, temperature: 0.5 };
    const contract = holdRequestForModel(
      { provider: "1p-provider", id: "claude-opus-5-5", api: "anthropic-messages" },
      body,
    );
    expect(contract?.adaptiveThinking).toEqual({});
    expect(contract?.effort).toEqual(curatedEffortSpec("anthropic", "claude-opus-5-5"));
    expect(body.temperature).toBeUndefined();
    expect(body.top_k).toBeUndefined();
  });

  it("carries catalogue effort levels onto cliproxy-discovered Claude rows and respects thinking: dropped", () => {
    setDiscoveredModelMetadata("cliproxy", "claude-opus-5-5", {
      canonicalRef: "anthropic/claude-opus-5-5",
      mappingStatus: "catalogue-match",
      contextWindowKnown: true,
      maxTokensKnown: true,
      costUnknown: true,
    });

    expect(listThinkingLevels("cliproxy", "claude-opus-5-5")).toEqual(
      curatedEffortSpec("anthropic", "claude-opus-5-5")?.levels,
    );
    expect(resolveThinkingDefaultForModel({ provider: "cliproxy", model: "claude-opus-5-5" })).toBe("high");
    expect(reconcileThinkLevel({ level: "off", provider: "cliproxy", model: "claude-opus-5-5" }).level).toBe("low");
    expect(reconcileThinkLevel({ level: "xhigh", provider: "cliproxy", model: "claude-opus-5-5" }).level).toBe("xhigh");
    expect(describeModelLevels([], "cliproxy/claude-opus-5-5")).toMatchObject({
      levels: curatedEffortSpec("anthropic", "claude-opus-5-5")?.levels,
      catalogueDefault: "high",
      native: "adaptive",
      adaptive: true,
    });

    // Router probed with `thinking: "dropped"` must NOT claim Anthropic's effort ladder.
    setCachedRouterCapabilities("cliproxy", {
      checkedAt: Date.now(),
      wires: {},
      promptCache: "unverified",
      thinking: "dropped",
      nativeAnthropicWire: "dropped",
      sessionAffinity: "unverified",
      notices: [],
    });
    expect(listThinkingLevels("cliproxy", "claude-opus-5-5")).toEqual([
      "off",
      "minimal",
      "low",
      "medium",
      "high",
      "adaptive",
    ]);
    expect(resolveThinkingDefaultForModel({ provider: "cliproxy", model: "claude-opus-5-5" })).toBe("off");
  });

  it("keeps non-anthropic-wire custom providers, unknown canonicalRefs, and unconfigured rows untouched", () => {
    const nonAnthropicCfg: PlayerOneConfig = {
      models: {
        providers: {
          "openai-proxy": {
            baseUrl: "https://proxy.example.com/v1",
            api: "openai-completions",
            models: [
              {
                id: "claude-opus-5-5",
                name: "Claude over OpenAI wire",
                api: "openai-completions",
                reasoning: true,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 128_000,
                maxTokens: 8_192,
              },
              {
                id: "bogus-ref-model",
                name: "Bogus Canonical Ref",
                api: "openai-completions",
                canonicalRef: "anthropic/nonexistent-model-999",
                reasoning: true,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 128_000,
                maxTokens: 8_192,
              },
            ],
          },
        },
      },
    };
    syncConfiguredModelMetadata(nonAnthropicCfg);

    expect(listThinkingLevels("openai-proxy", "claude-opus-5-5", nonAnthropicCfg)).toEqual([
      "off",
      "minimal",
      "low",
      "medium",
      "high",
      "adaptive",
    ]);
    expect(
      resolveEffectiveModelIdentity({ provider: "openai-proxy", modelId: "bogus-ref-model", cfg: nonAnthropicCfg })
        .isDelegated,
    ).toBe(false);
    // Unconfigured custom provider without sync or cfg stays untouched.
    expect(listThinkingLevels("unconfigured-proxy", "claude-opus-5-5")).toEqual([
      "off",
      "minimal",
      "low",
      "medium",
      "high",
      "adaptive",
    ]);
  });
});
