import type { PlayerOneConfig } from "../config/config.js";
import { loadPluginManifestRegistry } from "../plugins/manifest-registry.js";
import { resolveProviderCapabilitiesWithPlugin as resolveProviderCapabilitiesWithPluginRuntime } from "../plugins/provider-runtime.js";
import { normalizeProviderId } from "./model-selection.js";

export type ProviderPromptCachePolicy =
  | "unknown"
  | "none"
  | "anthropic-native"
  | "bedrock-converse"
  | "openai-responses"
  | "openrouter-claude"
  | {
      kind: "fixed";
      ms: number;
      /** When set, only these lower-cased model ids are cached; all others return "none". */
      cachedModelIds?: readonly string[];
    };

export type ProviderCapabilities = {
  anthropicToolSchemaMode: "native" | "openai-functions";
  anthropicToolChoiceMode: "native" | "openai-string-modes";
  openAiPayloadNormalizationMode: "default" | "moonshot-thinking" | "siliconflow-thinking-off";
  providerFamily: "default" | "openai" | "anthropic";
  preserveAnthropicThinkingSignatures: boolean;
  openAiCompatTurnValidation: boolean;
  geminiThoughtSignatureSanitization: boolean;
  transcriptToolCallIdMode: "default" | "strict9";
  transcriptToolCallIdModelHints: string[];
  geminiThoughtSignatureModelHints: string[];
  dropThinkingBlockModelHints: string[];
  /**
   * Send the model's thinking blocks back instead of stripping them (#888,
   * step 2). Applies to the models `dropThinkingBlockModelHints` names: with it
   * on they are no longer stripped. It decides only that; what the provider
   * does with a block whose prefix changed is the request shaper's
   * (`anthropic-request-shape.ts`), which asks a binding model to drop such a
   * block on every request whether blocks are sent or not. Anthropic requires
   * the blocks back within a tool loop and binds each to the exact prefix before
   * it, which is safe only while every history the runtime sends is
   * append-only. False in code for every provider; the operator turns it on per
   * provider with `models.thinkingReplayByProvider.<id>: true`, which is read
   * wherever the lookup is handed the config.
   */
  anthropicThinkingReplay: boolean;
  /** Whether the provider accepts Anthropic's native `cache_control` blocks directly on `anthropic-messages`. */
  anthropicNativeCacheControl: boolean;
  /** Whether the provider supports `RunToolPlan` (`defer_loading: true`) on `anthropic-messages`. */
  anthropicRunToolPlan: boolean;
  /** Published prompt-cache lifetime strategy for `prompt-cache-lifetime.ts`. */
  promptCachePolicy: ProviderPromptCachePolicy;
  /** Whether OpenAI-compatible connections to this provider inject Ollama's `num_ctx`. */
  ollamaCompatNumCtx: boolean;
  /** Whether this provider uses the persistent OpenAI Responses WebSocket transport. */
  supportsOpenAIWebSocketTransport: boolean;
  /** Whether this provider uses the GCP IAM Anthropic Vertex transport. */
  usesAnthropicVertexTransport: boolean;
  /** Whether malformed Anthropic tool-call JSON arguments from this provider should be repaired. */
  repairMalformedAnthropicToolCallArguments: boolean;
  /** Shared account-testing family key when aliases share one credential (e.g. google / gemini -> google-ai-studio). */
  accountFamily?: string;
  /** Whether the provider's subscription plan tier comes from a separate best-effort profile call that may transiently miss. */
  transientPlanProfile: boolean;
};

export type ProviderCapabilityLookupOptions = {
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
};

const DEFAULT_PROVIDER_CAPABILITIES: ProviderCapabilities = {
  anthropicToolSchemaMode: "native",
  anthropicToolChoiceMode: "native",
  openAiPayloadNormalizationMode: "default",
  providerFamily: "default",
  preserveAnthropicThinkingSignatures: true,
  openAiCompatTurnValidation: true,
  geminiThoughtSignatureSanitization: false,
  transcriptToolCallIdMode: "default",
  transcriptToolCallIdModelHints: [],
  geminiThoughtSignatureModelHints: [],
  dropThinkingBlockModelHints: [],
  anthropicThinkingReplay: false,
  anthropicNativeCacheControl: false,
  anthropicRunToolPlan: false,
  promptCachePolicy: "unknown",
  ollamaCompatNumCtx: false,
  supportsOpenAIWebSocketTransport: false,
  usesAnthropicVertexTransport: false,
  repairMalformedAnthropicToolCallArguments: false,
  transientPlanProfile: false,
};

