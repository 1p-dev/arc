import {
  definePluginEntry,
  type ProviderAuthContext,
  type ProviderAuthResult,
  type ProviderCatalogContext,
} from "player-one/plugin-sdk/plugin-entry";
import {
  MINIMAX_OAUTH_MARKER,
  createProviderApiKeyAuthMethod,
  ensureAuthProfileStore,
  listProfilesForProvider,
} from "player-one/plugin-sdk/provider-auth";
import { buildOauthProviderAuthResult } from "player-one/plugin-sdk/provider-auth";
import { curatedDefaultModelRef } from "player-one/plugin-sdk/provider-models";
import {
  minimaxMediaUnderstandingProvider,
  minimaxPortalMediaUnderstandingProvider,
} from "./media-understanding-provider.js";
import type { MiniMaxRegion } from "./oauth.js";
import { applyMinimaxApiConfig, applyMinimaxTokenPlanConfig } from "./onboard.js";
import {
  applyMinimaxThinkingCompat,
  buildMinimaxPortalProvider,
  buildMinimaxProvider,
  createMinimaxThinkingPayloadWrapper,
  MINIMAX_BASE_URL,
  MINIMAX_CN_BASE_URL,
  MINIMAX_PORTAL_PROVIDER_ID,
  MINIMAX_PROVIDER_ID,
} from "./provider-catalog.js";
import { fetchMinimaxUsage } from "./usage.js";

const API_PROVIDER_ID = MINIMAX_PROVIDER_ID;
const PORTAL_PROVIDER_ID = MINIMAX_PORTAL_PROVIDER_ID;
const PROVIDER_LABEL = "MiniMax";
// The China sign-in runs on minimaxi.com (oauth.ts), but the models it
// connects run on MiniMax's documented China host. A sign-in's own resource
// URL wins over this default.
const DEFAULT_BASE_URL_CN = MINIMAX_CN_BASE_URL;
const DEFAULT_BASE_URL_GLOBAL = MINIMAX_BASE_URL;

function getDefaultBaseUrl(region: MiniMaxRegion): string {
  return region === "cn" ? DEFAULT_BASE_URL_CN : DEFAULT_BASE_URL_GLOBAL;
}

function buildPortalProviderCatalog(params: { baseUrl: string; apiKey: string }) {
  return {
    ...buildMinimaxPortalProvider(),
    baseUrl: params.baseUrl,
    apiKey: params.apiKey,
  };
}

function resolveApiCatalog(ctx: ProviderCatalogContext) {
  const apiKey = ctx.resolveProviderApiKey(API_PROVIDER_ID).apiKey;
  if (!apiKey) {
    return null;
  }
  return {
    provider: {
      ...buildMinimaxProvider(),
      apiKey,
    },
  };
}

function resolvePortalCatalog(ctx: ProviderCatalogContext) {
  const explicitProvider = ctx.config.models?.providers?.[PORTAL_PROVIDER_ID];
  // The connection's key or its sign-in; never an inline config key (retired, plan one-provider-connection, phase 7).
  const connectionKey = ctx.resolveProviderApiKey(PORTAL_PROVIDER_ID).apiKey;
  const authStore = ensureAuthProfileStore(ctx.agentDir, {
    allowKeychainPrompt: false,
  });
  const hasProfiles = listProfilesForProvider(authStore, PORTAL_PROVIDER_ID).length > 0;
  const apiKey = connectionKey ?? (hasProfiles ? MINIMAX_OAUTH_MARKER : undefined);
  if (!apiKey) {
    return null;
  }

  const explicitBaseUrl = typeof explicitProvider?.baseUrl === "string" ? explicitProvider.baseUrl.trim() : undefined;

  return {
    provider: buildPortalProviderCatalog({
      baseUrl: explicitBaseUrl || DEFAULT_BASE_URL_GLOBAL,
      apiKey,
    }),
  };
}

