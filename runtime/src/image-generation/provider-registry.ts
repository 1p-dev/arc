import { normalizeProviderId } from "../agents/model-selection.js";
import { isKnownRouterProvider } from "../agents/providers/router-media-models.js";
import { getProvider } from "../agents/providers/store.js";
import type { PlayerOneConfig } from "../config/config.js";
import { isBlockedObjectKey } from "../infra/prototype-keys.js";
import { loadPlayerOnePlugins } from "../plugins/loader.js";
import { getActivePluginRegistry, getActivePluginRegistryKey } from "../plugins/runtime.js";
import type { ImageGenerationProviderPlugin } from "../plugins/types.js";
import { BUNDLED_IMAGE_GENERATION_PROVIDER_BUILDERS, gatedImageGenerationProviders } from "./bundled-providers.js";
import {
  buildOpenAICompatibleImageGenerationProvider,
  isKnownNonImageProvider,
  isOpenAiCompatibleImageConnection,
} from "./openai-compatible-provider.js";

const UNSAFE_PROVIDER_IDS = new Set(["__proto__", "constructor", "prototype"]);

function normalizeImageGenerationProviderId(id: string | undefined): string | undefined {
  const normalized = normalizeProviderId(id ?? "");
  if (!normalized || isBlockedObjectKey(normalized)) {
    return undefined;
  }
  return normalized;
}

function isSafeImageGenerationProviderId(id: string | undefined): id is string {
  return Boolean(id && !UNSAFE_PROVIDER_IDS.has(id));
}

function resolvePluginImageGenerationProviders(cfg?: PlayerOneConfig): ImageGenerationProviderPlugin[] {
  const active = getActivePluginRegistry();
  const registry =
    (active?.imageGenerationProviders?.length ?? 0) > 0 || getActivePluginRegistryKey() || !cfg
      ? active
      : loadPlayerOnePlugins({ config: cfg });
  return registry?.imageGenerationProviders?.map((entry) => entry.provider) ?? [];
}

function buildProviderMaps(cfg?: PlayerOneConfig): {
  canonical: Map<string, ImageGenerationProviderPlugin>;
  aliases: Map<string, ImageGenerationProviderPlugin>;
} {
  const canonical = new Map<string, ImageGenerationProviderPlugin>();
  const aliases = new Map<string, ImageGenerationProviderPlugin>();
  const register = (provider: ImageGenerationProviderPlugin) => {
    const id = normalizeImageGenerationProviderId(provider.id);
    if (!isSafeImageGenerationProviderId(id)) {
      return;
    }
    canonical.set(id, provider);
    aliases.set(id, provider);
    for (const alias of provider.aliases ?? []) {
      const normalizedAlias = normalizeImageGenerationProviderId(alias);
      if (isSafeImageGenerationProviderId(normalizedAlias)) {
        aliases.set(normalizedAlias, provider);
      }
    }
  };

  for (const buildProvider of BUNDLED_IMAGE_GENERATION_PROVIDER_BUILDERS) {
    register(buildProvider());
  }
  for (const provider of gatedImageGenerationProviders()) {
    register(provider);
  }
  for (const provider of resolvePluginImageGenerationProviders(cfg)) {
    register(provider);
  }

  return { canonical, aliases };
}

export function listImageGenerationProviders(cfg?: PlayerOneConfig): ImageGenerationProviderPlugin[] {
  return [...buildProviderMaps(cfg).canonical.values()];
}

export function getImageGenerationProvider(
  providerId: string | undefined,
  cfg?: PlayerOneConfig,
): ImageGenerationProviderPlugin | undefined {
  const normalized = normalizeImageGenerationProviderId(providerId);
  if (!normalized) {
    return undefined;
  }
  const found = buildProviderMaps(cfg).aliases.get(normalized);
  if (found) {
    return found;
  }
  // Fallback: a custom OpenAI-COMPATIBLE connection (api "openai-completions" or
  // "openai-responses") that we have no built-in adapter for. Synthesise a
  // generic OpenAI-Images adapter -- the image equivalent of the chat
  // custom-connect. Other apiTypes (ollama-native, anthropic, ...) do NOT speak
  // the OpenAI Images API and are skipped (NOT treated as image providers).
  const providers = cfg?.models?.providers as
    | Record<string, { baseUrl?: string; api?: string } | undefined>
    | undefined;
  let connection = providers?.[normalized];
  if (!connection && isKnownRouterProvider(normalized)) {
    try {
      const stored = getProvider(normalized);
      if (stored) {
        connection = { baseUrl: stored.baseUrl, api: stored.api };
      }
    } catch {
      // Providers store absent in embedded/test contexts.
    }
  }
  if (isOpenAiCompatibleImageConnection(connection) && !isKnownNonImageProvider(normalized)) {
    return buildOpenAICompatibleImageGenerationProvider(normalized);
  }
  return undefined;
}
