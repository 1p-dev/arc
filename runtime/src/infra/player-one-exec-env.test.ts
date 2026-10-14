import { describe, expect, it } from "vitest";
import {
  ensurePlayerOneExecMarkerOnProcess,
  markPlayerOneExecEnv,
  PLAYER_ONE_CLI_ENV_VALUE,
  PLAYER_ONE_CLI_ENV_VAR,
} from "./player-one-exec-env.js";

describe("markPlayerOneExecEnv", () => {
  it("returns a cloned env object with the exec marker set", () => {
    const env = { PATH: "/usr/bin", PLAYER_ONE_CLI: "0" };
    const marked = markPlayerOneExecEnv(env);

    expect(marked).toEqual({
      PATH: "/usr/bin",
      PLAYER_ONE_CLI: PLAYER_ONE_CLI_ENV_VALUE,
    });
    expect(marked).not.toBe(env);
    expect(env.PLAYER_ONE_CLI).toBe("0");
  });
});

describe("ensurePlayerOneExecMarkerOnProcess", () => {
  it("mutates and returns the provided process env", () => {
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin" };

    expect(ensurePlayerOneExecMarkerOnProcess(env)).toBe(env);
    expect(env[PLAYER_ONE_CLI_ENV_VAR]).toBe(PLAYER_ONE_CLI_ENV_VALUE);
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
