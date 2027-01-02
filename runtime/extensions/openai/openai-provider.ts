import type { ProviderRuntimeModel } from "player-one/plugin-sdk/plugin-entry";
import { createProviderApiKeyAuthMethod } from "player-one/plugin-sdk/provider-auth";
import {
  applyOpenAIConfig,
  normalizeProviderId,
  openaiCodexDefaultModelRef,
  openaiDefaultModelRef,
  type ProviderPlugin,
} from "player-one/plugin-sdk/provider-models";
import {
  createOpenAIAttributionHeadersWrapper,
  createOpenAIDefaultTransportWrapper,
  createOpenAIResponsesContextManagementWrapper,
  createOpenAIServiceTierWrapper,
  resolveOpenAIServiceTier,
} from "player-one/plugin-sdk/provider-stream";
import { readOpenAIAccountLimit } from "./account-limit.js";
import { buildOpenAIResponsesForward } from "./responses-forward.js";
import { isOpenAIApiBaseUrl } from "./shared.js";

const PROVIDER_ID = "openai";
// The gateway-owned curated catalogue is the only source of this provider's
// models (its superseded ids move to their successors), so nothing here clones a
// template for an id the catalogue does not list. This file keeps runtime-only
// behavior: auth, transport normalization, attribution headers, and provider
// capabilities.

function normalizeOpenAITransport(model: ProviderRuntimeModel): ProviderRuntimeModel {
  const useResponsesTransport =
    model.api === "openai-completions" && (!model.baseUrl || isOpenAIApiBaseUrl(model.baseUrl));

  if (!useResponsesTransport) {
    return model;
  }

  return {
    ...model,
    api: "openai-responses",
  };
}

export function buildOpenAIProvider(): ProviderPlugin {
  return {
    id: PROVIDER_ID,
    label: "OpenAI",
    familyHarnesses: ["codex"],
    docsPath: "/providers/models",
    envVars: ["OPENAI_API_KEY"],
    auth: [
      createProviderApiKeyAuthMethod({
        providerId: PROVIDER_ID,
        methodId: "api-key",
        label: "OpenAI API key",
        hint: "Direct OpenAI API key",
        optionKey: "openaiApiKey",
        flagName: "--openai-api-key",
        envVar: "OPENAI_API_KEY",
        promptMessage: "Enter OpenAI API key",
        defaultModel: openaiDefaultModelRef,
        expectedProviders: ["openai"],
        applyConfig: (cfg) => applyOpenAIConfig(cfg),
        wizard: {
          choiceId: "openai-api-key",
          choiceLabel: "OpenAI API key",
          groupId: "openai",
          groupLabel: "OpenAI",
          groupHint: "Codex OAuth + API key",
        },
      }),
    ],
    normalizeResolvedModel: (ctx) => {
      if (normalizeProviderId(ctx.provider) !== PROVIDER_ID) {
        return undefined;
      }
      return normalizeOpenAITransport(ctx.model);
    },
    capabilities: {
      providerFamily: "openai",
      promptCachePolicy: "openai-responses",
      supportsOpenAIWebSocketTransport: true,
    },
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
    wrapStreamFn: (ctx) => {
      let streamFn = ctx.streamFn;
      const transport = ctx.extraParams?.transport;
      if (transport !== "auto" && transport !== "sse" && transport !== "websocket") {
        streamFn = createOpenAIDefaultTransportWrapper(streamFn);
      }
      streamFn = createOpenAIAttributionHeadersWrapper(streamFn);
      const serviceTier = resolveOpenAIServiceTier(ctx.extraParams);
      if (serviceTier) {
        streamFn = createOpenAIServiceTierWrapper(streamFn, serviceTier);
      }
      return createOpenAIResponsesContextManagementWrapper(streamFn, ctx.extraParams);
    },
    responsesForward: buildOpenAIResponsesForward(),
    // A spent plan window, read for the endpoint that forwards OpenAI's own wire (`account-limit.ts`).
    readAccountLimit: (ctx) => readOpenAIAccountLimit(ctx),
    buildMissingAuthMessage: (ctx) => {
      if (ctx.provider !== PROVIDER_ID || ctx.listProfileIds("openai-codex").length === 0) {
        return undefined;
      }
      return `No API key found for provider "openai". You are authenticated with OpenAI Codex OAuth. Use ${openaiCodexDefaultModelRef() ?? "an openai-codex model"} (OAuth) or add an OpenAI API key on the Accounts page to use ${openaiDefaultModelRef() ?? "an openai model"}.`;
    },
    // Catalog curation and effort metadata are gateway-owned.
  };
}
