import path from "node:path";
import { CODEX_HARNESS, HARNESS_ENDPOINT_KEY_ENV } from "../../canon/harnesses/index.js";
import type { HarnessEndpointModels } from "../../seat-keys/harness-session-registry.js";
import { CODEX_MODEL_CATALOG_FILE, readCodexBundledCatalogue, renderCodexModelCatalog } from "./codex-model-catalog.js";
import { harnessEndpointHome, installEndpointHome } from "./endpoint-home.js";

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
 *
 * Beside it, when the endpoint serves a model Codex's release does not know, a model catalogue that adds it to Codex's
 * own, with its window and efforts from its row (`model_catalog_json`, `codex-model-catalog.ts`).
 */

const PROVIDER_ID = CODEX_HARNESS.endpoint.settingsProvider;

export function codexEndpointHome(stateDir?: string): string {
  return harnessEndpointHome("codex", stateDir);
}

/** JSON's string form is a valid TOML basic string. */
function tomlString(value: string): string {
  return JSON.stringify(value);
}

export function renderCodexEndpointConfig(baseUrl: string, model?: string, catalogPath?: string): string {
  return [
    "# Written by Arc for Codex sessions it routes through its own model endpoint, before each start.",
    "# Edits here are replaced. The key is not here: Codex reads it from the variable env_key names.",
    // The session's model as the endpoint serves it, so Codex never starts on one the endpoint does not list.
    ...(model ? [`model = ${tomlString(model)}`] : []),
    // Codex's own catalogue with the served models it does not know added, each with its window and efforts.
    ...(catalogPath ? [`model_catalog_json = ${tomlString(catalogPath)}`] : []),
    `model_provider = ${tomlString(PROVIDER_ID)}`,
    "",
    `[model_providers.${PROVIDER_ID}]`,
    `name = "Arc"`,
    `base_url = ${tomlString(baseUrl)}`,
    `env_key = ${tomlString(HARNESS_ENDPOINT_KEY_ENV)}`,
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
  /** The models the endpoint serves the session, by the bare ids it serves them by, and the session's own. */
  models?: HarnessEndpointModels;
  stateDir?: string;
  /** Codex's bundled catalogue; the process's reading from the pinned codex-acp's Codex by default. */
  readBundled?: () => ReturnType<typeof readCodexBundledCatalogue>;
}): Promise<string> {
  const read = params.readBundled ?? readCodexBundledCatalogue;
  const bundled = params.models?.served.length ? await read() : undefined;
  const catalog = renderCodexModelCatalog(params.models, bundled);
  const catalogPath = catalog ? path.join(codexEndpointHome(params.stateDir), CODEX_MODEL_CATALOG_FILE) : undefined;
  return await installEndpointHome({
    harness: "codex",
    // The catalogue first: the config that names it is written after it.
    files: {
      ...(catalog ? { [CODEX_MODEL_CATALOG_FILE]: catalog } : {}),
      "config.toml": renderCodexEndpointConfig(params.baseUrl, params.models?.main, catalogPath),
    },
    ...(params.stateDir ? { stateDir: params.stateDir } : {}),
  });
}
