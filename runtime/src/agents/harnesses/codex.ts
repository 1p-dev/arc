import { CODEX_HARNESS, HARNESS_ENDPOINT_KEY_ENV } from "../../canon/harnesses/index.js";
import { codexEndpointFiles } from "./codex-endpoint-home.js";
import type { HarnessBehaviour } from "./types.js";

/** Codex reads a provider only from its config, so it starts on a Codex home of Arc's (`codex-endpoint-home.ts`). */
export const CODEX_BEHAVIOUR: HarnessBehaviour = {
  endpoint: {
    environment: ({ token }, home) => ({
      [CODEX_HARNESS.settings.homeEnv]: home.dir,
      [HARNESS_ENDPOINT_KEY_ENV]: token,
    }),
    files: async ({ baseUrl, models, reporting }, home) =>
      await codexEndpointFiles({
        baseUrl,
        ...(models ? { models } : {}),
        home: home.dir,
        reporting: reporting === true,
      }),
  },
};