const CORE_PROVIDER_CAPABILITIES: Record<string, Partial<ProviderCapabilities>> = {
  "anthropic-vertex": {
    providerFamily: "anthropic",
    dropThinkingBlockModelHints: ["claude"],
    anthropicNativeCacheControl: true,
    anthropicRunToolPlan: false,
    promptCachePolicy: "anthropic-native",
    usesAnthropicVertexTransport: true,
  },
  "amazon-bedrock": {
    providerFamily: "anthropic",
    dropThinkingBlockModelHints: ["claude"],
    anthropicNativeCacheControl: false,
    anthropicRunToolPlan: false,
    promptCachePolicy: "bedrock-converse",
  },
  "cloud-ollama": {
    promptCachePolicy: "none",
  },
  gemini: {
    accountFamily: "google-ai-studio",
  },
  groq: {
    promptCachePolicy: {
      kind: "fixed",
      ms: 2 * 60 * 60_000,
      cachedModelIds: ["openai/gpt-oss-20b", "openai/gpt-oss-120b", "openai/gpt-oss-safeguard-20b"],
    },
  },
  siliconflow: {
    openAiPayloadNormalizationMode: "siliconflow-thinking-off",
  },
};

// THE authoritative static capability registry for BUNDLED provider plugins
// (step 1 of moving bundled-provider data runtime-side, 2026-07-18). Resolution
// consults THIS table first; the plugin-runtime lookup below runs ONLY for
// providers absent here (workspace / third-party plugins). Before this flip,
// every capability lookup -- including per-turn dispatch checks like
// usesMoonshotThinkingPayloadCompat -- cold-loaded the whole plugin registry
// (minutes on a cold jiti cache; the 800s provider-capabilities test).
//
// Keep entries in sync with the bundled extensions' registerProvider
// `capabilities` declarations (which remain as documentation and as the
// authority for the third-party lookup path). Keys are normalizeProviderId
// canonical ids, so aliases (kimi-code / kimi-coding, opencode-go-auth, ...)
// resolve through their canonical entry.
const BUNDLED_PROVIDER_CAPABILITIES: Record<string, Partial<ProviderCapabilities>> = {
  anthropic: {
    providerFamily: "anthropic",
    dropThinkingBlockModelHints: ["claude"],
    // #888 step 2 is off in code. The Claude API offers the binding controls,
    // so this is the first provider to turn on, with
    // `models.thinkingReplayByProvider.anthropic: true` once step 1 is measured.
    anthropicThinkingReplay: false,
    anthropicNativeCacheControl: true,
    anthropicRunToolPlan: true,
    promptCachePolicy: "anthropic-native",
    transientPlanProfile: true,
  },
  "github-copilot": {
    dropThinkingBlockModelHints: ["claude"],
  },
  google: {
    accountFamily: "google-ai-studio",
  },
  "google-antigravity": {
    transientPlanProfile: true,
  },
  kilocode: {
    geminiThoughtSignatureSanitization: true,
    geminiThoughtSignatureModelHints: ["gemini"],
  },
  // Kimi Code subscription (anthropic-messages): upstream does not accept
  // replayed Anthropic thinking signatures.
  kimi: {
    preserveAnthropicThinkingSignatures: false,
    repairMalformedAnthropicToolCallArguments: true,
  },
  mistral: {
    transcriptToolCallIdMode: "strict9",
    transcriptToolCallIdModelHints: [
      "mistral",
      "mixtral",
      "codestral",
      "pixtral",
      "devstral",
      "ministral",
      "mistralai",
    ],
  },
  moonshot: {
    openAiPayloadNormalizationMode: "moonshot-thinking",
    promptCachePolicy: { kind: "fixed", ms: 5 * 60_000 },
  },
  ollama: {
    ollamaCompatNumCtx: true,
  },
  opencode: {
    openAiCompatTurnValidation: false,
    geminiThoughtSignatureSanitization: true,
    geminiThoughtSignatureModelHints: ["gemini"],
  },
  "opencode-go": {
    openAiCompatTurnValidation: false,
    geminiThoughtSignatureSanitization: true,
    geminiThoughtSignatureModelHints: ["gemini"],
  },
  openai: {
    providerFamily: "openai",
    promptCachePolicy: "openai-responses",
    supportsOpenAIWebSocketTransport: true,
  },
  "openai-codex": {
    providerFamily: "openai",
  },
  openrouter: {
    openAiCompatTurnValidation: false,
    geminiThoughtSignatureSanitization: true,
    geminiThoughtSignatureModelHints: ["gemini"],
    promptCachePolicy: "openrouter-claude",
  },
};

