import OpenAI from "openai";
import { describe, expect, it } from "vitest";
import { supportsXHighThinking } from "../../src/auto-reply/thinking.js";
import { realCatalogue } from "../../test/helpers/models.js";
import { buildOpenAICodexProviderPlugin } from "./openai-codex-provider.js";
import { buildOpenAIProvider } from "./openai-provider.js";

const OPENAI_API_KEY = process.env.OPENAI_API_KEY ?? "";
const DEFAULT_LIVE_MODEL_IDS = ["gpt-5.4-mini", "gpt-5.4-nano"] as const;
const liveEnabled = OPENAI_API_KEY.trim().length > 0 && process.env.PLAYER_ONE_LIVE_TEST === "1";
const describeLive = liveEnabled ? describe : describe.skip;

type LiveModelCase = {
  modelId: string;
  templateId: string;
  templateName: string;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
};

function resolveLiveModelCase(modelId: string): LiveModelCase {
  switch (modelId) {
    case "gpt-5.5":
      return {
        modelId,
        templateId: "gpt-5.4",
        templateName: "gpt-5.4",
        cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1_050_000,
        maxTokens: 128_000,
      };
    case "gpt-5.5-pro":
      return {
        modelId,
        templateId: "gpt-5.4-pro",
        templateName: "gpt-5.4-pro",
        cost: { input: 15, output: 60, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1_050_000,
        maxTokens: 128_000,
      };
    case "gpt-5.4":
      return {
        modelId,
        templateId: "gpt-5.2",
        templateName: "GPT-5.2",
        cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 400_000,
        maxTokens: 128_000,
      };
    case "gpt-5.4-pro":
      return {
        modelId,
        templateId: "gpt-5.2-pro",
        templateName: "GPT-5.2 Pro",
        cost: { input: 15, output: 60, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 400_000,
        maxTokens: 128_000,
      };
    case "gpt-5.4-mini":
      return {
        modelId,
        templateId: "gpt-5-mini",
        templateName: "GPT-5 mini",
        cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 400_000,
        maxTokens: 128_000,
      };
    case "gpt-5.4-nano":
      return {
        modelId,
        templateId: "gpt-5-nano",
        templateName: "GPT-5 nano",
        cost: { input: 0.5, output: 1, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200_000,
        maxTokens: 64_000,
      };
    default:
      throw new Error(`Unsupported live OpenAI model: ${modelId}`);
  }
}

function resolveLiveModelCases(raw?: string): LiveModelCase[] {
  const requested = raw
    ?.split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const modelIds = requested?.length ? requested : [...DEFAULT_LIVE_MODEL_IDS];
  return [...new Set(modelIds)].map((modelId) => resolveLiveModelCase(modelId));
}

describe("buildOpenAIProvider", () => {
  // The curated catalogue is openai's only model source: no forward-compat shim
  // clones a template for an id the catalogue does not list (2026-09-24).
  it("resolves no dynamic model: the catalogue is its only model source", () => {
    expect(buildOpenAIProvider().resolveDynamicModel).toBeUndefined();
  });

  it("surfaces forward-compatible GPT-5 models in xhigh and augmented catalog metadata", () => {
    const provider = buildOpenAIProvider();

    // xhigh support is no longer a provider-level hook. It resolves through
    // supportsBuiltInXHighThinking (src/auto-reply/thinking.shared.ts), and as
    // of 2026-08-16 the curated catalogue is its ONLY source: the uncurated id
    // lists this used to fall back to are gone, along with the GPT-5.4 family
    // they named. Assert the capability where it actually lives, so this keeps
    // testing the behaviour rather than a hook that moved.
    expect(provider.supportsXHighThinking).toBeUndefined();
    // The OpenAI rows that list xhigh, found by what they are, never by id.
    const xhighIds = realCatalogue
      .all()
      .filter((handle) => handle.provider === "openai" && handle.row.effort?.levels.includes("xhigh"))
      .map((handle) => handle.id);
    expect(xhighIds.length).toBeGreaterThan(0);
    for (const modelId of xhighIds) {
      expect(supportsXHighThinking("openai", modelId)).toBe(true);
    }
    expect(supportsXHighThinking("openai", "gpt-4o")).toBe(false);
    // Retired or superseded, so no longer xhigh from anywhere.
    expect(supportsXHighThinking("openai", "gpt-5.4-mini")).toBe(false);
    expect(supportsXHighThinking("openai", "gpt-5.5-pro")).toBe(false);

    // augmentModelCatalog was deliberately dropped, not moved: the player-one-models
    // plugin records that it "no longer AUGMENTS the catalogue"
    // (plugin/extensions/player-one-models/index.ts), and the catalogue is the only
    // model source, so the bundled provider exposes no catalogue hook at all.
    expect(provider.augmentModelCatalog).toBeUndefined();
  });

  // Both hooks moved out of the bundled extension into the player-one-models plugin,
  // which owns supportsXHighThinking and isModernModelRef for openai and
  // openai-codex (plugin/extensions/player-one-models/index.ts:136-150) and covers the
  // forward-compat ids this used to assert here. The bundled provider is meant
  // to expose neither, so pin that; the 5.2+ boundary itself belongs to a test
  // beside player-one-models, not to this file.
  it("leaves modern-model classification to the shared filter, not the provider", () => {
    const provider = buildOpenAIProvider();
    const codexProvider = buildOpenAICodexProviderPlugin();

    expect(provider.isModernModelRef).toBeUndefined();
    expect(codexProvider.isModernModelRef).toBeUndefined();
  });
});

describeLive("buildOpenAIProvider live", () => {
  it.each(resolveLiveModelCases(process.env.PLAYER_ONE_LIVE_OPENAI_MODELS))(
    "resolves %s and completes through the OpenAI responses API",
    async (liveCase) => {
      const provider = buildOpenAIProvider();
      const registry = {
        find(providerId: string, id: string) {
          if (providerId !== "openai") {
            return null;
          }
          if (id === liveCase.templateId) {
            return {
              id: liveCase.templateId,
              name: liveCase.templateName,
              provider: "openai",
              api: "openai-completions",
              baseUrl: "https://api.openai.com/v1",
              reasoning: true,
              input: ["text", "image"],
              cost: liveCase.cost,
              contextWindow: liveCase.contextWindow,
              maxTokens: liveCase.maxTokens,
            };
          }
          return null;
        },
      };

      const resolved = provider.resolveDynamicModel?.({
        provider: "openai",
        modelId: liveCase.modelId,
        modelRegistry: registry as never,
      });
      if (!resolved) {
        throw new Error(`openai provider did not resolve ${liveCase.modelId}`);
      }

      const normalized = provider.normalizeResolvedModel?.({
        provider: "openai",
        modelId: resolved.id,
        model: resolved,
      });

      expect(normalized).toMatchObject({
        provider: "openai",
        id: liveCase.modelId,
        api: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
      });

      const client = new OpenAI({
        apiKey: OPENAI_API_KEY,
        baseURL: normalized?.baseUrl,
      });

      const response = await client.responses.create({
        model: normalized?.id ?? liveCase.modelId,
        input: "Reply with exactly OK.",
        max_output_tokens: 16,
      });

      expect(response.output_text.trim()).toMatch(/^OK[.!]?$/);
    },
    30_000,
  );
});
