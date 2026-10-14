import path from "node:path";
import { describe, expect, it } from "vitest";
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
    const expectedStateDir = path.join(path.resolve("/home/peter"), ".1p-dev");
    expect(env.PLAYER_ONE_PROFILE).toBe("dev");
    expect(env.PLAYER_ONE_STATE_DIR).toBe(expectedStateDir);
    expect(env.PLAYER_ONE_CONFIG_PATH).toBe(path.join(expectedStateDir, "1p.json"));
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
    expect(env.PLAYER_ONE_STATE_DIR).toBe(path.join(resolvedHome, ".1p-work"));
    expect(env.PLAYER_ONE_CONFIG_PATH).toBe(path.join(resolvedHome, ".1p-work", "1p.json"));
  });
});