const defaultResolveProviderCapabilitiesWithPlugin = resolveProviderCapabilitiesWithPluginRuntime;
const providerCapabilityDeps = {
  resolveProviderCapabilitiesWithPlugin: defaultResolveProviderCapabilitiesWithPlugin,
};

export const __testing = {
  setResolveProviderCapabilitiesWithPluginForTest(
    resolveProviderCapabilitiesWithPlugin?: typeof defaultResolveProviderCapabilitiesWithPlugin,
  ): void {
    providerCapabilityDeps.resolveProviderCapabilitiesWithPlugin =
      resolveProviderCapabilitiesWithPlugin ?? defaultResolveProviderCapabilitiesWithPlugin;
  },
  resetDepsForTests(): void {
    providerCapabilityDeps.resolveProviderCapabilitiesWithPlugin =
      defaultResolveProviderCapabilitiesWithPlugin;
  },
};

let cachedBundledManifestProviderIds: ReadonlySet<string> | undefined;

function getBundledManifestProviderIds(): ReadonlySet<string> {
  if (cachedBundledManifestProviderIds) {
    return cachedBundledManifestProviderIds;
  }
  const ids = new Set<string>();
  const registry = loadPluginManifestRegistry({});
  for (const plugin of registry.plugins) {
    if (plugin.origin !== "bundled") {
      continue;
    }
    for (const providerId of plugin.providers) {
      const normalized = normalizeProviderId(providerId);
      if (normalized) {
        ids.add(normalized);
      }
    }
    for (const providerId of Object.keys(plugin.providerLabels ?? {})) {
      const normalized = normalizeProviderId(providerId);
      if (normalized) {
        ids.add(normalized);
      }
    }
  }
  cachedBundledManifestProviderIds = ids;
  return ids;
}

export function resolveProviderCapabilities(
  provider?: string | null,
  options?: ProviderCapabilityLookupOptions,
): ProviderCapabilities {
  const normalized = normalizeProviderId(provider ?? "");
  // Own-property guards: a crafted provider id like "__proto__" must not
  // resolve to Object.prototype members.
  const core = Object.hasOwn(CORE_PROVIDER_CAPABILITIES, normalized)
    ? CORE_PROVIDER_CAPABILITIES[normalized]
    : undefined;
  const bundled = Object.hasOwn(BUNDLED_PROVIDER_CAPABILITIES, normalized)
    ? BUNDLED_PROVIDER_CAPABILITIES[normalized]
    : undefined;
  // Static-first: bundled providers NEVER trigger a plugin-registry load on
  // this path (whether they declare overrides in BUNDLED_PROVIDER_CAPABILITIES
  // or inherit defaults via their bundled manifest). The runtime lookup runs
  // only for provider ids the gateway does not bundle (workspace / third-party
  // plugins), which is also the only case where a plugin can legitimately own
  // the capability declaration.
  const isKnownBundledDefault = Boolean(
    normalized && !bundled && !core && getBundledManifestProviderIds().has(normalized),
  );
  const pluginCapabilities =
    normalized && !bundled && !core && !isKnownBundledDefault
      ? providerCapabilityDeps.resolveProviderCapabilitiesWithPlugin({
          provider: normalized,
          config: options?.config,
          workspaceDir: options?.workspaceDir,
          env: options?.env,
        })
      : undefined;
  const resolved = {
    ...DEFAULT_PROVIDER_CAPABILITIES,
    ...core,
    ...(bundled ?? pluginCapabilities),
  };
  const configuredReplay = configuredThinkingReplay(options?.config, normalized);
  return configuredReplay === undefined
    ? resolved
    : { ...resolved, anthropicThinkingReplay: configuredReplay };
}

/**
 * The operator's `models.thinkingReplayByProvider` value for a provider, when
 * the config sets one (#888, step 2). Keys are normalised like provider ids,
 * so an alias turns on its canonical provider.
 */
