import { describe, expect, it } from "vitest";
import { requirePlayerOneEnvAlias } from "../canon/env-names.js";
import {
  ensurePlayerOneExecMarkerOnProcess,
  markPlayerOneExecEnv,
  PLAYER_ONE_CLI_ENV_VALUE,
  PLAYER_ONE_CLI_ENV_VAR,
} from "./player-one-exec-env.js";

/**
 * The marker is set under BOTH spellings (R2, 2026-09-03). It exists to be read
 * by things this repository does not own -- a tenant's shell startup file, a
 * script an agent wrote -- so the legacy name has to keep appearing in the child
 * environment for as long as the compat window lives. Composed from the canon
 * pair, never written out: a literal pair of spellings degenerates into a
 * duplicate under a mechanical flip and the coverage vanishes silently.
 */
const LEGACY_CLI_ENV_VAR = requirePlayerOneEnvAlias(PLAYER_ONE_CLI_ENV_VAR).legacy;

describe("markPlayerOneExecEnv", () => {
  it("returns a cloned env object with the exec marker set under both spellings", () => {
    const env = { PATH: "/usr/bin", PLAYER_ONE_CLI: "0" };
    const marked = markPlayerOneExecEnv(env);

    expect(marked).toEqual({
      PATH: "/usr/bin",
      PLAYER_ONE_CLI: PLAYER_ONE_CLI_ENV_VALUE,
      [LEGACY_CLI_ENV_VAR]: PLAYER_ONE_CLI_ENV_VALUE,
    });
    // The two spellings are two names, not one: the control that the pin above
    // is asserting a real second key.
    expect(LEGACY_CLI_ENV_VAR).not.toBe(PLAYER_ONE_CLI_ENV_VAR);
    expect(marked).not.toBe(env);
    expect(env.PLAYER_ONE_CLI).toBe("0");
  });
});

describe("ensurePlayerOneExecMarkerOnProcess", () => {
  it("mutates and returns the provided process env", () => {
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin" };

    expect(ensurePlayerOneExecMarkerOnProcess(env)).toBe(env);
    expect(env[PLAYER_ONE_CLI_ENV_VAR]).toBe(PLAYER_ONE_CLI_ENV_VALUE);
    expect(env[LEGACY_CLI_ENV_VAR]).toBe(PLAYER_ONE_CLI_ENV_VALUE);
  });

  it("defaults to mutating process.env when no env object is provided", () => {
    const previous = process.env[PLAYER_ONE_CLI_ENV_VAR];
    delete process.env[PLAYER_ONE_CLI_ENV_VAR];

    try {
      expect(ensurePlayerOneExecMarkerOnProcess()).toBe(process.env);
      expect(process.env[PLAYER_ONE_CLI_ENV_VAR]).toBe(PLAYER_ONE_CLI_ENV_VALUE);
    } finally {
      if (previous === undefined) {
        delete process.env[PLAYER_ONE_CLI_ENV_VAR];
      } else {
        process.env[PLAYER_ONE_CLI_ENV_VAR] = previous;
      }
    }
  });
});
