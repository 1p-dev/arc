import { normalizeEnvVarKey } from "./host-env-security.js";

/**
 * Names that tell the runtime where its own state, config, credentials and
 * code are. The resolvers read them from process.env each time they run
 * (canon/config-path.ts, canon/paths.ts, infra/home-dir.ts, the plugin, skill
 * and hook loaders), so a value put there after boot moves the runtime onto a
 * directory of the writer's choosing. A config write (config/config-env-vars.ts)
 * and a skill's env (agents/skills/env-overrides.ts) both reach the gateway's
 * own process.env, and an agent can make either, so neither may set these:
 * only the host does, in its own environment (#14 security review). Pointing
 * PLAYER_ONE_STATE_DIR at an agent's workspace, for one, made the next config
 * read load that workspace's .env, proxy and TLS switches included.
 *
 * Grouped by what moves:
 *   - the roots: the state dir, the live config file, the effective home and
 *     its fallbacks, and the profile, which picks the workspace dir and the
 *     service names;
 *   - the credential and key stores: OAuth, the per-agent auth store, the
 *     vault keyring;
 *   - the workspace roots the file policy and the catalogue scan;
 *   - the code the gateway loads: bundled plugins, skills, hooks and agent
 *     templates, and the plugin catalogues.
 *
 * isOutboundTrustEnvVarName (infra/host-env-security.ts) is the same rule for
 * the names that move or untrust the gateway's outbound requests.
 */
const RUNTIME_LOCATION_ENV_KEYS: ReadonlySet<string> = new Set([
  "PLAYER_ONE_STATE_DIR",
  "PLAYER_ONE_CONFIG_PATH",
  "PLAYER_ONE_HOME",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "PLAYER_ONE_PROFILE",
  "PLAYER_ONE_OAUTH_DIR",
  "PLAYER_ONE_AGENT_DIR",
  "PI_CODING_AGENT_DIR",
  "PLAYER_ONE_VAULT_KEY_FILE",
  "PLAYER_ONE_WORKSPACE_DIR",
  "WORKSPACE_BASE_PATH",
  "PLAYER_ONE_BUNDLED_PLUGINS_DIR",
  "PLAYER_ONE_BUNDLED_PLUGIN_ROOT",
  "PLAYER_ONE_BUNDLED_SKILLS_DIR",
  "PLAYER_ONE_BUNDLED_HOOKS_DIR",
  "AGENCY_BUNDLED_TEMPLATES_DIR",
  "PLAYER_ONE_PLUGIN_CATALOG_PATHS",
  "PLAYER_ONE_MPM_CATALOG_PATHS",
  "PLAYER_ONE_PLUGIN_ROOT",
]);

/** True for a name that moves where the runtime finds its own state, config, credentials or code, in any case. */
export function isRuntimeLocationEnvVarName(rawKey: string): boolean {
  const key = normalizeEnvVarKey(rawKey);
  return key !== null && RUNTIME_LOCATION_ENV_KEYS.has(key.toUpperCase());
}
