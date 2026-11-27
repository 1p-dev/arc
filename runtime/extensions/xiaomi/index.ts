import { definePluginEntry } from "player-one/plugin-sdk/plugin-entry";
import { createProviderApiKeyAuthMethod } from "player-one/plugin-sdk/provider-auth";
import { buildSingleProviderApiKeyCatalog } from "player-one/plugin-sdk/provider-catalog";
import { PROVIDER_LABELS } from "player-one/plugin-sdk/provider-usage";
import {
  applyXiaomiConfig,
  applyXiaomiTokenPlanConfig,
  xiaomiDefaultModelRef,
  xiaomiTokenPlanDefaultModelRef,
} from "./onboard.js";
import {
  applyMimoThinkingCompat,
  buildXiaomiProvider,
  buildXiaomiTokenPlanProvider,
  XIAOMI_PROVIDER_ID,
  XIAOMI_TOKEN_PLAN_PROVIDER_ID,
} from "./provider-catalog.js";

const WIZARD_GROUP = {
  groupId: "xiaomi",
  groupLabel: "Xiaomi MiMo",
  groupHint: "Pay as you go or Token Plan",
} as const;

export default definePluginEntry({
  id: XIAOMI_PROVIDER_ID,
  name: "Xiaomi Provider",
  description: "Bundled Xiaomi MiMo provider plugin: pay as you go, and the Token Plan subscription",
  register(api) {
    // Pay as you go: an `sk-` key, billed per token.
    api.registerProvider({
      id: XIAOMI_PROVIDER_ID,
      label: "Xiaomi MiMo API",
      docsPath: "/providers/xiaomi",
      envVars: ["XIAOMI_API_KEY"],
      auth: [
        createProviderApiKeyAuthMethod({
          providerId: XIAOMI_PROVIDER_ID,
          methodId: "api-key",
          label: "Xiaomi MiMo API key",
          hint: "Pay as you go (sk-...)",
          optionKey: "xiaomiApiKey",
          flagName: "--xiaomi-api-key",
          envVar: "XIAOMI_API_KEY",
          promptMessage: "Enter Xiaomi MiMo API key (sk-...)",
          defaultModel: xiaomiDefaultModelRef,
          expectedProviders: [XIAOMI_PROVIDER_ID],
          applyConfig: (cfg) => applyXiaomiConfig(cfg),
          wizard: {
            choiceId: "xiaomi-api-key",
            choiceLabel: "Xiaomi MiMo API key",
            choiceHint: "Pay as you go (sk-...)",
            methodId: "api-key",
            ...WIZARD_GROUP,
          },
        }),
      ],
      catalog: {
        order: "simple",
        run: (ctx) =>
          buildSingleProviderApiKeyCatalog({ ctx, providerId: XIAOMI_PROVIDER_ID, buildProvider: buildXiaomiProvider }),
      },
      normalizeResolvedModel: ({ model }) => applyMimoThinkingCompat(model),
      usage: { authMode: "api-key" },
      resolveUsageAuth: async (ctx) => {
        const apiKey = ctx.resolveApiKey ? await ctx.resolveApiKey({}) : ctx.resolveApiKeyFromConfigAndStore({}); // secret-scan-ok: no literal key
        return apiKey ? { token: apiKey } : null;
      },
      fetchUsageSnapshot: async () => ({
        provider: "xiaomi",
        displayName: PROVIDER_LABELS.xiaomi,
        windows: [],
      }),
    });

    // The Token Plan: a `tp-` or `ttp-` key, billed from the plan's monthly
    // Credits, on the regional host the plan names. The connection's own base
    // URL wins over the default region.
    api.registerProvider({
      id: XIAOMI_TOKEN_PLAN_PROVIDER_ID,
      label: "Xiaomi MiMo Token Plan",
      docsPath: "/providers/xiaomi",
      envVars: ["XIAOMI_TOKEN_PLAN_API_KEY"],
      auth: [
        createProviderApiKeyAuthMethod({
          providerId: XIAOMI_TOKEN_PLAN_PROVIDER_ID,
          methodId: "api-key",
          label: "Xiaomi MiMo Token Plan key",
          hint: "Subscription (tp-...)",
          optionKey: "xiaomiTokenPlanApiKey",
          flagName: "--xiaomi-token-plan-api-key",
          envVar: "XIAOMI_TOKEN_PLAN_API_KEY",
          promptMessage: "Enter Xiaomi MiMo Token Plan key (tp-...)",
          defaultModel: xiaomiTokenPlanDefaultModelRef,
          expectedProviders: [XIAOMI_TOKEN_PLAN_PROVIDER_ID],
          applyConfig: (cfg) => applyXiaomiTokenPlanConfig(cfg),
          wizard: {
            choiceId: "xiaomi-token-plan-api-key",
            choiceLabel: "Xiaomi MiMo Token Plan key",
            choiceHint: "Subscription (tp-...)",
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
            providerId: XIAOMI_TOKEN_PLAN_PROVIDER_ID,
            buildProvider: buildXiaomiTokenPlanProvider,
            allowExplicitBaseUrl: true,
          }),
      },
      normalizeResolvedModel: ({ model }) => applyMimoThinkingCompat(model),
    });
  },
});
