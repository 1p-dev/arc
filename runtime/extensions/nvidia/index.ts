import { defineSingleProviderPluginEntry } from "player-one/plugin-sdk/provider-entry";
import { applyNvidiaConfig, nvidiaDefaultModelRef } from "./onboard.js";
import { buildNvidiaProvider, NVIDIA_PROVIDER_ID } from "./provider-catalog.js";

export default defineSingleProviderPluginEntry({
  id: NVIDIA_PROVIDER_ID,
  name: "NVIDIA Provider",
  description: "Bundled NVIDIA provider plugin",
  provider: {
    label: "NVIDIA",
    docsPath: "/providers/nvidia",
    auth: [
      {
        methodId: "api-key",
        label: "NVIDIA API key",
        hint: "Free trial API key",
        optionKey: "nvidiaApiKey",
        flagName: "--nvidia-api-key",
        envVar: "NVIDIA_API_KEY",
        promptMessage: "Enter NVIDIA API key",
        defaultModel: nvidiaDefaultModelRef,
        applyConfig: (cfg) => applyNvidiaConfig(cfg),
        wizard: {
          groupLabel: "NVIDIA",
        },
      },
    ],
    catalog: {
      buildProvider: buildNvidiaProvider,
    },
  },
});
