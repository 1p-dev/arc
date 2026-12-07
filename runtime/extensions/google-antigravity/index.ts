import { definePluginEntry } from "player-one/plugin-sdk/plugin-entry";
import { GOOGLE_ANTIGRAVITY_PROVIDER } from "player-one/plugin-sdk/provider-sign-in";
import { buildAntigravityHarnessSignIn } from "./antigravity-sign-in.js";

export default definePluginEntry({
  id: GOOGLE_ANTIGRAVITY_PROVIDER,
  name: "Google Antigravity Provider",
  description: "Bundled Google Antigravity own sign-in provider plugin",
  register(api) {
    const harnessSignIn = buildAntigravityHarnessSignIn({
      logInfo: (line) => api.logger.info(line),
    });
    api.registerProvider({
      id: GOOGLE_ANTIGRAVITY_PROVIDER,
      label: "Google Antigravity",
      auth: [],
      capabilities: {
        transientPlanProfile: true,
      },
      agentUseSwitch: harnessSignIn.agentUseSwitch,
      harnessSignIn,
    });
  },
});
