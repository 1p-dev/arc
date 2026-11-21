import type { HarnessEndpointModels } from "../../seat-keys/harness-session-registry.js";
import { HARNESS_ENDPOINT_KEY_ENV, OPENCODE_HARNESS } from "../../canon/harnesses/index.js";
import { qualifiedEndpointModels } from "./endpoint-models.js";

/**
 * OpenCode's settings when its session goes through Arc's endpoint: one provider, `arc`, an OpenAI-compatible one at
 * the endpoint's OpenAI surface, listing the models the endpoint serves from the session model's provider by their
 * qualified ids, with the session's model as both its model and its small model (the one it titles a session with),
 * and every other provider turned off, so nothing it names is outside this list. The key is not in it: OpenCode
 * substitutes `{env:...}` from its environment when it reads its config.
 *
 * It goes in `OPENCODE_CONFIG_CONTENT`, the source OpenCode reads last, so it outranks a project's own `opencode.json`
 * in the session's working folder for every field it sets (the model, the small model, the providers turned on; seen
 * with the real binary, 2026-11-18). OpenCode merges the rest, so a project can still add a model of its own under
 * `arc`, which the endpoint serves only from the harness's own list. The operator's own OpenCode config and logins are
 * left alone.
 */

const OPENCODE_PROVIDER_ID = OPENCODE_HARNESS.endpoint.settingsProvider;

/** OpenCode counts what is left of the context from a model's limit; one the endpoint states none for gets this. */
const FALLBACK_CONTEXT_WINDOW = 128_000;

export function renderOpencodeEndpointConfig(baseUrl: string, models: HarnessEndpointModels | undefined): string {
  const { main, served } = qualifiedEndpointModels(models);
  const own = main ? `${OPENCODE_PROVIDER_ID}/${main}` : undefined;
  return JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    ...(own ? { model: own, small_model: own } : {}),
    enabled_providers: [OPENCODE_PROVIDER_ID],
    autoupdate: false,
    share: "disabled",
    provider: {
      [OPENCODE_PROVIDER_ID]: {
        npm: "@ai-sdk/openai-compatible",
        name: "Arc",
        options: { baseURL: baseUrl, apiKey: `{env:${HARNESS_ENDPOINT_KEY_ENV}}` }, // secret-scan-ok: names the variable, holds no key
        models: Object.fromEntries(
          served.map((model) => [
            model.ref,
            {
              name: model.ref,
              limit: {
                context: model.contextWindow ?? FALLBACK_CONTEXT_WINDOW,
                ...(model.maxTokens ? { output: model.maxTokens } : {}),
              },
            },
          ]),
        ),
      },
    },
  });
}