function configuredThinkingReplay(
  config: PlayerOneConfig | undefined,
  provider: string,
): boolean | undefined {
  const byProvider = config?.models?.thinkingReplayByProvider;
  if (!provider || !byProvider || typeof byProvider !== "object") {
    return undefined;
  }
  for (const [key, value] of Object.entries(byProvider)) {
    if (typeof value === "boolean" && normalizeProviderId(key) === provider) {
      return value;
    }
  }
  return undefined;
}

export function preservesAnthropicThinkingSignatures(
  provider?: string | null,
  options?: ProviderCapabilityLookupOptions,
): boolean {
  return resolveProviderCapabilities(provider, options).preserveAnthropicThinkingSignatures;
}

export function requiresOpenAiCompatibleAnthropicToolPayload(
  provider?: string | null,
  options?: ProviderCapabilityLookupOptions,
): boolean {
  const capabilities = resolveProviderCapabilities(provider, options);
  return (
    capabilities.anthropicToolSchemaMode !== "native" ||
    capabilities.anthropicToolChoiceMode !== "native"
  );
}

export function usesOpenAiFunctionAnthropicToolSchema(
  provider?: string | null,
  options?: ProviderCapabilityLookupOptions,
): boolean {
  return (
    resolveProviderCapabilities(provider, options).anthropicToolSchemaMode === "openai-functions"
  );
}

export function usesOpenAiStringModeAnthropicToolChoice(
  provider?: string | null,
  options?: ProviderCapabilityLookupOptions,
): boolean {
  return (
    resolveProviderCapabilities(provider, options).anthropicToolChoiceMode === "openai-string-modes"
  );
}

export function supportsOpenAiCompatTurnValidation(
  provider?: string | null,
  options?: ProviderCapabilityLookupOptions,
): boolean {
  return resolveProviderCapabilities(provider, options).openAiCompatTurnValidation;
}

export function usesMoonshotThinkingPayloadCompat(
  provider?: string | null,
  options?: ProviderCapabilityLookupOptions,
): boolean {
  return (
    resolveProviderCapabilities(provider, options).openAiPayloadNormalizationMode ===
    "moonshot-thinking"
  );
}

export function sanitizesGeminiThoughtSignatures(
  provider?: string | null,
  options?: ProviderCapabilityLookupOptions,
): boolean {
  return resolveProviderCapabilities(provider, options).geminiThoughtSignatureSanitization;
}

function modelIncludesAnyHint(modelId: string | null | undefined, hints: string[]): boolean {
  const normalized = (modelId ?? "").toLowerCase();
  return Boolean(normalized) && hints.some((hint) => normalized.includes(hint));
}

export function isOpenAiProviderFamily(
  provider?: string | null,
  options?: ProviderCapabilityLookupOptions,
): boolean {
  return resolveProviderCapabilities(provider, options).providerFamily === "openai";
}

export function isAnthropicProviderFamily(
  provider?: string | null,
  options?: ProviderCapabilityLookupOptions,
): boolean {
  return resolveProviderCapabilities(provider, options).providerFamily === "anthropic";
}

export function shouldDropThinkingBlocksForModel(params: {
  provider?: string | null;
  modelId?: string | null;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const capabilities = resolveProviderCapabilities(params.provider, params);
  return (
    !capabilities.anthropicThinkingReplay &&
    modelIncludesAnyHint(params.modelId, capabilities.dropThinkingBlockModelHints)
  );
}

export function shouldSanitizeGeminiThoughtSignaturesForModel(params: {
  provider?: string | null;
  modelId?: string | null;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const capabilities = resolveProviderCapabilities(params.provider, params);
  return (
    capabilities.geminiThoughtSignatureSanitization &&
    modelIncludesAnyHint(params.modelId, capabilities.geminiThoughtSignatureModelHints)
  );
}

export function resolveTranscriptToolCallIdMode(
  provider?: string | null,
  modelId?: string | null,
  options?: ProviderCapabilityLookupOptions,
): "strict9" | undefined {
  const capabilities = resolveProviderCapabilities(provider, options);
  const mode = capabilities.transcriptToolCallIdMode;
  if (mode === "strict9") {
    return mode;
  }
  if (modelIncludesAnyHint(modelId, capabilities.transcriptToolCallIdModelHints)) {
    return "strict9";
  }
  return undefined;
}
