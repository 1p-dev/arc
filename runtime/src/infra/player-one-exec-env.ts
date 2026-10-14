import { requirePlayerOneEnvAlias } from "../canon/env-names.js";

export const PLAYER_ONE_CLI_ENV_VAR = "PLAYER_ONE_CLI";
export const PLAYER_ONE_CLI_ENV_VALUE = "1";

/**
 * Both spellings (R2, 2026-09-03). This marker exists to be read by things we
 * do not own -- a tenant's shell startup file, a script the agent wrote -- so a
 * rename that drops the legacy name silently changes what those see. The legacy
 * spelling is composed from the canon pair, never written out, because a literal
 * pair of spellings degenerates into a duplicate under a mechanical flip.
 */
const LEGACY_CLI_ENV_VAR = requirePlayerOneEnvAlias(PLAYER_ONE_CLI_ENV_VAR).legacy;

export function markPlayerOneExecEnv<T extends Record<string, string | undefined>>(env: T): T {
  return {
    ...env,
    [PLAYER_ONE_CLI_ENV_VAR]: PLAYER_ONE_CLI_ENV_VALUE,
    [LEGACY_CLI_ENV_VAR]: PLAYER_ONE_CLI_ENV_VALUE,
  };
}

export function ensurePlayerOneExecMarkerOnProcess(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  env[PLAYER_ONE_CLI_ENV_VAR] = PLAYER_ONE_CLI_ENV_VALUE;
  env[LEGACY_CLI_ENV_VAR] = PLAYER_ONE_CLI_ENV_VALUE;
  return env;
}
