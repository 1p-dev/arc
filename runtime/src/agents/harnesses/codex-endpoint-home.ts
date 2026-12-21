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
const SESSION_TAG = /^[a-z0-9][a-z0-9_-]{0,47}$/u;

export function codexEndpointHome(stateDir?: string): string {
  return harnessEndpointHome("codex", stateDir);
}

/**
 * Per-session folder name under Codex's endpoint root (`session-<tag>`), isolated from Codex's own `sessions/`
 * directory and from sibling Codex sessions.
 */
export function codexSessionHomeFolder(sessionTag: string): string {
  if (!SESSION_TAG.test(sessionTag)) {
    throw new Error(`Invalid Codex session home tag: ${JSON.stringify(sessionTag)}`);
  }
  return `session-${sessionTag}`;
}

/**
 * Encodes `value` as a TOML 1.0 basic string. `JSON.stringify` handles quotes, backslashes and U+0000–U+001F, while
 * TOML 1.0 also forbids raw U+007F (DEL) and requires valid Unicode scalar values.
 */
function tomlString(value: string): string {
  return JSON.stringify(Buffer.from(value, "utf8").toString("utf8")).replaceAll("\u007f", "\\u007f");
}

export function renderCodexEndpointConfig(
  baseUrl: string,
  model?: string,
  catalogPath?: string,
  /**
   * The session reports to OpenAI (`gateway/harness-pool/reporting.ts`): Codex's analytics and /feedback keep its own
   * defaults. Off, both are turned off here (`CODEX_HARNESS.reporting.off.config`).
   */
  reporting = false,
  /**
   * Session hand-over instructions written into a per-session `CODEX_HOME/config.toml` when `CODEX_CONFIG` would
   * exceed the environment-variable size budget. Never written into the shared `arc-endpoint` home.
   */
  developerInstructions?: string,
): string {
  return [
    "# Written by Arc for Codex sessions it routes through its own model endpoint, before each start.",
    "# Edits here are replaced. The key is not here: Codex reads it from the variable env_key names.",
    // The session's model as the endpoint serves it, so Codex never starts on one the endpoint does not list.
    ...(model ? [`model = ${tomlString(model)}`] : []),
    // Codex's own catalogue with the served models it does not know added, each with its window and efforts.
    ...(catalogPath ? [`model_catalog_json = ${tomlString(catalogPath)}`] : []),
    ...(developerInstructions !== undefined ? [`developer_instructions = ${tomlString(developerInstructions)}`] : []),
    `model_provider = ${tomlString(PROVIDER_ID)}`,
    "",
    `[model_providers.${PROVIDER_ID}]`,
    `name = "Arc"`,
    `base_url = ${tomlString(baseUrl)}`,
    `env_key = ${tomlString(HARNESS_ENDPOINT_KEY_ENV)}`,
    `wire_api = "responses"`,
    "",
    ...(reporting ? [] : ["[analytics]", "enabled = false", "", "[feedback]", "enabled = false", ""]),
  ].join("\n");
}

/**
 * The Codex home's files for a home at `home` on the machine Codex runs on: the catalogue first, then the config that
 * names it by its path there.
 */
export async function codexEndpointFiles(params: {
  baseUrl: string;
  /** The models the endpoint serves the session, by the bare ids it serves them by, and the session's own. */
  models?: HarnessEndpointModels;
  home: string;
  /** The session reports to OpenAI; off when absent (`renderCodexEndpointConfig`). */
  reporting?: boolean;
  /** Per-session `developer_instructions` to embed in `config.toml` instead of `CODEX_CONFIG`. */
  developerInstructions?: string;
  /** Codex's bundled catalogue; the process's reading from the pinned codex-acp's Codex by default. */
  readBundled?: () => ReturnType<typeof readCodexBundledCatalogue>;
}): Promise<Record<string, string>> {
  const read = params.readBundled ?? readCodexBundledCatalogue;
  const bundled = params.models?.served.length ? await read() : undefined;
  const catalog = renderCodexModelCatalog(params.models, bundled);
  const join = params.home.includes("\\") ? path.win32.join : path.posix.join;
  const catalogPath = catalog ? join(params.home, CODEX_MODEL_CATALOG_FILE) : undefined;
  return {
    ...(catalog ? { [CODEX_MODEL_CATALOG_FILE]: catalog } : {}),
    "config.toml": renderCodexEndpointConfig(
      params.baseUrl,
      params.models?.main,
      catalogPath,
      params.reporting === true,
      params.developerInstructions,
    ),
  };
}

/** Write the config on this installation; answers the Codex home to start Codex with. Throws when it cannot be written. */
export async function installCodexEndpointHome(params: {
  baseUrl: string;
  models?: HarnessEndpointModels;
  stateDir?: string;
  readBundled?: () => ReturnType<typeof readCodexBundledCatalogue>;
}): Promise<string> {
  return await installEndpointHome({
    harness: "codex",
    files: await codexEndpointFiles({ ...params, home: codexEndpointHome(params.stateDir) }),
    ...(params.stateDir ? { stateDir: params.stateDir } : {}),
  });
}
