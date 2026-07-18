import {
  CURATED,
  recommendedModelForProvider,
  toModelDefinition as projectCuratedModel,
} from "openclaw/plugin-sdk/curated-models";
import type {
  ModelDefinitionConfig,
  ModelProviderConfig,
} from "openclaw/plugin-sdk/provider-models";

export const MOONSHOT_BASE_URL = "https://api.moonshot.ai/v1";
export const MOONSHOT_DEFAULT_MODEL_ID = recommendedModelForProvider("moonshot") ?? "kimi-k3";

type MoonshotCatalogEntry = {
  name: string;
  reasoning: boolean;
  input: ModelDefinitionConfig["input"];
  contextWindow: number;
  maxTokens: number;
  cost: ModelDefinitionConfig["cost"];
};

// Compatibility metadata for explicit, non-curated legacy ids. kimi-k2.5 is
// closed to new users and sunsets 2026-08-31; it stays here (NOT curated) so an
// existing config pin keeps real pricing until the sunset. The retired
// kimi-k2-* preview ids are gone upstream (2026-05-25) and are stripped by
// plugin/src/removed-models.ts instead. Current models always resolve from the
// gateway-owned curated catalogue.
const MOONSHOT_LEGACY_MODEL_CATALOG = {
  "kimi-k2.5": {
    name: "Kimi K2.5",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 262144,
    maxTokens: 32768,
    cost: { input: 0.6, output: 3, cacheRead: 0.1, cacheWrite: 0 },
  },
} as const satisfies Record<string, MoonshotCatalogEntry>;

type MoonshotLegacyCatalogId = keyof typeof MOONSHOT_LEGACY_MODEL_CATALOG;

export function buildMoonshotModelDefinition(params: {
  id: string;
  name?: string;
  reasoning?: boolean;
  input?: ModelDefinitionConfig["input"];
  cost?: ModelDefinitionConfig["cost"];
  contextWindow?: number;
  maxTokens?: number;
}): ModelDefinitionConfig {
  const curated = CURATED.moonshot.find((model) => model.id === params.id);
  const projected = curated ? projectCuratedModel(curated) : undefined;
  const legacy = MOONSHOT_LEGACY_MODEL_CATALOG[params.id as MoonshotLegacyCatalogId];
  return {
    id: params.id,
    name: params.name ?? curated?.name ?? legacy?.name ?? `Kimi ${params.id}`,
    reasoning: params.reasoning ?? curated?.reasoning ?? legacy?.reasoning ?? true,
    input:
      params.input ??
      (curated?.input
        ? curated.input.filter((value): value is "text" | "image" => value !== "document")
        : legacy?.input
          ? ([...legacy.input] as ("text" | "image")[])
          : ["text"]),
    cost: params.cost ??
      curated?.cost ??
      legacy?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow:
      params.contextWindow ?? curated?.contextWindow ?? legacy?.contextWindow ?? 262144,
    maxTokens: params.maxTokens ?? curated?.maxTokens ?? legacy?.maxTokens ?? 32768, // secret-scan-ok: output-token limit
    capabilities: projected?.capabilities,
    releasedAt: curated?.releasedAt,
    tagline: curated?.tagline,
    description: curated?.description,
    recommended: curated?.recommended,
    tokenUsage: curated?.tokenUsage,
  };
}

export function buildMoonshotProvider(): ModelProviderConfig {
  return {
    baseUrl: MOONSHOT_BASE_URL,
    api: "openai-completions",
    models: CURATED.moonshot.map((model) => buildMoonshotModelDefinition({ id: model.id })),
  };
}
