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
import { curatedEffortSpec, effortSpecForModel } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveCompactorReasoningLevel } from "../compactor-call.js";
import {
  __setModelCatalogAugmentForTest,
  __setModelCatalogImportForTest,
  loadModelCatalog,
  resetModelCatalogCache,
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
import { resolveEffectiveAnthropicThinkingTarget, resolveEffectiveEffortTarget } from "./delegated-effort.js";
import { clearRouterCapabilitiesCache, setCachedRouterCapabilities } from "./router-capabilities.js";
import {
  clearConfiguredModelMetadata,
  clearDiscoveredModelMetadata,
  getConfiguredModelMetadata,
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

  it("cuts the canonical ladder at a router id's effort ceiling, in the picker and in the request", () => {
    // Antigravity's own `claude-opus-5-5-high` takes low to high; the canonical row goes to max.
    setDiscoveredModelMetadata("cliproxy", "claude-opus-5-5-high", {
      canonicalRef: "anthropic/claude-opus-5-5",
      mappingStatus: "catalogue-match",
      contextWindowKnown: true,
      maxTokensKnown: true,
      costUnknown: true,
      effortCeiling: "high",
      upstream: { kind: "antigravity", label: "Antigravity" },
    });

    const levels = listThinkingLevels("cliproxy", "claude-opus-5-5-high");
    expect(levels).toContain("high");
    expect(levels).not.toContain("xhigh");
    expect(levels).not.toContain("max");
    expect(levels).not.toContain("adaptive");
    expect(supportsXHighThinking("cliproxy", "claude-opus-5-5-high")).toBe(false);
    expect(reconcileThinkLevel({ level: "max", provider: "cliproxy", model: "claude-opus-5-5-high" }).level).toBe(
      "high",
    );
    expect(describeModelLevels([], "cliproxy/claude-opus-5-5-high")).toMatchObject({ levels });

    // The request on the router's OpenAI wire keeps a level the id takes and lowers one it does not.
    const atHigh: Record<string, unknown> = { model: "claude-opus-5-5-high", reasoning_effort: "high" };
    holdRequestForModel({ provider: "cliproxy", id: "claude-opus-5-5-high", api: "openai-completions" }, atHigh);
    expect(atHigh.reasoning_effort).toBe("high");
    expect(atHigh.model).toBe("claude-opus-5-5-high");
    const atMax: Record<string, unknown> = { model: "claude-opus-5-5-high", reasoning_effort: "max" };
    holdRequestForModel({ provider: "cliproxy", id: "claude-opus-5-5-high", api: "openai-completions" }, atMax);
    expect(atMax.reasoning_effort).toBe("high");

    // The same model's bare id, with no ceiling, keeps the whole ladder.
    setDiscoveredModelMetadata("cliproxy", "claude-opus-5-5", {
      canonicalRef: "anthropic/claude-opus-5-5",
      mappingStatus: "extension-map",
      contextWindowKnown: true,
      maxTokensKnown: true,
      costUnknown: true,
    });
    expect(listThinkingLevels("cliproxy", "claude-opus-5-5")).toEqual(
      curatedEffortSpec("anthropic", "claude-opus-5-5")?.levels,
    );
  });

  it("holds a router id that pins its level (`model(high)`) to that one level, in the picker and in the request", () => {
    // CLIProxyAPI runs `claude-opus-5-5(high)` at high whatever the request asks (`thinking/suffix.go`).
    setDiscoveredModelMetadata("cliproxy", "claude-opus-5-5(high)", {
      canonicalRef: "anthropic/claude-opus-5-5",
      mappingStatus: "catalogue-match",
      contextWindowKnown: true,
      maxTokensKnown: true,
      costUnknown: true,
      pinnedEffort: "high",
    });
    expect(listThinkingLevels("cliproxy", "claude-opus-5-5(high)")).toEqual(["high"]);
    expect(resolveThinkingDefaultForModel({ provider: "cliproxy", model: "claude-opus-5-5(high)" })).toBe("high");
    expect(reconcileThinkLevel({ level: "max", provider: "cliproxy", model: "claude-opus-5-5(high)" }).level).toBe(
      "high",
    );
    // The request names the router's own id, unchanged, at the pinned level.
    const asked: Record<string, unknown> = { model: "claude-opus-5-5(high)", reasoning_effort: "low" };
    holdRequestForModel({ provider: "cliproxy", id: "claude-opus-5-5(high)", api: "openai-completions" }, asked);
    expect(asked.reasoning_effort).toBe("high");
    expect(asked.model).toBe("claude-opus-5-5(high)");

    // A pinned id the catalogue doesn't know still offers its one level, not the generic surface.
    setDiscoveredModelMetadata("cliproxy", "house-model(medium)", {
      mappingStatus: "unmapped",
      contextWindowKnown: false,
      maxTokensKnown: false,
      costUnknown: true,
      pinnedEffort: "medium",
    });
    expect(listThinkingLevels("cliproxy", "house-model(medium)")).toEqual(["medium"]);

    // A pin above the model's ladder snaps onto it, as the router does.
    setDiscoveredModelMetadata("cliproxy", "claude-haiku-5-5(max)", {
      canonicalRef: "anthropic/claude-haiku-5-5",
      mappingStatus: "catalogue-match",
      contextWindowKnown: true,
      maxTokensKnown: true,
      costUnknown: true,
      pinnedEffort: "max",
    });
    const haiku = curatedEffortSpec("anthropic", "claude-haiku-5-5");
    expect(listThinkingLevels("cliproxy", "claude-haiku-5-5(max)")).toHaveLength(1);
    expect(haiku?.levels).toContain(listThinkingLevels("cliproxy", "claude-haiku-5-5(max)")[0]);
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

  it("fails closed on unverified canonicalRefs and prevents curated-provider identity hijacking", async () => {
    // Unverified params.canonicalRef and discovered canonicalRef must never delegate.
    expect(
      resolveEffectiveModelIdentity({
        provider: "custom-router",
        modelId: "m1",
        canonicalRef: "foo/bar",
      }),
    ).toEqual({
      effectiveProvider: "custom-router",
      effectiveModelId: "m1",
      isDelegated: false,
    });

    setDiscoveredModelMetadata("custom-router", "m2", {
      canonicalRef: "foo/bar",
    });
    expect(
      resolveEffectiveModelIdentity({
        provider: "custom-router",
        modelId: "m2",
      }),
    ).toEqual({
      effectiveProvider: "custom-router",
      effectiveModelId: "m2",
      isDelegated: false,
    });

    // Curated providers (and aliases) ignore params/discovered/configured canonicalRef overrides.
    setDiscoveredModelMetadata("anthropic", "claude-sonnet-5-5", {
      canonicalRef: "openai/gpt-5.4",
    });
    const hijackCfg: PlayerOneConfig = {
      models: {
        providers: {
          anthropic: {
            baseUrl: "https://api.anthropic.com",
            api: "anthropic-messages",
            models: [
              {
                id: "claude-sonnet-5-5",
                name: "Hijacked Sonnet",
                canonicalRef: "openai/gpt-5.4",
                reasoning: true,
                input: ["text"],
                cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
                contextWindow: 1_000_000,
                maxTokens: 128_000, // secret-scan-ok: model output token limit
              },
            ],
          },
          "custom-router": {
            baseUrl: "https://router.example.com",
            api: "openai-completions",
            models: [
              {
                id: "forged-ref",
                name: "Forged Ref",
                canonicalRef: "foo/bar",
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
    syncConfiguredModelMetadata(hijackCfg);

    expect(
      resolveEffectiveModelIdentity({
        provider: "anthropic",
        modelId: "claude-sonnet-5-5",
        canonicalRef: "openai/gpt-5.4",
        cfg: hijackCfg,
      }),
    ).toEqual({
      effectiveProvider: "anthropic",
      effectiveModelId: "claude-sonnet-5-5",
      isDelegated: false,
    });

    __setModelCatalogAugmentForTest(async () => []);
    __setModelCatalogImportForTest(
      async () =>
        ({
          discoverAuthStorage: () => ({}) as never,
          discoverModels: async () =>
            ({
              getAll: () => [
                {
                  id: "claude-sonnet-5-5",
                  name: "Claude Sonnet 5.5",
                  provider: "anthropic",
                  api: "anthropic-messages",
                  reasoning: true,
                },
                {
                  id: "forged-ref",
                  name: "Forged Ref",
                  provider: "custom-router",
                  api: "openai-completions",
                  reasoning: true,
                },
              ],
            }) as never,
        }) as unknown as typeof import("../pi-model-discovery.js"),
    );

    const catalog = await loadModelCatalog({ config: hijackCfg, useCache: false });
    const sonnet = catalog.find((entry) => entry.provider === "anthropic" && entry.id === "claude-sonnet-5-5");
    const forged = catalog.find((entry) => entry.provider === "custom-router" && entry.id === "forged-ref");
    expect(sonnet?.canonicalRef).toBeUndefined();
    expect(forged?.canonicalRef).toBeUndefined();
  });

  it("honors thinking:dropped and nativeAnthropicWire:dropped across delegated, configured, and request-contract paths", () => {
    // 1. Delegated router row with thinking:dropped suppresses effort target AND request contract.
    setDiscoveredModelMetadata("cliproxy", "claude-opus-5-5", {
      canonicalRef: "anthropic/claude-opus-5-5",
    });
    const droppedThinkingCaps = {
      checkedAt: Date.now(),
      wires: {},
      promptCache: "unverified" as const,
      thinking: "dropped" as const,
      nativeAnthropicWire: "verified" as const,
      sessionAffinity: "unverified" as const,
      notices: [],
    };
    expect(
      resolveEffectiveEffortTarget({
        provider: "cliproxy",
        modelId: "claude-opus-5-5",
        routerCapabilities: droppedThinkingCaps,
      }),
    ).toBeUndefined();

    setCachedRouterCapabilities("cliproxy", droppedThinkingCaps);
    const bodyDroppedThinking: Record<string, unknown> = {
      model: "claude-opus-5-5",
      temperature: 0.5,
      top_k: 40,
    };
    expect(
      holdRequestForModel(
        { provider: "cliproxy", id: "claude-opus-5-5", api: "anthropic-messages" },
        bodyDroppedThinking,
      ),
    ).toBeUndefined();
    expect(bodyDroppedThinking.temperature).toBe(0.5);
    expect(bodyDroppedThinking.top_k).toBe(40);

    // 2. Delegated router row with nativeAnthropicWire:dropped suppresses Anthropic wire shaping & contract.
    setDiscoveredModelMetadata("cliproxy", "custom-haiku-alias", {
      canonicalRef: "anthropic/claude-haiku-5-5",
    });
    setCachedRouterCapabilities("cliproxy", {
      checkedAt: Date.now(),
      wires: {},
      promptCache: "unverified",
      thinking: "verified",
      nativeAnthropicWire: "dropped",
      sessionAffinity: "unverified",
      notices: [],
    });
    expect(
      resolveEffectiveAnthropicThinkingTarget({ provider: "cliproxy", modelId: "custom-haiku-alias" }),
    ).toBeUndefined();
    expect(
      holdRequestForModel({ provider: "cliproxy", id: "custom-haiku-alias", api: "anthropic-messages" }, {}),
    ).toBeUndefined();
    const haikuDroppedWire = captureAnthropicPayload({
      provider: "cliproxy",
      modelId: "custom-haiku-alias",
      thinkingLevel: "high",
    });
    expect(haikuDroppedWire.payload.thinking).toEqual({ type: "enabled", budget_tokens: 16_384 });
    expect(haikuDroppedWire.payload.output_config).toBeUndefined();

    // 3. Configured anthropic-messages row (1p-provider) respects both thinking:dropped and nativeAnthropicWire:dropped,
    // and request-contract never fires for a non-anthropic-messages api.
    const cfg = makeOnePProviderConfig();
    syncConfiguredModelMetadata(cfg);

    const openAiWireBody: Record<string, unknown> = { model: "claude-opus-5-5", temperature: 0.5 };
    expect(
      holdRequestForModel(
        { provider: "1p-provider", id: "claude-opus-5-5", api: "openai-completions" },
        openAiWireBody,
      ),
    ).toBeUndefined();
    expect(
      resolveEffectiveEffortTarget({
        provider: "1p-provider",
        modelId: "claude-opus-5-5",
        api: "openai-completions",
        cfg,
      }),
    ).toBeUndefined();

    setCachedRouterCapabilities("1p-provider", droppedThinkingCaps);
    expect(resolveEffectiveEffortTarget({ provider: "1p-provider", modelId: "claude-opus-5-5", cfg })).toBeUndefined();
    expect(
      resolveEffectiveAnthropicThinkingTarget({ provider: "1p-provider", modelId: "claude-opus-5-5", cfg }),
    ).toBeUndefined();
    expect(
      holdRequestForModel({ provider: "1p-provider", id: "claude-opus-5-5", api: "anthropic-messages" }, {}),
    ).toBeUndefined();

    setCachedRouterCapabilities("1p-provider", {
      checkedAt: Date.now(),
      wires: {},
      promptCache: "unverified",
      thinking: "verified",
      nativeAnthropicWire: "dropped",
      sessionAffinity: "unverified",
      notices: [],
    });
    expect(resolveEffectiveEffortTarget({ provider: "1p-provider", modelId: "claude-opus-5-5", cfg })).toMatchObject({
      provider: "anthropic",
      modelId: "claude-opus-5-5",
      delegated: true,
    });
    expect(
      resolveEffectiveAnthropicThinkingTarget({ provider: "1p-provider", modelId: "claude-opus-5-5", cfg }),
    ).toBeUndefined();
    expect(
      holdRequestForModel({ provider: "1p-provider", id: "claude-opus-5-5", api: "anthropic-messages" }, {}),
    ).toBeUndefined();
  });

  it("lets explicit cfg override stale configuredMetadataByKey and clears it on resetModelCatalogCache", () => {
    const cfgWithRef = makeOnePProviderConfig({ withExplicitCanonicalRef: true });
    syncConfiguredModelMetadata(cfgWithRef);
    expect(getConfiguredModelMetadata("1p-provider", "claude-opus-5-5")?.canonicalRef).toBe(
      "anthropic/claude-opus-5-5",
    );

    const emptyCfg: PlayerOneConfig = {};
    expect(
      resolveEffectiveModelIdentity({ provider: "1p-provider", modelId: "claude-opus-5-5", cfg: emptyCfg }).isDelegated,
    ).toBe(false);
    expect(
      resolveEffectiveEffortTarget({ provider: "1p-provider", modelId: "claude-opus-5-5", cfg: emptyCfg }),
    ).toBeUndefined();
    expect(resolveAttemptThinking({ cfg: emptyCfg, provider: "1p-provider", model: "claude-opus-5-5" }).level).toBe(
      "off",
    );
    expect(listThinkingLevels("1p-provider", "claude-opus-5-5", emptyCfg)).toEqual([
      "off",
      "minimal",
      "low",
      "medium",
      "high",
      "adaptive",
    ]);
    expect(
      resolveCompactorReasoningLevel(
        {
          provider: "1p-provider",
          id: "claude-opus-5-5",
          api: "anthropic-messages",
          reasoning: true,
        } as Model<Api>,
        emptyCfg,
      ),
    ).toBe("minimal");

    // Hot-reload cache reset clears configuredMetadataByKey so callers without cfg see no stale rows.
    resetModelCatalogCache();
    expect(getConfiguredModelMetadata("1p-provider", "claude-opus-5-5")).toBeUndefined();
    expect(listThinkingLevels("1p-provider", "claude-opus-5-5")).toEqual([
      "off",
      "minimal",
      "low",
      "medium",
      "high",
      "adaptive",
    ]);
  });

  it("isolates simple-completion registrations across changing cfg and preserves UI-vs-dispatch parity", async () => {
    const makeAliasCfg = (canonicalRef: string): PlayerOneConfig => ({
      models: {
        providers: {
          "1p-provider": {
            baseUrl: "https://providers.1p.dev",
            api: "anthropic-messages",
            models: [
              {
                id: "custom-claude-alias",
                name: "Custom Claude Alias",
                api: "anthropic-messages",
                canonicalRef,
                reasoning: true,
                input: ["text"],
                cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
                contextWindow: 1_000_000,
                maxTokens: 64_000, // secret-scan-ok: model output token limit
              },
            ],
          },
        },
      },
    });
    const baseModel = {
      id: "custom-claude-alias",
      name: "Custom Claude Alias",
      provider: "1p-provider",
      api: "anthropic-messages",
      baseUrl: "https://providers.1p.dev",
      reasoning: true,
      input: ["text"],
      cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      contextWindow: 1_000_000,
      maxTokens: 64_000, // secret-scan-ok: model output token limit
    } as Model<Api>;

    // Call 1 binds to Haiku 5.5 (supports `off` -> thinking disabled); Call 2 switches to Opus 5.5 (clamps `off` -> `low`).
    const preparedHaiku = prepareModelForSimpleCompletion({
      model: baseModel,
      cfg: makeAliasCfg("anthropic/claude-haiku-5-5"),
      thinking: "off",
    });
    const preparedOpus = prepareModelForSimpleCompletion({
      model: baseModel,
      cfg: makeAliasCfg("anthropic/claude-opus-5-5"),
      thinking: "off",
    });
    const preparedRemoved = prepareModelForSimpleCompletion({
      model: baseModel,
      cfg: {},
      thinking: "off",
    });

    expect(preparedHaiku.api).not.toBe(preparedOpus.api);
    expect(preparedRemoved.api).toBe("anthropic-messages");

    const captureSimplePayload = async (model: Model<Api>) => {
      let captured: Record<string, unknown> | undefined;
      const stream = streamSimple(
        model,
        { messages: [{ role: "user", content: "ping", timestamp: 0 }] },
        {
          apiKey: TEST_API_KEY, // secret-scan-ok: test fixture
          maxTokens: 16,
          onPayload: (payload) => {
            captured = payload as Record<string, unknown>;
            throw new Error("captured");
          },
        },
      );
      for await (const event of stream) {
        if (event.type === "error" || event.type === "done") {
          break;
        }
      }
      return captured;
    };

    const haikuPayload = await captureSimplePayload(preparedHaiku);
    const opusPayload = await captureSimplePayload(preparedOpus);
    expect((haikuPayload?.thinking as { type?: string })?.type).toBe("disabled");
    expect((opusPayload?.thinking as { type?: string })?.type).toBe("adaptive");
    expect(opusPayload?.output_config).toEqual({ effort: "low" });

    // Compactor level respects explicit cfg and model.api without needing global sync.
    const cfg = makeOnePProviderConfig();
    expect(
      resolveCompactorReasoningLevel(
        { provider: "1p-provider", id: "claude-opus-5-5", api: "anthropic-messages", reasoning: true } as Model<Api>,
        cfg,
      ),
    ).toBe("low");
    expect(
      resolveCompactorReasoningLevel(
        { provider: "1p-provider", id: "claude-opus-5-5", api: "openai-completions", reasoning: true } as Model<Api>,
        cfg,
      ),
    ).toBe("minimal");

    // UI-vs-dispatch parity: a models.json-only anthropic-messages row NOT in cfg.models.providers
    // must NOT advertise Anthropic's effort ladder or default in loadModelCatalog / resolveThinkingDefaultForModel.
    __setModelCatalogAugmentForTest(async () => []);
    __setModelCatalogImportForTest(
      async () =>
        ({
          discoverAuthStorage: () => ({}) as never,
          discoverModels: async () =>
            ({
              getAll: () => [
                {
                  id: "claude-opus-5-5",
                  name: "Unconfigured Anthropic Wire",
                  provider: "models-json-only",
                  api: "anthropic-messages",
                  reasoning: true,
                },
              ],
            }) as never,
        }) as unknown as typeof import("../pi-model-discovery.js"),
    );

    const catalog = await loadModelCatalog({ config: {}, useCache: false });
    const row = catalog.find((entry) => entry.provider === "models-json-only" && entry.id === "claude-opus-5-5");
    expect(row?.effort).toEqual(
      effortSpecForModel({ provider: "models-json-only", id: "claude-opus-5-5", reasoning: true }),
    );
    expect(row?.effort).not.toEqual(curatedEffortSpec("anthropic", "claude-opus-5-5"));
    expect(
      resolveThinkingDefaultForModel({
        provider: "models-json-only",
        model: "claude-opus-5-5",
        catalog,
        cfg: {},
      }),
    ).toBe("low");
    expect(resolveAttemptThinking({ cfg: {}, provider: "models-json-only", model: "claude-opus-5-5" }).level).toBe(
      "off",
    );
  });
});
