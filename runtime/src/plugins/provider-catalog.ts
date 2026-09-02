import { normalizeProviderId } from "../agents/provider-id.js";
import type { ModelProviderConfig } from "../config/types.js";
import type { ProviderCatalogContext, ProviderCatalogResult } from "./types.js";

export function findCatalogTemplate(params: {
  entries: ReadonlyArray<{ provider: string; id: string }>;
  providerId: string;
  templateIds: readonly string[];
}) {
  return params.templateIds
    .map((templateId) =>
      params.entries.find(
        (entry) =>
          entry.provider.toLowerCase() === params.providerId.toLowerCase() &&
          entry.id.toLowerCase() === templateId.toLowerCase(),
      ),
    )
    .find((entry) => entry !== undefined);
}

export async function buildSingleProviderApiKeyCatalog(params: {
  ctx: ProviderCatalogContext;
  providerId: string;
  buildProvider: () => ModelProviderConfig | Promise<ModelProviderConfig>;
  allowExplicitBaseUrl?: boolean;
}): Promise<ProviderCatalogResult> {
  const apiKey = params.ctx.resolveProviderApiKey(params.providerId).apiKey;
  if (!apiKey) {
    return null;
  }

  const builtProvider = await params.buildProvider();
  const matchingProviders = params.allowExplicitBaseUrl
    ? Object.entries(params.ctx.config.models?.providers ?? {}).filter(
        ([id]) => normalizeProviderId(id) === normalizeProviderId(params.providerId),
      )
    : [];
  const normalizedBaseUrls = new Set(
    matchingProviders.map(([, provider]) => {
      const candidate = provider.baseUrl?.trim() || builtProvider.baseUrl;
      try {
        const url = new URL(candidate);
        url.hash = "";
        url.pathname = url.pathname.replace(/\/+$/, "") || "/";
        return url.toString();
      } catch {
        return candidate;
      }
    }),
  );
  if (normalizedBaseUrls.size > 1) {
    return null;
  }
  const explicitProvider =
    matchingProviders.find(([id]) => id === params.providerId)?.[1] ?? matchingProviders[0]?.[1];
  const explicitBaseUrl =
    typeof explicitProvider?.baseUrl === "string" ? explicitProvider.baseUrl.trim() : "";

  return {
    provider: {
      ...builtProvider,
      ...(explicitBaseUrl ? { baseUrl: explicitBaseUrl } : {}),
      apiKey,
    },
  };
}

export async function buildPairedProviderApiKeyCatalog(params: {
  ctx: ProviderCatalogContext;
  providerId: string;
  buildProviders: () =>
    | Record<string, ModelProviderConfig>
    | Promise<Record<string, ModelProviderConfig>>;
}): Promise<ProviderCatalogResult> {
  const apiKey = params.ctx.resolveProviderApiKey(params.providerId).apiKey;
  if (!apiKey) {
    return null;
  }

  const providers = await params.buildProviders();
  return {
    providers: Object.fromEntries(
      Object.entries(providers).map(([id, provider]) => [id, { ...provider, apiKey }]),
    ),
  };
}
