import { defineSingleProviderPluginEntry } from "player-one/plugin-sdk/provider-entry";
import { wrapVercelGatewayRouting } from "./gateway-routing.js";
import { applyVercelAiGatewayConfig, vercelAiGatewayDefaultModelRef } from "./onboard.js";
import { buildVercelAiGatewayProvider, VERCEL_AI_GATEWAY_PROVIDER_ID } from "./provider-catalog.js";

export default defineSingleProviderPluginEntry({
  id: VERCEL_AI_GATEWAY_PROVIDER_ID,
  name: "Vercel AI Gateway Provider",
  description: "Bundled Vercel AI Gateway provider plugin",
  provider: {
    label: "Vercel AI Gateway",
    docsPath: "/providers/vercel-ai-gateway",
    auth: [
      {
        methodId: "api-key",
        label: "Vercel AI Gateway API key",
        hint: "API key",
        optionKey: "aiGatewayApiKey",
        flagName: "--ai-gateway-api-key",
        envVar: "AI_GATEWAY_API_KEY",
        promptMessage: "Enter Vercel AI Gateway API key",
        defaultModel: vercelAiGatewayDefaultModelRef,
        applyConfig: (cfg) => applyVercelAiGatewayConfig(cfg),
        wizard: {
          choiceId: "ai-gateway-api-key",
          groupId: "ai-gateway",
        },
      },
    ],
    catalog: {
      buildProvider: buildVercelAiGatewayProvider,
    },
    // An open model's row pins its maker's endpoint (vercel-ai-gateway.jsonc).
    wrapStreamFn: (ctx) => wrapVercelGatewayRouting(ctx.streamFn, ctx.extraParams),
  },
});
