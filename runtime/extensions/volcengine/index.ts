import { definePluginEntry } from "player-one/plugin-sdk/plugin-entry";
import { createProviderApiKeyAuthMethod } from "player-one/plugin-sdk/provider-auth";
import { applyVolcenginePlanConfig, volcenginePlanDefaultModelRef } from "./onboard.js";
import {
  applyArkCompat,
  buildDoubaoCodingProvider,
  VOLCENGINE_PLAN_PROVIDER_ID,
  VOLCENGINE_PROVIDER_ID,
} from "./provider-catalog.js";

export default definePluginEntry({
  id: VOLCENGINE_PROVIDER_ID,
  name: "Volcengine Provider",
  description: "Bundled Volcengine provider plugin: the Ark Coding Plan",
  register(api) {
    // The Ark API key. One key serves per-token Ark and the Coding Plan, so the
    // method stores it for both providers. Per-token Ark has no curated rows
    // until the catalogue carries CNY prices, so its catalog lists only the
    // Coding Plan.
    api.registerProvider({
      id: VOLCENGINE_PROVIDER_ID,
      label: "Volcengine",
      docsPath: "/concepts/model-providers#volcano-engine-doubao",
      envVars: ["VOLCANO_ENGINE_API_KEY"],
      auth: [
        createProviderApiKeyAuthMethod({
          providerId: VOLCENGINE_PROVIDER_ID,
          methodId: "api-key",
          label: "Volcano Engine API key",
          hint: "Ark API key (Coding Plan)",
          optionKey: "volcengineApiKey",
          flagName: "--volcengine-api-key",
          envVar: "VOLCANO_ENGINE_API_KEY",
          promptMessage: "Enter Volcano Engine API key",
          profileIds: [`${VOLCENGINE_PROVIDER_ID}:default`, `${VOLCENGINE_PLAN_PROVIDER_ID}:default`],
          defaultModel: volcenginePlanDefaultModelRef,
          expectedProviders: [VOLCENGINE_PROVIDER_ID, VOLCENGINE_PLAN_PROVIDER_ID],
          applyConfig: (cfg) => applyVolcenginePlanConfig(cfg),
          wizard: {
            choiceId: "volcengine-api-key",
            choiceLabel: "Volcano Engine API key",
            methodId: "api-key",
            groupId: "volcengine",
            groupLabel: "Volcano Engine",
            groupHint: "Ark Coding Plan",
          },
        }),
      ],
      catalog: {
        order: "paired",
        run: async (ctx) => {
          const apiKey = ctx.resolveProviderApiKey(VOLCENGINE_PROVIDER_ID).apiKey;
          if (!apiKey) {
            return null;
          }
          return {
            providers: {
              [VOLCENGINE_PLAN_PROVIDER_ID]: { ...buildDoubaoCodingProvider(), apiKey },
            },
          };
        },
      },
    });

    // The Coding Plan's own provider id, so its connect card, its wire shape
    // and its rows resolve under the id the catalogue uses. Its rows come from
    // the paired catalog above, keyed by the same Ark key.
    api.registerProvider({
      id: VOLCENGINE_PLAN_PROVIDER_ID,
      label: "Volcengine Coding Plan",
      docsPath: "/concepts/model-providers#volcano-engine-doubao",
      envVars: ["VOLCANO_ENGINE_API_KEY"],
      auth: [],
      normalizeResolvedModel: ({ model }) => applyArkCompat(model),
    });
  },
});
