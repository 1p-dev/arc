import { HARNESS_ENDPOINT_KEY_ENV, OPENCODE_HARNESS } from "../../canon/harnesses/index.js";
import { renderOpencodeEndpointConfig } from "./opencode-endpoint-config.js";
import type { HarnessBehaviour } from "./types.js";

/** OpenCode takes its settings inline, in the variable it reads last (`opencode-endpoint-config.ts`). */
export const OPENCODE_BEHAVIOUR: HarnessBehaviour = {
  endpoint: {
    environment: ({ baseUrl, token, models }) => ({
      [OPENCODE_HARNESS.settings.contentEnv]: renderOpencodeEndpointConfig(baseUrl, models),
      [HARNESS_ENDPOINT_KEY_ENV]: token,
    }),
  },
};
