import { definePluginEntry } from "player-one/plugin-sdk/plugin-entry";
import { createProviderApiKeyAuthMethod } from "player-one/plugin-sdk/provider-auth";
import { buildSingleProviderApiKeyCatalog } from "player-one/plugin-sdk/provider-catalog";
import { curatedDefaultModelRef } from "player-one/plugin-sdk/provider-models";
import { applyQianfanConfig, applyQianfanTokenPlanConfig } from "./onboard.js";
import {
  applyQianfanCompat,
  buildQianfanProvider,
  buildQianfanTokenPlanProvider,
  QIANFAN_PROVIDER_ID,
  QIANFAN_TOKEN_PLAN_PROVIDER_ID,
} from "./provider-catalog.js";

const WIZARD_GROUP = { groupId: "qianfan", groupLabel: "Qianfan", groupHint: "Token Plan or API key" } as const;

export default definePluginEntry({
  id: QIANFAN_PROVIDER_ID,
  name: "Qianfan Provider",
  description: "Bundled Baidu Qianfan provider plugin: the Token Plan Personal, and per-token Qianfan",
  register(api) {
    // Per-token Qianfan. It has no curated rows until the catalogue carries
    // CNY prices, so a connected key serves no model for now.
    api.registerProvider({
      id: QIANFAN_PROVIDER_ID,
      label: "Qianfan",
      docsPath: "/providers/qianfan",
      envVars: ["QIANFAN_API_KEY"],
      auth: [
        createProviderApiKeyAuthMethod({
          providerId: QIANFAN_PROVIDER_ID,
          methodId: "api-key",
          label: "Qianfan API key",
          hint: "Pay as you go",
          optionKey: "qianfanApiKey",
          flagName: "--qianfan-api-key",
          envVar: "QIANFAN_API_KEY",
          promptMessage: "Enter Qianfan API key",
          defaultModel: () => curatedDefaultModelRef(QIANFAN_PROVIDER_ID),
          expectedProviders: [QIANFAN_PROVIDER_ID],
          applyConfig: (cfg) => applyQianfanConfig(cfg),
          wizard: {
            choiceId: "qianfan-api-key",
            choiceLabel: "Qianfan API key",
            methodId: "api-key",
            ...WIZARD_GROUP,
          },
        }),
      ],
      catalog: {
        order: "simple",
        // With no rows there is nothing to list, so no empty provider is written.
        run: async (ctx) =>
          buildQianfanProvider().models.length === 0
            ? null
            : await buildSingleProviderApiKeyCatalog({
                ctx,
                providerId: QIANFAN_PROVIDER_ID,
                buildProvider: buildQianfanProvider,
              }),
      },
    });

    // The Token Plan Personal: its dedicated key on the plan's own endpoint,
    // billed from the plan's quota.
    api.registerProvider({
      id: QIANFAN_TOKEN_PLAN_PROVIDER_ID,
      label: "Qianfan Token Plan",
      docsPath: "/providers/qianfan",
      envVars: ["QIANFAN_TOKEN_PLAN_API_KEY"],
      auth: [
        createProviderApiKeyAuthMethod({
          providerId: QIANFAN_TOKEN_PLAN_PROVIDER_ID,
          methodId: "api-key",
          label: "Qianfan Token Plan key",
          hint: "Subscription (the plan's dedicated key)",
          optionKey: "qianfanTokenPlanApiKey",
          flagName: "--qianfan-token-plan-api-key",
          envVar: "QIANFAN_TOKEN_PLAN_API_KEY",
          promptMessage: "Enter Qianfan Token Plan key",
          defaultModel: () => curatedDefaultModelRef(QIANFAN_TOKEN_PLAN_PROVIDER_ID),
          expectedProviders: [QIANFAN_TOKEN_PLAN_PROVIDER_ID],
          applyConfig: (cfg) => applyQianfanTokenPlanConfig(cfg),
          wizard: {
            choiceId: "qianfan-token-plan-api-key",
            choiceLabel: "Qianfan Token Plan key",
            choiceHint: "Subscription (the plan's dedicated key)",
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
            providerId: QIANFAN_TOKEN_PLAN_PROVIDER_ID,
            buildProvider: buildQianfanTokenPlanProvider,
          }),
      },
      normalizeResolvedModel: ({ model }) => applyQianfanCompat(model),
    });
  },
});
