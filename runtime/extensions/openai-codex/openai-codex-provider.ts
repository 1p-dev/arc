import type { ProviderAuthContext, ProviderRuntimeModel } from "player-one/plugin-sdk/plugin-entry";
import {
  CODEX_CLI_PROFILE_ID,
  ensureAuthProfileStore,
  listProfilesForProvider,
  type OAuthCredential,
} from "player-one/plugin-sdk/provider-auth";
import { buildOauthProviderAuthResult } from "player-one/plugin-sdk/provider-auth";
import { loginOpenAICodexOAuth } from "player-one/plugin-sdk/provider-auth-login";
import {
  normalizeProviderId,
  openaiCodexDefaultModelRef,
  type ProviderPlugin,
} from "player-one/plugin-sdk/provider-models";
import {
  createOpenAIAttributionHeadersWrapper,
  createOpenAICodexDeveloperInstructionsWrapper,
  createOpenAICodexEffortWrapper,
} from "player-one/plugin-sdk/provider-stream";
import { readOpenAIAccountLimit } from "./account-limit.js";
import { isChatGptSignInConnection } from "./chatgpt-sign-in.js";
import { fetchOpenAICodexAccountIdentity } from "./codex-account-identity.js";
import { codexCliProjection } from "./codex-cli-projection.js";
import { refreshOpenAICodexOAuthCredential } from "./codex-oauth-refresh.js";
import { fetchCodexUsage } from "./codex-usage.js";
import { openAICodexWebOAuth } from "./codex-web-oauth.js";
import { buildOpenAICodexProvider } from "./openai-codex-catalog.js";
import { buildOpenAICodexResponsesForward } from "./responses-forward.js";

const PROVIDER_ID = "openai-codex";
const OPENAI_CODEX_BASE_URL = "https://chatgpt.com/backend-api";
// The gateway-owned curated catalogue is the only source of this provider's
// models (its superseded ids move to their successors), so nothing here clones a
// template for an id the catalogue does not list. This file keeps runtime-only
// behavior: OAuth login and refresh, transport normalization, usage, and
// attribution headers.

function isOpenAIApiBaseUrl(baseUrl?: string): boolean {
  const trimmed = baseUrl?.trim();
  if (!trimmed) {
    return false;
  }
  return /^https?:\/\/api\.openai\.com(?:\/v1)?\/?$/i.test(trimmed);
}

function isOpenAICodexBaseUrl(baseUrl?: string): boolean {
  const trimmed = baseUrl?.trim();
  if (!trimmed) {
    return false;
  }
  return /^https?:\/\/chatgpt\.com\/backend-api\/?$/i.test(trimmed);
}

function normalizeCodexTransport(model: ProviderRuntimeModel): ProviderRuntimeModel {
  const useCodexTransport = !model.baseUrl || isOpenAIApiBaseUrl(model.baseUrl) || isOpenAICodexBaseUrl(model.baseUrl);
  const api = useCodexTransport && model.api === "openai-responses" ? "openai-codex-responses" : model.api;
  const baseUrl =
    api === "openai-codex-responses" && (!model.baseUrl || isOpenAIApiBaseUrl(model.baseUrl))
      ? OPENAI_CODEX_BASE_URL
      : model.baseUrl;
  if (api === model.api && baseUrl === model.baseUrl) {
    return model;
  }
  return {
    ...model,
    api,
    baseUrl,
  };
}

async function runOpenAICodexOAuth(ctx: ProviderAuthContext) {
  let creds;
  try {
    creds = await loginOpenAICodexOAuth({
      prompter: ctx.prompter,
      runtime: ctx.runtime,
      isRemote: ctx.isRemote,
      openUrl: ctx.openUrl,
      localBrowserMessage: "Complete sign-in in browser…",
    });
  } catch {
    return { profiles: [] };
  }
  if (!creds) {
    return { profiles: [] };
  }

  return buildOauthProviderAuthResult({
    providerId: PROVIDER_ID,
    defaultModel: openaiCodexDefaultModelRef(),
    access: creds.access,
    refresh: creds.refresh,
    expires: creds.expires,
    email: typeof creds.email === "string" ? creds.email : undefined,
  });
}

export function buildOpenAICodexProviderPlugin(): ProviderPlugin {
  return {
    id: PROVIDER_ID,
    label: "OpenAI Codex",
    docsPath: "/providers/models",
    deprecatedProfileIds: [CODEX_CLI_PROFILE_ID],
    auth: [
      {
        id: "oauth",
        label: "ChatGPT OAuth",
        hint: "Browser sign-in",
        kind: "oauth",
        run: async (ctx) => await runOpenAICodexOAuth(ctx),
      },
    ],
    wizard: {
      setup: {
        choiceId: "openai-codex",
        choiceLabel: "OpenAI Codex (ChatGPT OAuth)",
        choiceHint: "Browser sign-in",
        methodId: "oauth",
      },
    },
    catalog: {
      order: "profile",
      run: async (ctx) => {
        const authStore = ensureAuthProfileStore(ctx.agentDir, {
          allowKeychainPrompt: false,
        });
        if (listProfilesForProvider(authStore, PROVIDER_ID).length === 0) {
          return null;
        }
        return {
          provider: buildOpenAICodexProvider(),
        };
      },
    },
    capabilities: {
      providerFamily: "openai",
    },
    // supportsXHighThinking and isModernModelRef are owned by the
    // player-one plugin (plugin/src/openai-codex-catalog.ts).
    prepareExtraParams: (ctx) => {
      const transport = ctx.extraParams?.transport;
      if (transport === "auto" || transport === "sse" || transport === "websocket") {
        return ctx.extraParams;
      }
      return {
        ...ctx.extraParams,
        transport: "auto",
      };
    },
    wrapStreamFn: (ctx) =>
      createOpenAICodexDeveloperInstructionsWrapper(
        createOpenAICodexEffortWrapper(createOpenAIAttributionHeadersWrapper(ctx.streamFn), ctx.thinkingLevel),
      ),
    responsesForward: buildOpenAICodexResponsesForward(),
    carriesSignIn: isChatGptSignInConnection,
    // A spent plan window, read for the endpoint that forwards OpenAI's own wire (`account-limit.ts`).
    readAccountLimit: (ctx) => readOpenAIAccountLimit(ctx),
    // A ChatGPT sign-in is in Codex's own account pool by itself (Frank, 2026-11-17).
    familyHarnesses: ["codex"],
    normalizeResolvedModel: (ctx) => {
      if (normalizeProviderId(ctx.provider) !== PROVIDER_ID) {
        return undefined;
      }
      return normalizeCodexTransport(ctx.model);
    },
    usage: { authMode: "oauth-accounts" },
    resolveUsageAuth: async (ctx) => await ctx.resolveOAuthToken(),
    fetchUsageSnapshot: async (ctx) => await fetchCodexUsage(ctx.token, ctx.accountId, ctx.timeoutMs, ctx.fetchFn),
    webOAuth: openAICodexWebOAuth,
    fetchAccountIdentity: fetchOpenAICodexAccountIdentity,
    refreshOAuth: refreshOpenAICodexOAuthCredential,
    cliProjection: codexCliProjection,
    // augmentModelCatalog is owned by the player-one plugin
    // (plugin/src/openai-codex-catalog.ts).
  };
}
