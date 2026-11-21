import { CODEX_HARNESS, HARNESS_ENDPOINT_KEY_ENV } from "../../canon/harnesses/index.js";
import { codexEndpointHome, installCodexEndpointHome } from "./codex-endpoint-home.js";
import type { HarnessBehaviour } from "./types.js";

/** Codex reads a provider only from its config, so it starts on a Codex home of Arc's (`codex-endpoint-home.ts`). */
export const CODEX_BEHAVIOUR: HarnessBehaviour = {
  endpoint: {
    environment: ({ token }) => ({
      [CODEX_HARNESS.settings.homeEnv]: codexEndpointHome(),
      [HARNESS_ENDPOINT_KEY_ENV]: token,
    }),
    install: async ({ baseUrl, models }) => {
      await installCodexEndpointHome({ baseUrl, ...(models ? { models } : {}) });
    },
  },
};
