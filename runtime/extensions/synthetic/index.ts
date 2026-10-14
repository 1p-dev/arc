import { defineSingleProviderPluginEntry } from "player-one/plugin-sdk/provider-entry";
import { applySyntheticConfig, syntheticDefaultModelRef } from "./onboard.js";
import { buildSyntheticProvider, SYNTHETIC_PROVIDER_ID } from "./provider-catalog.js";
import { wrapSyntheticStream } from "./stream.js";

export default defineSingleProviderPluginEntry({
  id: SYNTHETIC_PROVIDER_ID,
  name: "Synthetic Provider",
  description: "Bundled Synthetic provider plugin",
  provider: {
    label: "Synthetic",
    docsPath: "/providers/synthetic",
    auth: [
      {
        methodId: "api-key",
        label: "Synthetic API key",
        hint: "Open-weight models, billed per token or by Subscription Pack",
        optionKey: "syntheticApiKey",
        flagName: "--synthetic-api-key",
        envVar: "SYNTHETIC_API_KEY",
        promptMessage: "Enter Synthetic API key",
        defaultModel: syntheticDefaultModelRef,
        applyConfig: (cfg) => applySyntheticConfig(cfg),
      },
    ],
    catalog: {
      buildProvider: buildSyntheticProvider,
    },
    // Each row's own effort level, and no developer role or store field (stream.ts).
    wrapStreamFn: (ctx) => wrapSyntheticStream(ctx.streamFn, ctx.thinkingLevel),
  },
});
