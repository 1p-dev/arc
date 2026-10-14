export const PLAYER_ONE_CLI_ENV_VAR = "PLAYER_ONE_CLI";
export const PLAYER_ONE_CLI_ENV_VALUE = "1";

export function markPlayerOneExecEnv<T extends Record<string, string | undefined>>(env: T): T {
  return {
    ...env,
    [PLAYER_ONE_CLI_ENV_VAR]: PLAYER_ONE_CLI_ENV_VALUE,
  };
}

export function ensurePlayerOneExecMarkerOnProcess(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  env[PLAYER_ONE_CLI_ENV_VAR] = PLAYER_ONE_CLI_ENV_VALUE;
  return env;
}
