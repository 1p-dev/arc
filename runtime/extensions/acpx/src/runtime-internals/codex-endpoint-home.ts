import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveStateDir } from "../../runtime-api.js";

/**
 * Codex's own settings when its session goes through Arc's endpoint: a Codex home of Arc's (`CODEX_HOME`), whose
 * `config.toml` names a model provider at the endpoint's OpenAI surface. Codex reads a provider only from its config,
 * and `~/.codex` is shared with Codex's own login (Arc's projection writes its `auth.json` there) and with whatever
 * the operator runs by hand, so a routed session gets a home of its own instead of a rewrite of that one.
 *
 * The file holds no secret: the key is the session's, in the environment variable `env_key` names, the same name
 * the remote-seat recipe uses (`codex-setup`, "On another machine"). It is written again before every start, since
 * the endpoint's port is chosen when the gateway starts, atomically, at 0600 in a 0700 folder. The folder is inside
 * the state dir's `codex`, which the backup census already carries as Codex's own, so Codex's session history for
 * routed sessions survives a restart and a pod roll, and a resumed session finds its thread.
 *
 * Nothing in it turns a Codex tool off: the endpoint forwards an OpenAI account's request untouched, so Codex's patch
 * tool, its team and its reasoning work as they do on its own login.
 */

/** The variable Codex reads the session's endpoint key from. */
export const CODEX_ENDPOINT_KEY_ENV = "P1_SEAT_KEY";

const PROVIDER_ID = "p1";

export function codexEndpointHome(stateDir: string = resolveStateDir()): string {
  return path.join(stateDir, "codex", "arc-endpoint");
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
    `env_key = ${tomlString(CODEX_ENDPOINT_KEY_ENV)}`,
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
  const home = codexEndpointHome(params.stateDir);
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  // The folder is Arc's own: a link put in its place is not followed.
  if ((await fs.lstat(home)).isSymbolicLink()) {
    throw new Error(`Codex's endpoint home ${home} is a link; Arc writes only into a folder of its own.`);
  }
  await fs.chmod(home, 0o700);
  const target = path.join(home, "config.toml");
  // A fresh name, created exclusively, then renamed over the target: a reader never sees half a file, and a link left
  // at the target is replaced, not followed.
  const draft = path.join(home, `.config.toml.${process.pid}.${randomUUID()}`);
  try {
    await fs.writeFile(draft, renderCodexEndpointConfig(params.baseUrl, params.model), { mode: 0o600, flag: "wx" });
    await fs.rename(draft, target);
  } catch (error) {
    await fs.rm(draft, { force: true }).catch(() => undefined);
    throw error;
  }
  return home;
}
