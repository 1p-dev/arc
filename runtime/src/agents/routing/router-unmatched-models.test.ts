import { afterEach, describe, expect, it, vi } from "vitest";
import ollamaPlugin from "../../../extensions/ollama/index.js";
import playerOneModelsPlugin from "../../../extensions/player-one-models/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { selectProviderTestModel } from "../../canon/test-model.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { __resetUsageFormatCachesForTest, resolveModelCostConfig } from "../../utils/usage-format.js";
import {
  __setModelCatalogAugmentForTest,
  __setModelCatalogImportForTest,
  loadModelCatalog,
  resetModelCatalogCacheForTest,
} from "../model-catalog.js";
import { discoveredModelFromRaw, parseOpenAICompatModelEntry } from "../models-config.providers.discovery.js";
import { clearDiscoveredModelMetadata, setDiscoveredModelMetadata } from "../providers/discovered-model-metadata.js";
import { flushRouterCaches, resolveProviderFlagships } from "./router.js";

// Bundled plugins through vitest's own import, not the plugin loader: loadModelCatalog's
// provider hooks reach the loader, which would jiti-transpile the runtime's source
// graph behind ollama and player-one-models, 110 s alone on a light runner
// (test/helpers/bundled-provider-plugins.ts).
vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([ollamaPlugin, playerOneModelsPlugin]);

afterEach(() => {
  clearDiscoveredModelMetadata();
  resetModelCatalogCacheForTest();
  __resetUsageFormatCachesForTest();
  flushRouterCaches();
});