function createOAuthHandler(region: MiniMaxRegion) {
  const defaultBaseUrl = getDefaultBaseUrl(region);
  const regionLabel = region === "cn" ? "CN" : "Global";

  return async (ctx: ProviderAuthContext): Promise<ProviderAuthResult> => {
    const progress = ctx.prompter.progress(`Starting MiniMax OAuth (${regionLabel})…`);
    try {
      const { loginMiniMaxPortalOAuth } = await import("./oauth.runtime.js");
      const result = await loginMiniMaxPortalOAuth({
        openUrl: ctx.openUrl,
        note: ctx.prompter.note,
        progress,
        region,
      });

      progress.stop("MiniMax OAuth complete");

      if (result.notification_message) {
        await ctx.prompter.note(result.notification_message, "MiniMax OAuth");
      }

      const baseUrl = result.resourceUrl || defaultBaseUrl;

      const defaultModel = curatedDefaultModelRef(PORTAL_PROVIDER_ID);
      return buildOauthProviderAuthResult({
        providerId: PORTAL_PROVIDER_ID,
        ...(defaultModel ? { defaultModel } : {}),
        access: result.access,
        refresh: result.refresh,
        expires: result.expires,
        // The connection only: the Token Plan's models are the curated
        // catalogue's minimax-portal rows.
        configPatch: {
          models: {
            providers: {
              [PORTAL_PROVIDER_ID]: {
                baseUrl,
                models: [],
              },
            },
          },
        },
        notes: [
          "Reconnect MiniMax OAuth after the access token expires or is revoked.",
          `Base URL defaults to ${defaultBaseUrl}. Override models.providers.${PORTAL_PROVIDER_ID}.baseUrl if needed.`,
          ...(result.notification_message ? [result.notification_message] : []),
        ],
      });
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      progress.stop(`MiniMax OAuth failed: ${errorMsg}`);
      await ctx.prompter.note(
        "If OAuth fails, verify your MiniMax account has portal access and try again.",
        "MiniMax OAuth",
      );
      throw err;
    }
  };
}

