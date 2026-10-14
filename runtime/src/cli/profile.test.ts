import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  PLAYER_ONE_CONFIG_PATH_ENV,
  PLAYER_ONE_STATE_DIR_ENV,
  formatLegacyEnvNotice,
  readPlayerOneEnv,
  requirePlayerOneEnvAlias,
  setLegacyEnvNoticeEmitterForTests,
} from "../canon/env-names.js";
import { applyCliProfileEnv, parseCliProfileArgs } from "./profile.js";

describe("parseCliProfileArgs", () => {
  it("leaves gateway --dev for subcommands", () => {
    const res = parseCliProfileArgs(["node", "1p", "gateway", "--dev", "--allow-unconfigured"]);
    if (!res.ok) {
      throw new Error(res.error);
    }
    expect(res.profile).toBeNull();
    expect(res.argv).toEqual(["node", "1p", "gateway", "--dev", "--allow-unconfigured"]);
  });

  it("still accepts global --dev before subcommand", () => {
    const res = parseCliProfileArgs(["node", "1p", "--dev", "gateway"]);
    if (!res.ok) {
      throw new Error(res.error);
    }
    expect(res.profile).toBe("dev");
    expect(res.argv).toEqual(["node", "1p", "gateway"]);
  });

  it("parses --profile value and strips it", () => {
    const res = parseCliProfileArgs(["node", "1p", "--profile", "work", "status"]);
    if (!res.ok) {
      throw new Error(res.error);
    }
    expect(res.profile).toBe("work");
    expect(res.argv).toEqual(["node", "1p", "status"]);
  });

  it("rejects missing profile value", () => {
    const res = parseCliProfileArgs(["node", "1p", "--profile"]);
    expect(res.ok).toBe(false);
  });

  it.each([
    ["--dev first", ["node", "1p", "--dev", "--profile", "work", "status"]],
    ["--profile first", ["node", "1p", "--profile", "work", "--dev", "status"]],
  ])("rejects combining --dev with --profile (%s)", (_name, argv) => {
    const res = parseCliProfileArgs(argv);
    expect(res.ok).toBe(false);
  });
});

describe("applyCliProfileEnv", () => {
  it("fills env defaults for dev profile", () => {
    const env: Record<string, string | undefined> = {};
    applyCliProfileEnv({
      profile: "dev",
      env,
      homedir: () => "/home/peter",
    });
    const expectedStateDir = path.join(path.resolve("/home/peter"), ".player-one-dev");
    expect(env.PLAYER_ONE_PROFILE).toBe("dev");
    expect(env.PLAYER_ONE_STATE_DIR).toBe(expectedStateDir);
    expect(env.PLAYER_ONE_CONFIG_PATH).toBe(path.join(expectedStateDir, "1p.json"));
    expect(env.PLAYER_ONE_GATEWAY_PORT).toBe("19001");
    expect(env.PLAYER_ONE_GATEWAY_PORT).toBe("19001");
  });

  it("does not override explicit env values", () => {
    const env: Record<string, string | undefined> = {
      PLAYER_ONE_STATE_DIR: "/custom",
      PLAYER_ONE_GATEWAY_PORT: "19099",
    };
    applyCliProfileEnv({
      profile: "dev",
      env,
      homedir: () => "/home/peter",
    });
    expect(env.PLAYER_ONE_STATE_DIR).toBe("/custom");
    expect(env.PLAYER_ONE_GATEWAY_PORT).toBe("19099");
    // The host's port is respected, not shadowed: writing the Player One name here
    // would leave two ports in one environment and the canon would answer the
    // profile's default over the value the host actually asked for.
    expect(env.PLAYER_ONE_GATEWAY_PORT).toBeUndefined();
    expect(env.PLAYER_ONE_CONFIG_PATH).toBe(path.join("/custom", "1p.json"));
  });

  it("uses PLAYER_ONE_HOME when deriving profile state dir", () => {
    const env: Record<string, string | undefined> = {
      PLAYER_ONE_HOME: "/srv/player-one-home",
      HOME: "/home/other",
    };
    applyCliProfileEnv({
      profile: "work",
      env,
      homedir: () => "/home/fallback",
    });

    const resolvedHome = path.resolve("/srv/player-one-home");
    expect(env.PLAYER_ONE_STATE_DIR).toBe(path.join(resolvedHome, ".player-one-work"));
    expect(env.PLAYER_ONE_CONFIG_PATH).toBe(path.join(resolvedHome, ".player-one-work", "1p.json"));
  });
});

/**
 * R1/D1 (2026-09-02): values the profile DERIVES are internal construction and
 * land under BOTH spellings -- the Player One name so the canon's own read never
 * fires the [deprecated-env] notice, the legacy name for not-yet-converted
 * direct readers. A value the HOST set is left exactly as found in its own
 * spelling: cross-copying a legacy value to the Player One name would mask the
 * genuine deprecation notice the straggler grep exists to find.
 */
