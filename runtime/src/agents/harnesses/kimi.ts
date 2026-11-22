import { HARNESS_ENDPOINT_KEY_ENV, KIMI_HARNESS } from "../../canon/harnesses/index.js";
import { providerFolder } from "./endpoint-home.js";
import { renderKimiEndpointConfig, retireOldKimiProxyConfig } from "./kimi-endpoint-home.js";
import type { HarnessBehaviour } from "./types.js";

/** Kimi Code starts on a Kimi home of Arc's, one per provider (`kimi-endpoint-home.ts`). */
export const KIMI_BEHAVIOUR: HarnessBehaviour = {
  endpoint: {
    environment: ({ token }, home) => ({
      [KIMI_HARNESS.settings.homeEnv]: home.dir,
      [HARNESS_ENDPOINT_KEY_ENV]: token,
    }),
    part: ({ models }) => providerFolder(models?.provider),
    files: async ({ baseUrl, models }) => ({ "config.toml": renderKimiEndpointConfig(baseUrl, models) }),
  },
  // Kimi's own config in the gateway user's home may still be the proxy config an older build wrote there.
  ownLogin: async () => {
    await retireOldKimiProxyConfig();
  },
};
