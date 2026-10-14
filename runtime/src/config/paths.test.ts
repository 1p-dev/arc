import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { withTempDir } from "../test-helpers/temp-dir.js";
import {
  resolveDefaultConfigCandidates,
  resolveConfigPathCandidate,
  resolveConfigPath,
  resolveOAuthDir,
  resolveOAuthPath,
  resolveStateDir,
} from "./paths.js";

describe("oauth paths", () => {
  it("prefers PLAYER_ONE_OAUTH_DIR over PLAYER_ONE_STATE_DIR", () => {
    const env = {
      PLAYER_ONE_OAUTH_DIR: "/custom/oauth",
      PLAYER_ONE_STATE_DIR: "/custom/state",
    } as NodeJS.ProcessEnv;

    expect(resolveOAuthDir(env, "/custom/state")).toBe(path.resolve("/custom/oauth"));
    expect(resolveOAuthPath(env, "/custom/state")).toBe(path.join(path.resolve("/custom/oauth"), "oauth.json"));
  });

  it("derives oauth path from PLAYER_ONE_STATE_DIR when unset", () => {
    const env = {
      PLAYER_ONE_STATE_DIR: "/custom/state",
    } as NodeJS.ProcessEnv;

    expect(resolveOAuthDir(env, "/custom/state")).toBe(path.join("/custom/state", "credentials"));
    expect(resolveOAuthPath(env, "/custom/state")).toBe(path.join("/custom/state", "credentials", "oauth.json"));
  });
});

describe("state + config path candidates", () => {
  function expectPlayerOneHomeDefaults(env: NodeJS.ProcessEnv): void {
    const configuredHome = env.PLAYER_ONE_HOME;
    if (!configuredHome) {
      throw new Error("PLAYER_ONE_HOME must be set for this assertion helper");
    }
    const resolvedHome = path.resolve(configuredHome);
    expect(resolveStateDir(env)).toBe(path.join(resolvedHome, ".1p"));
    expect(resolveDefaultConfigCandidates(env)).toEqual([path.join(resolvedHome, ".1p", "1p.json")]);
  }

  it("uses PLAYER_ONE_STATE_DIR when set", () => {
    const env = {
      PLAYER_ONE_STATE_DIR: "/new/state",
    } as NodeJS.ProcessEnv;

    expect(resolveStateDir(env, () => "/home/test")).toBe(path.resolve("/new/state"));
  });

  it("uses PLAYER_ONE_HOME for default state/config locations", () => {
    const env = {
      PLAYER_ONE_HOME: "/srv/player-one-home",
    } as NodeJS.ProcessEnv;
    expectPlayerOneHomeDefaults(env);
  });

  it("prefers PLAYER_ONE_HOME over HOME for default state/config locations", () => {
    const env = {
      PLAYER_ONE_HOME: "/srv/player-one-home",
      HOME: "/home/other",
    } as NodeJS.ProcessEnv;
    expectPlayerOneHomeDefaults(env);
  });

  it("PLAYER_ONE_HOME with an existing ~/.1p resolves it", async () => {
    await withTempDir({ prefix: "player-one-home-existing-" }, async (root) => {
      const oldDir = path.join(root, ".1p");
      await fs.mkdir(oldDir, { recursive: true });
      const env = { PLAYER_ONE_HOME: root } as NodeJS.ProcessEnv;
      expect(resolveStateDir(env)).toBe(oldDir);
    });
  });

  it("lists the one default config candidate", () => {
    const home = "/home/test";
    expect(resolveDefaultConfigCandidates({} as NodeJS.ProcessEnv, () => home)).toEqual([
      path.join(path.resolve(home), ".1p", "1p.json"),
    ]);
  });

  it("can include central fallback paths after an explicit config path", () => {
    const env = {
      PLAYER_ONE_CONFIG_PATH: "/custom/gateway.json",
      PLAYER_ONE_STATE_DIR: "/custom/state",
    } as NodeJS.ProcessEnv;

    expect(
      resolveDefaultConfigCandidates(env, () => "/home/test", {
        includeFallbacksWhenExplicit: true,
      }),
    ).toEqual([
      path.resolve("/custom/gateway.json"),
      path.join(path.resolve("/custom/state"), "1p.json"),
      path.join(path.resolve("/home/test"), ".1p", "1p.json"),
    ]);
  });

  it("resolves ~/.1p when it exists", async () => {
    await withTempDir({ prefix: "player-one-state-" }, async (root) => {
      const newDir = path.join(root, ".1p");
      await fs.mkdir(newDir, { recursive: true });
      const resolved = resolveStateDir({} as NodeJS.ProcessEnv, () => root);
      expect(resolved).toBe(newDir);
    });
  });

  it("CONFIG_PATH prefers existing config when present", async () => {
    await withTempDir({ prefix: "player-one-config-" }, async (root) => {
      const configDir = path.join(root, ".1p");
      await fs.mkdir(configDir, { recursive: true });
      const configPath = path.join(configDir, "1p.json");
      await fs.writeFile(configPath, "{}", "utf-8");

      const resolved = resolveConfigPathCandidate({} as NodeJS.ProcessEnv, () => root);
      expect(resolved).toBe(configPath);
    });
  });

  it("respects state dir overrides when config is missing", async () => {
    await withTempDir({ prefix: "player-one-config-override-" }, async (root) => {
      const configDir = path.join(root, ".1p");
      await fs.mkdir(configDir, { recursive: true });
      await fs.writeFile(path.join(configDir, "1p.json"), "{}", "utf-8");

      const overrideDir = path.join(root, "override");
      const env = { PLAYER_ONE_STATE_DIR: overrideDir } as NodeJS.ProcessEnv;
      const resolved = resolveConfigPath(env, overrideDir, () => root);
      // The override dir wins over the existing default config.
      expect(resolved).toBe(path.join(overrideDir, "1p.json"));
    });
  });
});
