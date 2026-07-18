import {
  CURATED,
  recommendedModelForProvider,
  toModelDefinition as projectCuratedModel,
} from "openclaw/plugin-sdk/curated-models";
import type {
  ModelDefinitionConfig,
  ModelProviderConfig,
} from "openclaw/plugin-sdk/provider-models";

export const KIMI_BASE_URL = "https://api.kimi.com/coding/";
const KIMI_CODING_USER_AGENT = "claude-code/0.1.0";
export const KIMI_DEFAULT_MODEL_ID = recommendedModelForProvider("kimi") ?? "kimi-for-coding";
export const KIMI_UPSTREAM_MODEL_ID = "kimi-for-coding";
export const KIMI_LEGACY_MODEL_ID = "k2p5";
const KIMI_CODING_DEFAULT_CONTEXT_WINDOW = 262144;
const KIMI_CODING_DEFAULT_MAX_TOKENS = 32768;
// Plan-billed subscription surface: cost is zero by design (quota, not tokens).
const KIMI_CODING_DEFAULT_COST = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
};

type KimiCatalogEntry = {
  name: string;
  reasoning: boolean;
  input: ModelDefinitionConfig["input"];
  contextWindow: number;
  maxTokens: number;
  cost: ModelDefinitionConfig["cost"];
};

// Compatibility metadata for explicit, non-curated legacy ids: "kimi-code" and
// "k2p5" were this extension's own aliases before the curated group existed
// (the endpoint maps unknown coding-agent model ids to kimi-for-coding, which
// is why they kept working). Kept so an existing config pin still resolves;
// current models always come from the gateway-owned curated catalogue.
const KIMI_LEGACY_MODEL_CATALOG = {
  "kimi-code": {
    name: "Kimi Code (legacy alias)",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: KIMI_CODING_DEFAULT_CONTEXT_WINDOW,
    maxTokens: KIMI_CODING_DEFAULT_MAX_TOKENS, // secret-scan-ok: output-token limit
    cost: KIMI_CODING_DEFAULT_COST,
  },
  k2p5: {
    name: "Kimi Code (legacy model id)",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: KIMI_CODING_DEFAULT_CONTEXT_WINDOW,
    maxTokens: KIMI_CODING_DEFAULT_MAX_TOKENS, // secret-scan-ok: output-token limit
    cost: KIMI_CODING_DEFAULT_COST,
  },
} as const satisfies Record<string, KimiCatalogEntry>;

type KimiLegacyCatalogId = keyof typeof KIMI_LEGACY_MODEL_CATALOG;

export function buildKimiModelDefinition(params: { id: string }): ModelDefinitionConfig {
  const curated = CURATED.kimi.find((model) => model.id === params.id);
  const projected = curated ? projectCuratedModel(curated) : undefined;
  const legacy = KIMI_LEGACY_MODEL_CATALOG[params.id as KimiLegacyCatalogId];
  return {
    id: params.id,
    name: curated?.name ?? legacy?.name ?? `Kimi ${params.id}`,
    reasoning: curated?.reasoning ?? legacy?.reasoning ?? true,
    input: curated?.input
      ? curated.input.filter((value): value is "text" | "image" => value !== "document")
      : legacy?.input
        ? ([...legacy.input] as ("text" | "image")[])
        : ["text"],
    cost: curated?.cost ?? legacy?.cost ?? KIMI_CODING_DEFAULT_COST,
    contextWindow:
      curated?.contextWindow ?? legacy?.contextWindow ?? KIMI_CODING_DEFAULT_CONTEXT_WINDOW,
    maxTokens: curated?.maxTokens ?? legacy?.maxTokens ?? KIMI_CODING_DEFAULT_MAX_TOKENS, // secret-scan-ok: output-token limit
    capabilities: projected?.capabilities,
    releasedAt: curated?.releasedAt,
    tagline: curated?.tagline,
    description: curated?.description,
    recommended: curated?.recommended,
    tokenUsage: curated?.tokenUsage,
  };
}

export function buildKimiCodingProvider(): ModelProviderConfig {
  return {
    baseUrl: KIMI_BASE_URL,
    api: "anthropic-messages",
    headers: {
      "User-Agent": KIMI_CODING_USER_AGENT,
    },
    models: [
      ...CURATED.kimi.map((model) => buildKimiModelDefinition({ id: model.id })),
      ...Object.keys(KIMI_LEGACY_MODEL_CATALOG).map((id) => buildKimiModelDefinition({ id })),
    ],
  };
}

export const KIMI_CODING_BASE_URL = KIMI_BASE_URL;
export const KIMI_CODING_DEFAULT_MODEL_ID = KIMI_DEFAULT_MODEL_ID;
export const KIMI_CODING_LEGACY_MODEL_ID = KIMI_LEGACY_MODEL_ID;
export const buildKimiProvider = buildKimiCodingProvider;