describe("applyCliProfileEnv spelling discipline", () => {
  it("writes derived defaults under both spellings", () => {
    const env: Record<string, string | undefined> = {};
    applyCliProfileEnv({ profile: "dev", env, homedir: () => "/home/peter" });

    const expectedStateDir = path.join(path.resolve("/home/peter"), ".player-one-dev");
    const expectedConfigPath = path.join(expectedStateDir, "1p.json");
    expect(env.PLAYER_ONE_STATE_DIR).toBe(expectedStateDir);
    expect(env.PLAYER_ONE_STATE_DIR).toBe(expectedStateDir);
    expect(env.PLAYER_ONE_CONFIG_PATH).toBe(expectedConfigPath);
    expect(env.PLAYER_ONE_CONFIG_PATH).toBe(expectedConfigPath);
    // The `--dev` port is a derived default like the rest: the bundled
    // device-pair and mattermost extensions still read the legacy spelling
    // directly, so a port written under the Player One name alone leaves them on
    // 18789 while the runtime listens on 19001.
    expect(env.PLAYER_ONE_GATEWAY_PORT).toBe("19001");
    expect(env.PLAYER_ONE_GATEWAY_PORT).toBe("19001");
  });

  it("leaves a host-set legacy gateway port as found, so the genuine notice survives", () => {
    const env: Record<string, string | undefined> = { PLAYER_ONE_GATEWAY_PORT: "19099" };
    const captured: string[] = [];
    setLegacyEnvNoticeEmitterForTests((line) => captured.push(line));
    try {
      applyCliProfileEnv({ profile: "dev", env, homedir: () => "/home/peter" });

      expect(env.PLAYER_ONE_GATEWAY_PORT).toBe("19099");
      expect(env.PLAYER_ONE_GATEWAY_PORT).toBeUndefined();
      expect(readPlayerOneEnv(env as NodeJS.ProcessEnv, requirePlayerOneEnvAlias("PLAYER_ONE_GATEWAY_PORT"))).toBe("19099");
      expect(captured).toEqual([formatLegacyEnvNotice(requirePlayerOneEnvAlias("PLAYER_ONE_GATEWAY_PORT"))]);
    } finally {
      setLegacyEnvNoticeEmitterForTests(null);
    }
  });

  it("respects an explicit PLAYER_ONE_STATE_DIR and derives the config path from it", () => {
    const env: Record<string, string | undefined> = { PLAYER_ONE_STATE_DIR: "/custom-player-one" };
    applyCliProfileEnv({ profile: "dev", env, homedir: () => "/home/peter" });

    expect(env.PLAYER_ONE_STATE_DIR).toBe("/custom-player-one");
    // Never cross-copied: the host said Player One, the profile invents no legacy pin.
    expect(env.PLAYER_ONE_STATE_DIR).toBeUndefined();
    expect(env.PLAYER_ONE_CONFIG_PATH).toBe(path.join("/custom-player-one", "1p.json"));
    expect(env.PLAYER_ONE_CONFIG_PATH).toBe(path.join("/custom-player-one", "1p.json"));
  });

  it("leaves a host-set legacy state dir as found, so the genuine notice survives", () => {
    const env: Record<string, string | undefined> = { PLAYER_ONE_STATE_DIR: "/custom" };
    const captured: string[] = [];
    setLegacyEnvNoticeEmitterForTests((line) => captured.push(line));
    try {
      applyCliProfileEnv({ profile: "dev", env, homedir: () => "/home/peter" });

      expect(env.PLAYER_ONE_STATE_DIR).toBe("/custom");
      // No cross-copy of the host's legacy value to the Player One name.
      expect(env.PLAYER_ONE_STATE_DIR).toBeUndefined();
      // The derived config path is the profile's own: both spellings.
      expect(env.PLAYER_ONE_CONFIG_PATH).toBe(path.join("/custom", "1p.json"));
      expect(env.PLAYER_ONE_CONFIG_PATH).toBe(path.join("/custom", "1p.json"));

      // A canon read over this env notices the GENUINE legacy state dir and
      // only that; the profile's own derivations stay silent.
      expect(readPlayerOneEnv(env as NodeJS.ProcessEnv, PLAYER_ONE_STATE_DIR_ENV)).toBe("/custom");
      expect(readPlayerOneEnv(env as NodeJS.ProcessEnv, PLAYER_ONE_CONFIG_PATH_ENV)).toBe(path.join("/custom", "1p.json"));
      expect(captured).toEqual([formatLegacyEnvNotice(PLAYER_ONE_STATE_DIR_ENV)]);
    } finally {
      setLegacyEnvNoticeEmitterForTests(null);
    }
  });
});