describe("unmatched router models and 4-tier flagship ranking", () => {
  it("parses real /v1/models metadata and never leaks fabricated 128k context or $0.00 cost into pickers", async () => {
    const rawSparse = parseOpenAICompatModelEntry({ id: "local-mystery-7b", owned_by: "local" });
    expect(rawSparse).toBeDefined();
    const sparseDef = discoveredModelFromRaw(rawSparse!);
    expect(sparseDef.contextWindowKnown).toBe(false);
    expect(sparseDef.maxTokensKnown).toBe(false);
    expect(sparseDef.costUnknown).toBe(true);

    const rawRich = parseOpenAICompatModelEntry({
      id: "local-vision-32b",
      display_name: "Local Vision 32B",
      context_window: 65_536,
      max_output_tokens: 8_192,
      vision: true,
      reasoning: true,
      billing: { mode: "free", label: "Local GPU" },
    });
    expect(rawRich).toBeDefined();
    const richDef = discoveredModelFromRaw(rawRich!);
    expect(richDef.contextWindowKnown).toBeUndefined();
    expect(richDef.costUnknown).toBe(true);

    // Record discovery metadata as registerDiscoveredProviders does.
    setDiscoveredModelMetadata("my-router", "local-mystery-7b", {
      mappingStatus: "unmapped",
      contextWindowKnown: false,
      maxTokensKnown: false,
      costUnknown: true,
    });
    setDiscoveredModelMetadata("my-router", "local-vision-32b", {
      mappingStatus: "unmapped",
      contextWindowKnown: true,
      maxTokensKnown: true,
      costUnknown: true,
      billing: { mode: "free", label: "Local GPU" },
    });
    setDiscoveredModelMetadata("my-router", "claude-sonnet-5-5", {
      canonicalRef: "anthropic/claude-sonnet-5-5",
      mappingStatus: "catalogue-match",
      contextWindowKnown: true,
      maxTokensKnown: true,
      costUnknown: true,
    });

    __setModelCatalogAugmentForTest(async () => []);
    __setModelCatalogImportForTest(
      async () =>
        ({
          discoverAuthStorage: () => ({}),
          discoverModels: async () => ({
            getAll: () => [
              {
                id: "local-mystery-7b",
                name: "local-mystery-7b",
                provider: "my-router",
                api: "openai-completions",
                contextWindow: 128_000,
                maxTokens: 8_192, // secret-scan-ok: model output token limit field
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              },
              {
                id: "local-vision-32b",
                name: "Local Vision 32B",
                provider: "my-router",
                api: "openai-completions",
                contextWindow: 65_536,
                maxTokens: 8_192, // secret-scan-ok: model output token limit field
                reasoning: true,
                input: ["text", "image"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              },
              {
                id: "claude-sonnet-5-5",
                name: "claude-sonnet-5-5",
                provider: "my-router",
                api: "anthropic-messages",
                contextWindow: 1_000_000,
                maxTokens: 64_000, // secret-scan-ok: model output token limit field
                reasoning: true,
                input: ["text", "image"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              },
            ],
          }),
        }) as unknown as Awaited<ReturnType<NonNullable<Parameters<typeof __setModelCatalogImportForTest>[0]>>>,
    );

    const catalog = await loadModelCatalog({ config: {} as PlayerOneConfig, useCache: false });
    const sparse = catalog.find((m) => m.provider === "my-router" && m.id === "local-mystery-7b");
    const rich = catalog.find((m) => m.provider === "my-router" && m.id === "local-vision-32b");
    const mapped = catalog.find((m) => m.provider === "my-router" && m.id === "claude-sonnet-5-5");

    // Every router-listed model shows in the picker.
    expect(sparse).toBeDefined();
    expect(rich).toBeDefined();
    expect(mapped).toBeDefined();

    // Unreported contextWindow is undefined (never 128k); unknown price is undefined + costUnknown: true (never $0.00).
    expect(sparse?.contextWindow).toBeUndefined();
    expect(sparse?.maxTokens).toBeUndefined();
    expect(sparse?.cost).toBeUndefined();
    expect(sparse?.costUnknown).toBe(true);
    expect(sparse?.grades).toBeUndefined();
    expect(sparse?.billing).toBeUndefined();

    // Reported metadata is preserved honestly.
    expect(rich?.name).toBe("Local Vision 32B");
    expect(rich?.contextWindow).toBe(65_536);
    expect(rich?.maxTokens).toBe(8_192);
    expect(rich?.input).toEqual(["text", "image"]);
    expect(rich?.cost).toBeUndefined();
    expect(rich?.costUnknown).toBe(true);
    expect(rich?.billing).toEqual({ mode: "free", label: "Local GPU" });

    // Mapped model inherits canonical metadata while remaining costUnknown when unpriced.
    expect(mapped?.canonicalRef).toBe("anthropic/claude-sonnet-5-5");
    expect(mapped?.cost).toBeUndefined();
    expect(mapped?.costUnknown).toBe(true);
    expect(mapped?.grades?.provider).toBeUndefined();

    // resolveModelCostConfig returns undefined (unknown) for costUnknown rows, while explicit $0 stays $0.
    const cfg: PlayerOneConfig = {
      models: {
        providers: {
          "my-router": {
            baseUrl: "http://127.0.0.1:8317/v1",
            models: [sparseDef],
          },
          "explicit-free": {
            baseUrl: "http://127.0.0.1:8080/v1",
            models: [
              {
                id: "known-free",
                name: "Known Free",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 32_000,
                maxTokens: 4_096, // secret-scan-ok: model output token limit field
              },
            ],
          },
        },
      },
    };
    expect(resolveModelCostConfig({ provider: "my-router", model: "local-mystery-7b", config: cfg })).toBeUndefined();
    expect(resolveModelCostConfig({ provider: "explicit-free", model: "known-free", config: cfg })).toEqual({
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
    expect(
      resolveModelCostConfig({ provider: "my-router", model: "local-mystery-7b", config: cfg, accountPlan: true }),
    ).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  it("ranks graded priced generalists strictly ahead of ungraded/unpriced models, while keeping ungraded-only providers usable", () => {
    const cfg: PlayerOneConfig = {
      models: {
        providers: {
          "mixed-router": {
            baseUrl: "http://127.0.0.1:8317/v1",
            models: [
              {
                id: "ungraded-first",
                name: "Ungraded First",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                costUnknown: true,
                contextWindow: 128_000,
                maxTokens: 8_192, // secret-scan-ok: model output token limit field
              },
              {
                id: "graded-second",
                name: "Graded Second",
                reasoning: true,
                input: ["text"],
                capabilities: { agentic: "native", chat: "native" },
                cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
                contextWindow: 200_000,
                maxTokens: 16_000, // secret-scan-ok: model output token limit field
              },
            ],
          },
          "local-only": {
            baseUrl: "http://127.0.0.1:11434/v1",
            models: [
              {
                id: "llama3.3-local",
                name: "Llama 3.3 Local",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                costUnknown: true,
                contextWindow: 128_000,
                maxTokens: 8_192, // secret-scan-ok: model output token limit field
              },
            ],
          },
        },
      },
    };

    const flagships = resolveProviderFlagships(cfg);
    // Mixed router picks the graded generalist over the earlier ungraded/unpriced model.
    expect(flagships["mixed-router"]).toBe("graded-second");
    // Local-only provider with only ungraded models still remains usable.
    expect(flagships["local-only"]).toBe("llama3.3-local");

    // selectProviderTestModel never treats an unpriced model as cheaper than a priced one.
    const testPick = selectProviderTestModel(
      [
        {
          id: "unpriced-router-model",
          provider: "mixed-router",
          cost: undefined,
          costUnknown: true,
          input: ["text"],
          reasoning: false,
          contextWindow: undefined,
        },
        {
          id: "priced-model",
          provider: "mixed-router",
          cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
          input: ["text"],
          reasoning: false,
          contextWindow: 200_000,
          capabilities: { agentic: "native" },
        },
      ],
      "mixed-router",
    );
    expect(testPick?.id).toBe("priced-model");
  });
});
