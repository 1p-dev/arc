import type { OpenAICompletionsCompat } from "@earendil-works/pi-ai";
import type { SecretInput } from "./types.secrets.js";

export const MODEL_APIS = [
  "openai-completions",
  "openai-responses",
  "openai-codex-responses",
  "anthropic-messages",
  "google-generative-ai",
  "github-copilot",
  "bedrock-converse-stream",
  "ollama",
] as const;

export type ModelApi = (typeof MODEL_APIS)[number];

type SupportedOpenAICompatFields = Pick<
  OpenAICompletionsCompat,
  | "supportsStore"
  | "supportsDeveloperRole"
  | "supportsReasoningEffort"
  | "supportsUsageInStreaming"
  | "supportsStrictMode"
  | "maxTokensField"
  | "requiresToolResultName"
  | "requiresAssistantAfterToolResult"
  | "requiresThinkingAsText"
>;

type SupportedThinkingFormat =
  | NonNullable<OpenAICompletionsCompat["thinkingFormat"]>
  | "openrouter"
  | "qwen-chat-template";

export type ModelCompatConfig = SupportedOpenAICompatFields & {
  thinkingFormat?: SupportedThinkingFormat;
  supportsTools?: boolean;
  toolSchemaProfile?: "xai";
  nativeWebSearchTool?: boolean;
  toolCallArgumentsEncoding?: "html-entities";
  requiresMistralToolIds?: boolean;
  requiresOpenAiAnthropicToolPayload?: boolean;
  /**
   * Anthropic only, and ours rather than pi's: this model may be sent its
   * agent's whole permitted tool surface up front, with everything past the
   * kernel declared `defer_loading: true`, so a mid-session `tools_load` stops
   * editing the `tools` array and re-caching the prefix behind it. The
   * catalogue owns the switch; absent means today's path, byte for byte.
   */
  supportsDeferredToolUniverse?: boolean;
};

export type ModelProviderAuthMode = "api-key" | "aws-sdk" | "oauth" | "token";

/** Suitability of a model for a routing role (see src/agents/routing/roles.ts). */
export type ModelCapabilityGrade = "native" | "limited" | "unsupported";

export type ModelDefinitionConfig = {
  id: string;
  name: string;
  api?: ModelApi;
  reasoning: boolean;
  input: Array<"text" | "image">;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  };
  contextWindow: number;
  maxTokens: number;
  headers?: Record<string, string>;
  compat?: ModelCompatConfig;
  /** Role suitability grades; absent key = unknown = allowed without badge. */
  capabilities?: Record<string, ModelCapabilityGrade>;
  /** Public release date (ISO YYYY-MM-DD); written by curated injectors, display only. */
  releasedAt?: string;
  /** One-liner shown under the model in pickers; written by curated injectors. */
  tagline?: string;
  /** Longer detail shown in the model adder; written by curated injectors. */
  description?: string;
  /** The provider's default pick (one per provider); leads the implicit routing default. */
  recommended?: boolean;
  /**
   * Retired: nothing reads it. It is still accepted, so a config that sets it
   * keeps loading; the catalogue's power, cost and speed grades replaced it.
   */
  tokenUsage?: "low" | "average" | "high";
  /** This row's PURPOSE is failure injection; excluded from the test-model
   *  derivation. Key owned by canon test-model.ts; set only by fixture rows. */
  faultInjection?: boolean;
  /** Canonical `<provider>/<modelId>` in the signed catalogue when mapped by a router provider. */
  canonicalRef?: string;
  /** False when `contextWindow` is only a fallback placeholder (not reported by the endpoint or catalogue). */
  contextWindowKnown?: boolean;
  /** False when `maxTokens` is only a fallback placeholder (not reported by the endpoint or catalogue). */
  maxTokensKnown?: boolean;
  /** True when `cost` is a zero placeholder because no price is known (must read as unknown, never $0.00). */
  costUnknown?: boolean;
};

export type ModelProviderConfig = {
  baseUrl: string;
  auth?: ModelProviderAuthMode;
  api?: ModelApi;
  injectNumCtxForOpenAICompat?: boolean;
  headers?: Record<string, SecretInput>;
  authHeader?: boolean;
  models: ModelDefinitionConfig[];
};

/**
 * A provider as the generated `models.json` carries it: the config's entry and
 * the registration marker pi's model registry needs on a provider with models
 * (a non-secret marker or the connection's own value, filled from the
 * provider's connection; agents/models-config.providers.ts). The config's own
 * type has none: `models.providers.<id>.apiKey` is retired, refused by the
 * schema and removed on load (retired-provider-keys.ts), since a provider's
 * key is its connection's.
 */
export type ModelsJsonProviderConfig = ModelProviderConfig & {
  apiKey?: SecretInput;
};

export type BedrockDiscoveryConfig = {
  enabled?: boolean;
  region?: string;
  providerFilter?: string[];
  refreshInterval?: number;
  defaultContextWindow?: number;
  defaultMaxTokens?: number;
};

export type ModelsConfig = {
  mode?: "merge" | "replace";
  providers?: Record<string, ModelProviderConfig>;
  bedrockDiscovery?: BedrockDiscoveryConfig;
  /**
   * Per provider id: send the model's thinking blocks back instead of
   * stripping them, under explicit binding controls (#888, step 2). Overrides
   * the provider's code default, which is false everywhere. A map of its own
   * rather than a field on `providers.<id>`, because an entry there is an
   * endpoint definition (baseUrl and models required) that would take over a
   * built-in provider.
   */
  thinkingReplayByProvider?: Record<string, boolean>;
};
