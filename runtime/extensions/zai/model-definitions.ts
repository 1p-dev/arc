import {
  CURATED,
  recommendedModelForProvider,
  toModelDefinition as projectCuratedModel,
} from "easy/plugin-sdk/curated-models";
import type { ModelDefinitionConfig } from "easy/plugin-sdk/provider-models";

export const ZAI_CODING_GLOBAL_BASE_URL = "https://api.z.ai/api/coding/paas/v4";
export const ZAI_CODING_CN_BASE_URL = "https://open.bigmodel.cn/api/coding/paas/v4";
export const ZAI_GLOBAL_BASE_URL = "https://api.z.ai/api/paas/v4";
export const ZAI_CN_BASE_URL = "https://open.bigmodel.cn/api/paas/v4";
export const ZAI_DEFAULT_MODEL_ID = recommendedModelForProvider("zai") ?? "glm-5.3";
export const ZAI_DEFAULT_MODEL_REF = `zai/${ZAI_DEFAULT_MODEL_ID}`;

type ZaiCatalogEntry = {
  name: string;
  reasoning: boolean;
  input: ModelDefinitionConfig["input"];
  contextWindow: number;
  maxTokens: number;
  cost: ModelDefinitionConfig["cost"];
};

const ZAI_DEFAULT_ROW = CURATED.zai.find((model) => model.id === ZAI_DEFAULT_MODEL_ID);

export const ZAI_DEFAULT_COST = {
  ...(ZAI_DEFAULT_ROW?.cost ?? { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 }),
} satisfies ModelDefinitionConfig["cost"];

// Compatibility metadata for explicit, non-curated legacy ids. Current models
// always resolve from the gateway-owned curated catalogue above. GLM-5.2, 5.1,
// 5, 5 Turbo and 4.7 left the catalogue on 2026-09-24 as superseded by the
// GLM-5.3 tiers; their figures stay here so an explicit id is still priced.
const ZAI_LEGACY_MODEL_CATALOG = {
  "glm-5.2": {
    name: "GLM-5.2",
    reasoning: true,
    input: ["text"],
    contextWindow: 1000000,
    maxTokens: 131072,
    cost: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
  },
  "glm-5.1": {
    name: "GLM-5.1",
    reasoning: true,
    input: ["text"],
    contextWindow: 202800,
    maxTokens: 131072,
    cost: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
  },
  "glm-5": {
    name: "GLM-5",
    reasoning: true,
    input: ["text"],
    contextWindow: 202800,
    maxTokens: 131072,
    cost: { input: 1, output: 3.2, cacheRead: 0.2, cacheWrite: 0 },
  },
  "glm-5-turbo": {
    name: "GLM-5 Turbo",
    reasoning: true,
    input: ["text"],
    contextWindow: 202800,
    maxTokens: 131100,
    cost: { input: 1.2, output: 4, cacheRead: 0.24, cacheWrite: 0 },
  },
  "glm-4.7": {
    name: "GLM-4.7",
    reasoning: true,
    input: ["text"],
    contextWindow: 204800,
    maxTokens: 131072,
    cost: { input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0 },
  },
  "glm-4.7-flash": {
    name: "GLM-4.7 Flash",
    reasoning: true,
    input: ["text"],
    contextWindow: 200000,
    maxTokens: 131072,
    cost: { input: 0.07, output: 0.4, cacheRead: 0, cacheWrite: 0 },
  },
  "glm-4.7-flashx": {
    name: "GLM-4.7 FlashX",
    reasoning: true,
    input: ["text"],
    contextWindow: 200000,
    maxTokens: 128000,
    cost: { input: 0.06, output: 0.4, cacheRead: 0.01, cacheWrite: 0 },
  },
  "glm-4.6": {
    name: "GLM-4.6",
    reasoning: true,
    input: ["text"],
    contextWindow: 204800,
    maxTokens: 131072,
    cost: { input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0 },
  },
  "glm-4.6v": {
    name: "GLM-4.6V",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 128000,
    maxTokens: 32768,
    cost: { input: 0.3, output: 0.9, cacheRead: 0, cacheWrite: 0 },
  },
  "glm-4.5": {
    name: "GLM-4.5",
    reasoning: true,
    input: ["text"],
    contextWindow: 131072,
    maxTokens: 98304,
    cost: { input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0 },
  },
  "glm-4.5-air": {
    name: "GLM-4.5 Air",
    reasoning: true,
    input: ["text"],
    contextWindow: 131072,
    maxTokens: 98304,
    cost: { input: 0.2, output: 1.1, cacheRead: 0.03, cacheWrite: 0 },
  },
  "glm-4.5-flash": {
    name: "GLM-4.5 Flash",
    reasoning: true,
    input: ["text"],
    contextWindow: 131072,
    maxTokens: 98304,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  },
  "glm-4.5v": {
    name: "GLM-4.5V",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 64000,
    maxTokens: 16384,
    cost: { input: 0.6, output: 1.8, cacheRead: 0, cacheWrite: 0 },
  },
} as const satisfies Record<string, ZaiCatalogEntry>;

type ZaiLegacyCatalogId = keyof typeof ZAI_LEGACY_MODEL_CATALOG;

export function resolveZaiBaseUrl(endpoint?: string): string {
  switch (endpoint) {
    case "coding-cn":
      return ZAI_CODING_CN_BASE_URL;
    case "global":
      return ZAI_GLOBAL_BASE_URL;
    case "cn":
      return ZAI_CN_BASE_URL;
    case "coding-global":
      return ZAI_CODING_GLOBAL_BASE_URL;
    default:
      return ZAI_GLOBAL_BASE_URL;
  }
}

export function buildZaiModelDefinition(params: {
  id: string;
  name?: string;
  reasoning?: boolean;
  input?: ModelDefinitionConfig["input"];
  cost?: ModelDefinitionConfig["cost"];
  contextWindow?: number;
  maxTokens?: number;
}): ModelDefinitionConfig {
  const curated = CURATED.zai.find((model) => model.id === params.id);
  const projected = curated ? projectCuratedModel(curated) : undefined;
  const legacy = ZAI_LEGACY_MODEL_CATALOG[params.id as ZaiLegacyCatalogId];
  return {
    id: params.id,
    name: params.name ?? curated?.name ?? legacy?.name ?? `GLM ${params.id}`,
    reasoning: params.reasoning ?? curated?.reasoning ?? legacy?.reasoning ?? true,
    input:
      params.input ??
      (curated?.input
        ? curated.input.filter((value): value is "text" | "image" => value !== "document")
        : legacy?.input
          ? ([...legacy.input] as ("text" | "image")[])
          : ["text"]),
    cost: params.cost ?? curated?.cost ?? legacy?.cost ?? ZAI_DEFAULT_COST,
    contextWindow: params.contextWindow ?? curated?.contextWindow ?? legacy?.contextWindow ?? 202800,
    maxTokens: params.maxTokens ?? curated?.maxTokens ?? legacy?.maxTokens ?? 131072, // secret-scan-ok: output-token limit
    capabilities: projected?.capabilities,
    releasedAt: curated?.releasedAt,
    tagline: curated?.tagline,
    description: curated?.description,
    recommended: curated?.recommended,
    tokenUsage: curated?.tokenUsage,
  };
}
