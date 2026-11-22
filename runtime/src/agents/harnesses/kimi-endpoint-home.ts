import { HARNESS_ENDPOINT_KEY_ENV, KIMI_HARNESS } from "../../canon/harnesses/index.js";
import type { HarnessEndpointModels } from "../../seat-keys/harness-session-registry.js";
import { qualifiedEndpointModels } from "./endpoint-models.js";

/**
 * Kimi Code's own settings when its session goes through Arc's endpoint: a Kimi home of Arc's (`KIMI_CODE_HOME`, where
 * Kimi keeps its `config.toml` and its sessions), whose config names one provider, Arc's OpenAI surface, and the
 * models the endpoint serves from the session model's provider, by their qualified ids, the session's model as the
 * default. Kimi reads credentials only from its config's provider table, and `api_key_env` names the variable it
 * reads the session's key from on each request, so no key is in the file.
 *
 * Kimi's subagents run on the caller's model when no `[secondary_model]` pool is set, so the one default covers them,
 * and it lists no models of its own for a provider of type `openai`: nothing it names is outside this list.
 *
 * One home per provider (`<state>/kimi/arc-endpoint/<provider>`, or Arc's folder for Kimi on a paired computer,
 * `kimi.ts`): sessions that start together write the config at
 * once, and sessions on two providers' models would otherwise read each other's list. Sessions on one provider share a
 * home and differ only in the default model, which Arc's model control sets for each, as Codex's do. A session whose
 * model moves to another provider starts afresh in that provider's home.
 */

const PROVIDER_ID = KIMI_HARNESS.endpoint.settingsProvider;

/** Kimi refuses a model with no context size; one the endpoint states none for is given this conservative one. */
const FALLBACK_CONTEXT_WINDOW = 131_072;

/** JSON's string form is a valid TOML basic string. */
function tomlString(value: string): string {
  return JSON.stringify(value);
}

export function renderKimiEndpointConfig(baseUrl: string, models: HarnessEndpointModels | undefined): string {
  const { main, served } = qualifiedEndpointModels(models);
  const lines = [
    "# Written by Arc for Kimi Code sessions it routes through its own model endpoint, before each start.",
    "# Edits here are replaced. The key is not here: Kimi reads it from the variable api_key_env names.",
    ...(main ? [`default_model = ${tomlString(main)}`] : []),
    "",
    `[providers.${PROVIDER_ID}]`,
    `type = "openai"`,
    `base_url = ${tomlString(baseUrl)}`,
    `api_key_env = ${tomlString(HARNESS_ENDPOINT_KEY_ENV)}`,
  ];
  for (const model of served) {
    lines.push(
      "",
      `[models.${tomlString(model.ref)}]`,
      `provider = ${tomlString(PROVIDER_ID)}`,
      `model = ${tomlString(model.ref)}`,
      `max_context_size = ${model.contextWindow ?? FALLBACK_CONTEXT_WINDOW}`,
      ...(model.maxTokens ? [`max_output_size = ${model.maxTokens}`] : []),
    );
  }
  return `${lines.join("\n")}\n`;
}
