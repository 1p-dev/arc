import { definePluginEntry } from "player-one/plugin-sdk/plugin-entry";
import { createProviderApiKeyAuthMethod } from "player-one/plugin-sdk/provider-auth";
import { buildSingleProviderApiKeyCatalog } from "player-one/plugin-sdk/provider-catalog";
import { curatedDefaultModelRef } from "player-one/plugin-sdk/provider-models";
import { applyModelStudioApiConfig, applyModelStudioConfig, applyModelStudioConfigCn } from "./onboard.js";
import {
  applyDashScopeCompat,
  buildModelStudioApiProvider,
  buildModelStudioProvider,
  MODELSTUDIO_API_PROVIDER_ID,
  MODELSTUDIO_PROVIDER_ID,
} from "./provider-catalog.js";

const WIZARD_GROUP = {
  groupId: "modelstudio",
  groupLabel: "Qwen (Alibaba Cloud Model Studio)",
  groupHint: "Coding Plan or pay as you go",
} as const;

export default definePluginEntry({
  id: MODELSTUDIO_PROVIDER_ID,
  name: "Model Studio Provider",
  description: "Bundled Alibaba Cloud Model Studio provider plugin: the Coding Plan, and pay as you go",
  register(api) {
    // The Coding Plan: an `sk-sp-` key on the plan's own endpoints, billed
    // from the plan. The connection's own base URL (international or China)
    // wins over the default.
    api.registerProvider({
      id: MODELSTUDIO_PROVIDER_ID,
      label: "Alibaba Model Studio Coding Plan",
      docsPath: "/providers/models",
      envVars: ["MODELSTUDIO_API_KEY"],
      auth: [
        createProviderApiKeyAuthMethod({
          providerId: MODELSTUDIO_PROVIDER_ID,
          methodId: "api-key",
          label: "Coding Plan API Key for Global/Intl (subscription)",
          hint: "Endpoint: coding-intl.dashscope.aliyuncs.com",
          optionKey: "modelstudioApiKey",
          flagName: "--modelstudio-api-key",
          envVar: "MODELSTUDIO_API_KEY",
          promptMessage: "Enter Alibaba Cloud Model Studio Coding Plan API key (Global/Intl)",
          defaultModel: () => curatedDefaultModelRef(MODELSTUDIO_PROVIDER_ID),
          expectedProviders: [MODELSTUDIO_PROVIDER_ID],
          applyConfig: (cfg) => applyModelStudioConfig(cfg),
          noteMessage: [
            "Get your Coding Plan key (sk-sp-...) at: https://modelstudio.console.aliyuncs.com/ap-southeast-1/subscription/coding-plan",
            "Endpoint: coding-intl.dashscope.aliyuncs.com",
            "The plan's terms allow it only for interactive use in coding tools.",
          ].join("\n"),
          noteTitle: "Alibaba Cloud Model Studio Coding Plan (Global/Intl)",
          wizard: {
            choiceId: "modelstudio-api-key",
            choiceLabel: "Coding Plan API Key for Global/Intl (subscription)",
            choiceHint: "Endpoint: coding-intl.dashscope.aliyuncs.com",
            methodId: "api-key",
            ...WIZARD_GROUP,
          },
        }),
        createProviderApiKeyAuthMethod({
          providerId: MODELSTUDIO_PROVIDER_ID,
          methodId: "api-key-cn",
          label: "Coding Plan API Key for China (subscription)",
          hint: "Endpoint: coding.dashscope.aliyuncs.com",
          optionKey: "modelstudioApiKeyCn",
          flagName: "--modelstudio-api-key-cn",
          envVar: "MODELSTUDIO_API_KEY",
          promptMessage: "Enter Alibaba Cloud Model Studio Coding Plan API key (China)",
          defaultModel: () => curatedDefaultModelRef(MODELSTUDIO_PROVIDER_ID),
          expectedProviders: [MODELSTUDIO_PROVIDER_ID],
          applyConfig: (cfg) => applyModelStudioConfigCn(cfg),
          noteMessage: [
            "Get your Coding Plan key (sk-sp-...) at: https://bailian.console.aliyun.com/",
            "Endpoint: coding.dashscope.aliyuncs.com",
            "The plan's terms allow it only for interactive use in coding tools.",
          ].join("\n"),
          noteTitle: "Alibaba Cloud Model Studio Coding Plan (China)",
          wizard: {
            choiceId: "modelstudio-api-key-cn",
            choiceLabel: "Coding Plan API Key for China (subscription)",
            choiceHint: "Endpoint: coding.dashscope.aliyuncs.com",
            methodId: "api-key-cn",
            ...WIZARD_GROUP,
          },
        }),
      ],
      catalog: {
        order: "simple",
        run: (ctx) =>
          buildSingleProviderApiKeyCatalog({
            ctx,
            providerId: MODELSTUDIO_PROVIDER_ID,
            buildProvider: buildModelStudioProvider,
            allowExplicitBaseUrl: true,
          }),
      },
      normalizeResolvedModel: ({ model }) => applyDashScopeCompat(model),
    });

    // Pay as you go on the International (Singapore) deployment: a general
    // Model Studio key (`sk-...`), billed per token.
    api.registerProvider({
      id: MODELSTUDIO_API_PROVIDER_ID,
      label: "Alibaba Model Studio API",
      docsPath: "/providers/models",
      envVars: ["DASHSCOPE_API_KEY"],
      auth: [
        createProviderApiKeyAuthMethod({
          providerId: MODELSTUDIO_API_PROVIDER_ID,
          methodId: "api-key",
          label: "Standard API Key for Global/Intl (pay-as-you-go)",
          hint: "Endpoint: dashscope-intl.aliyuncs.com",
          optionKey: "modelstudioStandardApiKey",
          flagName: "--modelstudio-standard-api-key",
          envVar: "DASHSCOPE_API_KEY",
          promptMessage: "Enter Alibaba Cloud Model Studio API key (Global/Intl)",
          defaultModel: () => curatedDefaultModelRef(MODELSTUDIO_API_PROVIDER_ID),
          expectedProviders: [MODELSTUDIO_API_PROVIDER_ID],
          applyConfig: (cfg) => applyModelStudioApiConfig(cfg),
          noteMessage: [
            "Get your API key at: https://modelstudio.console.alibabacloud.com/ap-southeast-1/settings/api-key",
            "Endpoint: dashscope-intl.aliyuncs.com/compatible-mode/v1 (Singapore)",
          ].join("\n"),
          noteTitle: "Alibaba Cloud Model Studio (Global/Intl, pay as you go)",
          wizard: {
            choiceId: "modelstudio-standard-api-key",
            choiceLabel: "Standard API Key for Global/Intl (pay-as-you-go)",
            choiceHint: "Endpoint: dashscope-intl.aliyuncs.com",
            methodId: "api-key",
            ...WIZARD_GROUP,
          },
        }),
      ],
      catalog: {
        order: "simple",
        run: (ctx) =>
          buildSingleProviderApiKeyCatalog({
            ctx,
            providerId: MODELSTUDIO_API_PROVIDER_ID,
            buildProvider: buildModelStudioApiProvider,
          }),
      },
      normalizeResolvedModel: ({ model }) => applyDashScopeCompat(model),
    });
  },
});
