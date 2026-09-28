import type { EasyConfig } from "../config/config.js";
import { resolveProviderCapabilitiesWithPlugin as resolveProviderCapabilitiesWithPluginRuntime } from "../plugins/provider-runtime.js";
import { normalizeProviderId } from "./model-selection.js";

export type ProviderCapabilities = {
  anthropicToolSchemaMode: "native" | "openai-functions";
  anthropicToolChoiceMode: "native" | "openai-string-modes";
  openAiPayloadNormalizationMode: "default" | "moonshot-thinking";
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
   * on they are no longer stripped, and every request states
   * `thinking.block_binding.prefix_mismatch_behavior` explicitly under the
   * `thinking-binding-controls-2026-08-01` beta
   * (`createAnthropicThinkingBindingWrapper`). Anthropic requires the blocks
   * back within a tool loop and binds each to the exact prefix before it,
   * which is safe only while every history the runtime sends is append-only.
   * False in code for every provider; the operator turns it on per provider
   * with `models.thinkingReplayByProvider.<id>: true`, which is read wherever
   * the lookup is handed the config.
   */
  anthropicThinkingReplay: boolean;
};

export type ProviderCapabilityLookupOptions = {
  config?: EasyConfig;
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
};

const CORE_PROVIDER_CAPABILITIES: Record<string, Partial<ProviderCapabilities>> = {
  "anthropic-vertex": {
    providerFamily: "anthropic",
    dropThinkingBlockModelHints: ["claude"],
  },
  "amazon-bedrock": {
    providerFamily: "anthropic",
    dropThinkingBlockModelHints: ["claude"],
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
  },
  "github-copilot": {
    dropThinkingBlockModelHints: ["claude"],
  },
  kilocode: {
    geminiThoughtSignatureSanitization: true,
    geminiThoughtSignatureModelHints: ["gemini"],
  },
  // Kimi Code subscription (anthropic-messages): upstream does not accept
  // replayed Anthropic thinking signatures.
  kimi: {
    preserveAnthropicThinkingSignatures: false,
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
  },
  openrouter: {
    openAiCompatTurnValidation: false,
    geminiThoughtSignatureSanitization: true,
    geminiThoughtSignatureModelHints: ["gemini"],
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
    providerCapabilityDeps.resolveProviderCapabilitiesWithPlugin = defaultResolveProviderCapabilitiesWithPlugin;
  },
};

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
  // this path. The runtime lookup runs only for provider ids the gateway does
  // not know (workspace / third-party plugins), which is also the only case
  // where a plugin can legitimately own the capability declaration.
  const pluginCapabilities =
    normalized && !bundled && !core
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
  return configuredReplay === undefined ? resolved : { ...resolved, anthropicThinkingReplay: configuredReplay };
}

/**
 * The operator's `models.thinkingReplayByProvider` value for a provider, when
 * the config sets one (#888, step 2). Keys are normalised like provider ids,
 * so an alias turns on its canonical provider.
 */
function configuredThinkingReplay(config: EasyConfig | undefined, provider: string): boolean | undefined {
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
  return capabilities.anthropicToolSchemaMode !== "native" || capabilities.anthropicToolChoiceMode !== "native";
}

export function usesOpenAiFunctionAnthropicToolSchema(
  provider?: string | null,
  options?: ProviderCapabilityLookupOptions,
): boolean {
  return resolveProviderCapabilities(provider, options).anthropicToolSchemaMode === "openai-functions";
}

export function usesOpenAiStringModeAnthropicToolChoice(
  provider?: string | null,
  options?: ProviderCapabilityLookupOptions,
): boolean {
  return resolveProviderCapabilities(provider, options).anthropicToolChoiceMode === "openai-string-modes";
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
  return resolveProviderCapabilities(provider, options).openAiPayloadNormalizationMode === "moonshot-thinking";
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

export function isOpenAiProviderFamily(provider?: string | null, options?: ProviderCapabilityLookupOptions): boolean {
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
  config?: EasyConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const capabilities = resolveProviderCapabilities(params.provider, params);
  return (
    !capabilities.anthropicThinkingReplay &&
    modelIncludesAnyHint(params.modelId, capabilities.dropThinkingBlockModelHints)
  );
}

/**
 * Does this provider send the model's thinking blocks back, under the explicit
 * binding controls (#888, step 2)? True only for the models the provider would
 * otherwise strip, when its `anthropicThinkingReplay` switch is on.
 */
export function replaysAnthropicThinkingForModel(params: {
  provider?: string | null;
  modelId?: string | null;
  config?: EasyConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const capabilities = resolveProviderCapabilities(params.provider, params);
  return (
    capabilities.anthropicThinkingReplay &&
    modelIncludesAnyHint(params.modelId, capabilities.dropThinkingBlockModelHints)
  );
}

export function shouldSanitizeGeminiThoughtSignaturesForModel(params: {
  provider?: string | null;
  modelId?: string | null;
  config?: EasyConfig;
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