export default definePluginEntry({
  id: API_PROVIDER_ID,
  name: "MiniMax",
  description: "Bundled MiniMax provider plugin: pay as you go, and the Token Plan (Subscription Key or sign-in)",
  register(api) {
    // Pay as you go on MiniMax's global platform, billed per token. The China
    // platform prices in CNY, so it waits for the catalogue's currency field.
    api.registerProvider({
      id: API_PROVIDER_ID,
      label: "MiniMax API",
      docsPath: "/providers/minimax",
      envVars: ["MINIMAX_API_KEY"],
      auth: [
        createProviderApiKeyAuthMethod({
          providerId: API_PROVIDER_ID,
          methodId: "api-global",
          label: "MiniMax API key (Global)",
          hint: "Pay as you go - api.minimax.io",
          optionKey: "minimaxApiKey",
          flagName: "--minimax-api-key",
          envVar: "MINIMAX_API_KEY",
          promptMessage:
            "Enter MiniMax API key (pay as you go)\nhttps://platform.minimax.io/user-center/basic-information/interface-key",
          profileId: "minimax:global",
          allowProfile: false,
          defaultModel: () => curatedDefaultModelRef(API_PROVIDER_ID),
          expectedProviders: ["minimax"],
          applyConfig: (cfg) => applyMinimaxApiConfig(cfg),
          wizard: {
            choiceId: "minimax-global-api",
            choiceLabel: "MiniMax API key (Global)",
            choiceHint: "Pay as you go - api.minimax.io",
            groupId: "minimax",
            groupLabel: "MiniMax",
            groupHint: "Pay as you go or Token Plan",
          },
        }),
      ],
      catalog: {
        order: "simple",
        run: async (ctx) => resolveApiCatalog(ctx),
      },
      normalizeResolvedModel: ({ model }) => applyMinimaxThinkingCompat(model),
      wrapStreamFn: (ctx) => (ctx.streamFn ? createMinimaxThinkingPayloadWrapper(ctx.streamFn) : undefined),
      usage: { authMode: "api-key" },
      resolveUsageAuth: async (ctx) => {
        const apiKey = ctx.resolveApiKey ? await ctx.resolveApiKey({}) : ctx.resolveApiKeyFromConfigAndStore({}); // secret-scan-ok: no literal key
        return apiKey ? { token: apiKey } : null;
      },
      fetchUsageSnapshot: async (ctx) => await fetchMinimaxUsage(ctx.token, ctx.timeoutMs, ctx.fetchFn),
    });

    // The Token Plan: a Subscription Key (sk-cp-...) or MiniMax's browser
    // sign-in, billed from the plan's quota.
    api.registerProvider({
      id: PORTAL_PROVIDER_ID,
      label: "MiniMax Token Plan",
      docsPath: "/providers/minimax",
      envVars: ["MINIMAX_OAUTH_TOKEN", "MINIMAX_CODE_PLAN_KEY"],
      catalog: {
        run: async (ctx) => resolvePortalCatalog(ctx),
      },
      auth: [
        createProviderApiKeyAuthMethod({
          providerId: PORTAL_PROVIDER_ID,
          methodId: "token-plan-key",
          label: "MiniMax Token Plan key (Global)",
          hint: "Subscription Key (sk-cp-...) - api.minimax.io",
          optionKey: "minimaxTokenPlanKey",
          flagName: "--minimax-token-plan-key",
          envVar: "MINIMAX_CODE_PLAN_KEY",
          promptMessage: "Enter MiniMax Token Plan Subscription Key (sk-cp-...)",
          defaultModel: () => curatedDefaultModelRef(PORTAL_PROVIDER_ID),
          expectedProviders: [PORTAL_PROVIDER_ID],
          applyConfig: (cfg) => applyMinimaxTokenPlanConfig(cfg, "global"),
          wizard: {
            choiceId: "minimax-token-plan-key",
            choiceLabel: "MiniMax Token Plan key (Global)",
            choiceHint: "Subscription Key (sk-cp-...) - api.minimax.io",
            methodId: "token-plan-key",
            groupId: "minimax",
            groupLabel: "MiniMax",
            groupHint: "Pay as you go or Token Plan",
          },
        }),
        {
          id: "oauth",
          label: "MiniMax OAuth (Global)",
          hint: "Global endpoint - api.minimax.io",
          kind: "device_code",
          wizard: {
            choiceId: "minimax-global-oauth",
            choiceLabel: "MiniMax OAuth (Global)",
            choiceHint: "Global endpoint - api.minimax.io",
            groupId: "minimax",
            groupLabel: "MiniMax",
            groupHint: "Pay as you go or Token Plan",
          },
          run: createOAuthHandler("global"),
        },
        {
          id: "oauth-cn",
          label: "MiniMax OAuth (CN)",
          hint: "CN endpoint - api.minimax.cn",
          kind: "device_code",
          wizard: {
            choiceId: "minimax-cn-oauth",
            choiceLabel: "MiniMax OAuth (CN)",
            choiceHint: "CN endpoint - api.minimax.cn",
            groupId: "minimax",
            groupLabel: "MiniMax",
            groupHint: "Pay as you go or Token Plan",
          },
          run: createOAuthHandler("cn"),
        },
      ],
      normalizeResolvedModel: ({ model }) => applyMinimaxThinkingCompat(model),
      wrapStreamFn: (ctx) => (ctx.streamFn ? createMinimaxThinkingPayloadWrapper(ctx.streamFn) : undefined),
    });
    api.registerMediaUnderstandingProvider(minimaxMediaUnderstandingProvider);
    api.registerMediaUnderstandingProvider(minimaxPortalMediaUnderstandingProvider);
  },
});
