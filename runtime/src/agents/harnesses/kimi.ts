import { HARNESS_ENDPOINT_KEY_ENV, KIMI_HARNESS } from "../../canon/harnesses/index.js";
import { installKimiEndpointHome, kimiEndpointHome, retireOldKimiProxyConfig } from "./kimi-endpoint-home.js";
import type { HarnessBehaviour } from "./types.js";

/** Kimi Code starts on a Kimi home of Arc's, one per provider (`kimi-endpoint-home.ts`). */
export const KIMI_BEHAVIOUR: HarnessBehaviour = {
  endpoint: {
    environment: ({ token, models }) => ({
      [KIMI_HARNESS.settings.homeEnv]: kimiEndpointHome(models?.provider),
      [HARNESS_ENDPOINT_KEY_ENV]: token,
    }),
    install: async ({ baseUrl, models }) => {
      await installKimiEndpointHome({ baseUrl, ...(models ? { models } : {}) });
    },
  },
  // Kimi's own config in the gateway user's home may still be the proxy config an older build wrote there.
  ownLogin: async () => {
    await retireOldKimiProxyConfig();
  },
};
