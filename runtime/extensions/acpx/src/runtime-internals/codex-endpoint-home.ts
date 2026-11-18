import { ENDPOINT_KEY_ENV, harnessEndpointHome, installEndpointHome } from "./endpoint-home.js";

/**
 * Codex's own settings when its session goes through Arc's endpoint: a Codex home of Arc's (`CODEX_HOME`), whose
 * `config.toml` names a model provider at the endpoint's OpenAI surface. Codex reads a provider only from its config,
 * and `~/.codex` is shared with Codex's own login (Arc's projection writes its `auth.json` there) and with whatever
 * the operator runs by hand, so a routed session gets a home of its own instead of a rewrite of that one.
 *
 * The file holds no secret: the key is the session's, in the environment variable `env_key` names, the same name
 * the remote-seat recipe uses (`codex-setup`, "On another machine"). It is written before every start, as every routed
 * harness's settings are (`endpoint-home.ts`). The folder is inside the state dir's `codex`, which the backup census
 * already carries as Codex's own, so Codex's session history for routed sessions survives a restart and a pod roll,
 * and a resumed session finds its thread.
 *
 * Nothing in it turns a Codex tool off: the endpoint forwards an OpenAI account's request untouched, so Codex's patch
 * tool, its team and its reasoning work as they do on its own login.
 */

const PROVIDER_ID = "p1";

export function codexEndpointHome(stateDir?: string): string {
  return harnessEndpointHome("codex", stateDir);
}

/** JSON's string form is a valid TOML basic string. */
function tomlString(value: string): string {
  return JSON.stringify(value);
}

export function renderCodexEndpointConfig(baseUrl: string, model?: string): string {
  return [
    "# Written by Arc for Codex sessions it routes through its own model endpoint, before each start.",
    "# Edits here are replaced. The key is not here: Codex reads it from the variable env_key names.",
    // The session's model as the endpoint serves it, so Codex never starts on one the endpoint does not list.
    ...(model ? [`model = ${tomlString(model)}`] : []),
    `model_provider = ${tomlString(PROVIDER_ID)}`,
    "",
    `[model_providers.${PROVIDER_ID}]`,
    `name = "Arc"`,
    `base_url = ${tomlString(baseUrl)}`,
    `env_key = ${tomlString(ENDPOINT_KEY_ENV)}`,
    `wire_api = "responses"`,
    "",
    "[analytics]",
    "enabled = false",
    "",
  ].join("\n");
}

/** Write the config; answers the Codex home to start Codex with. Throws when it cannot be written. */
export async function installCodexEndpointHome(params: {
  baseUrl: string;
  /** The session's model, the bare id the endpoint serves it by. */
  model?: string;
  stateDir?: string;
}): Promise<string> {
  return await installEndpointHome({
    harness: "codex",
    files: { "config.toml": renderCodexEndpointConfig(params.baseUrl, params.model) },
    ...(params.stateDir ? { stateDir: params.stateDir } : {}),
  });
}
