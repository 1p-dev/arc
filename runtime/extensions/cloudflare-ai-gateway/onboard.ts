import { resolveCloudflareAiGatewayBaseUrl } from "player-one/plugin-sdk/provider-models";
import {
  applyProviderConfigWithModelCatalogPreset,
  type PlayerOneConfig,
} from "player-one/plugin-sdk/provider-onboard";

const PROVIDER_ID = "cloudflare-ai-gateway";

/**
 * What onboarding tells the operator. The gateway is not a curated provider:
 * it forwards the operator's Anthropic key to Anthropic, which serves and bills
 * the request, and its models are the rows the operator adds.
 *
 * The data terms sentence follows the connect card's wording
 * (ui/src/lib/provider-data-terms.ts) until the shared runtime copy lands.
 */
export function cloudflareAiGatewaySetupNotes(): string[] {
  return [
    "Cloudflare AI Gateway forwards your Anthropic API key to Anthropic, which serves and bills each request.",
    `Player One adds no models for it. Add the Anthropic models you route through the gateway as rows under models.providers.${PROVIDER_ID}.models in your config, each with its id, price and context window.`,
    "Cloudflare and Anthropic handle your data under their own terms, not Player One's. Check how they use your data, including whether they train on it.",
  ];
}

/** The gateway connection as a config patch: its URL and API, with no model rows. */
export function buildCloudflareAiGatewayConfigPatch(params: { accountId: string; gatewayId: string }) {
  return {
    models: {
      providers: {
        [PROVIDER_ID]: {
          baseUrl: resolveCloudflareAiGatewayBaseUrl(params),
          api: "anthropic-messages" as const,
          models: [],
        },
      },
    },
  };
}

/**
 * The gateway connection, with no model rows and no default model. Rows the
 * operator (or an older onboarding) wrote are kept as they are. With no account
 * and gateway id, and no stored connection to keep, the config is unchanged.
 */
export function applyCloudflareAiGatewayProviderConfig(
  cfg: PlayerOneConfig,
  params?: { accountId?: string; gatewayId?: string },
): PlayerOneConfig {
  const existingProvider = cfg.models?.providers?.[PROVIDER_ID] as { baseUrl?: unknown } | undefined;
  const baseUrl =
    params?.accountId && params?.gatewayId
      ? resolveCloudflareAiGatewayBaseUrl({
          accountId: params.accountId,
          gatewayId: params.gatewayId,
        })
      : typeof existingProvider?.baseUrl === "string"
        ? existingProvider.baseUrl
        : undefined;
  if (!baseUrl) {
    return cfg;
  }
  return applyProviderConfigWithModelCatalogPreset(cfg, {
    providerId: PROVIDER_ID,
    api: "anthropic-messages",
    baseUrl,
    catalogModels: [],
  });
}

/** The same connection: the gateway has no default model to seed. */
export function applyCloudflareAiGatewayConfig(
  cfg: PlayerOneConfig,
  params?: { accountId?: string; gatewayId?: string },
): PlayerOneConfig {
  return applyCloudflareAiGatewayProviderConfig(cfg, params);
}
