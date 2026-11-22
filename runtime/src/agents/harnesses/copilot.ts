import { COPILOT_HARNESS } from "../../canon/harnesses/index.js";
import { qualifiedEndpointModels } from "./endpoint-models.js";
import { ensureHarnessHome, harnessOwnLoginHome } from "./own-login-home.js";
import type { HarnessBehaviour } from "./types.js";

/**
 * The variables of Copilot CLI's bring-your-own-key mode (`copilot help providers-env`, 1.0.114), which need no GitHub
 * sign-in. It lists and is set to the model by `COPILOT_PROVIDER_MODEL_ID` and sends `COPILOT_PROVIDER_WIRE_MODEL`
 * (seen on host.example.com, 22 Nov 2026): the bare id, as Arc names it, and the qualified id the OpenAI surface takes. A
 * qualified id in `COPILOT_MODEL` is listed without its provider, so setting it back by that id was refused.
 */
const PROVIDER_ENV = {
  baseUrl: "COPILOT_PROVIDER_BASE_URL",
  type: "COPILOT_PROVIDER_TYPE",
  wireApi: "COPILOT_PROVIDER_WIRE_API",
  apiKey: "COPILOT_PROVIDER_API_KEY", // secret-scan-ok: variable names, no value
  maxPromptTokens: "COPILOT_PROVIDER_MAX_PROMPT_TOKENS", // secret-scan-ok: variable names, no value
  maxOutputTokens: "COPILOT_PROVIDER_MAX_OUTPUT_TOKENS", // secret-scan-ok: variable names, no value
  modelId: "COPILOT_PROVIDER_MODEL_ID",
  wireModel: "COPILOT_PROVIDER_WIRE_MODEL",
} as const;

/** Its home for sessions on its own sign-in, `<state>/copilot/own`, so its settings and sessions survive a redeploy. */
export function copilotOwnLoginHome(stateDir?: string): string {
  return harnessOwnLoginHome(COPILOT_HARNESS.id, stateDir);
}

/**
 * Copilot CLI. Through Arc's endpoint it runs on its bring-your-own-key variables alone: chat completions to the OpenAI
 * surface with the session's key, and the session's model, listed by its bare id and sent by its qualified one, with
 * that model's sizes so it fits its context to them. One model per process: the variables name one, so the session lists it and `auto` only. Its home
 * there is its settings home of Arc's (`<state>/copilot/arc-endpoint`, or Arc's folder on a paired computer), which it
 * makes itself and where no GitHub sign-in is kept; it reads no settings file of Arc's. On its own sign-in its home is
 * in the state dir; the sign-in itself is the Vault token `own-login.ts` adds.
 */
export const COPILOT_BEHAVIOUR: HarnessBehaviour = {
  endpoint: {
    environment: ({ baseUrl, token, models }, home) => {
      const { main, served } = qualifiedEndpointModels(models);
      const model = served.find((entry) => entry.ref === main) ?? served[0];
      const promptTokens =
        model?.contextWindow && model.contextWindow > (model.maxTokens ?? 0)
          ? model.contextWindow - (model.maxTokens ?? 0)
          : undefined;
      return {
        [COPILOT_HARNESS.settings.homeEnv]: home.dir,
        [PROVIDER_ENV.baseUrl]: baseUrl,
        [PROVIDER_ENV.type]: "openai",
        [PROVIDER_ENV.wireApi]: "completions",
        [PROVIDER_ENV.apiKey]: token,
        ...(model ? { [PROVIDER_ENV.modelId]: model.id, [PROVIDER_ENV.wireModel]: model.ref } : {}),
        ...(promptTokens ? { [PROVIDER_ENV.maxPromptTokens]: String(promptTokens) } : {}),
        ...(model?.maxTokens ? { [PROVIDER_ENV.maxOutputTokens]: String(model.maxTokens) } : {}), // secret-scan-ok: a model's output limit
      };
    },
  },
  ownLogin: async () => {
    await ensureHarnessHome(copilotOwnLoginHome());
  },
  ownLoginEnvironment: () => ({ [COPILOT_HARNESS.settings.homeEnv]: copilotOwnLoginHome() }),
};
