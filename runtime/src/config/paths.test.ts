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
    // A barren home resolves the Player One state dir: fresh installs are born on
    // the Player One names (amended 1.1 ruling, 03652c89d). An existing old-named
    // dir still wins; that case is pinned separately below.
    expect(resolveStateDir(env)).toBe(path.join(resolvedHome, ".1p"));

    // Every candidate hangs off the configured home and the PREFERRED spelling
    // leads (the 2026-09-02 ruling). Nothing exists under this home, so the
    // preference is the fresh-install one; membership is what the guard
    // depends on, and it is unchanged.
    const candidates = resolveDefaultConfigCandidates(env);
    expect(candidates.every((candidate) => candidate.startsWith(resolvedHome))).toBe(true);
    expect(candidates[0]).toBe(path.join(resolvedHome, ".1p", "1p.json"));
    expect(candidates).toContain(path.join(resolvedHome, ".1p", "1p.json"));
    expect(candidates).toHaveLength(16);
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

  it("PLAYER_ONE_HOME with an existing ~/.1p keeps resolving the old name", async () => {
    // The fresh-default flip (03652c89d) moved only the nothing-exists end of
    // the ladder; an existing old-named install under the configured home is
    // never displaced.
    await withTempDir({ prefix: "player-one-home-existing-" }, async (root) => {
      const oldDir = path.join(root, ".1p");
      await fs.mkdir(oldDir, { recursive: true });
      const env = { PLAYER_ONE_HOME: root } as NodeJS.ProcessEnv;
      expect(resolveStateDir(env)).toBe(oldDir);
    });
  });

  it("orders default config candidates in a stable order", () => {
    const home = "/home/test";
    const resolvedHome = path.resolve(home);
    const candidates = resolveDefaultConfigCandidates({} as NodeJS.ProcessEnv, () => home);
    // The preferred spelling leads on both axes. This home is barren, so the
    // preference is the fresh-install one -- `~/.1p` and `1p.json` -- and
    // the older spellings follow, oldest last. Only an EXISTING candidate is
    // ever returned, so the order decides nothing on an install that has one.
    const expected = [".1p", ".1p", ".clawdbot", ".moldbot"].flatMap((dir) =>
      ["1p.json", "1p.json", "clawdbot.json", "moldbot.json"].map((name) => path.join(resolvedHome, dir, name)),
    );
    expect(candidates).toEqual(expected);
  });

  it("can include central fallback paths after an explicit config path", () => {
    const env = {
      PLAYER_ONE_CONFIG_PATH: "/custom/gateway.json",
      PLAYER_ONE_STATE_DIR: "/custom/state",
    } as NodeJS.ProcessEnv;

    expect(
      resolveDefaultConfigCandidates(env, () => "/home/test", {
        includeFallbacksWhenExplicit: true,
      }).slice(0, 5),
    ).toEqual([
      path.resolve("/custom/gateway.json"),
      path.join(path.resolve("/custom/state"), "1p.json"),
      path.join(path.resolve("/custom/state"), "1p.json"),
      path.join(path.resolve("/custom/state"), "clawdbot.json"),
      path.join(path.resolve("/custom/state"), "moldbot.json"),
    ]);
  });

  it("prefers ~/.1p when it exists and legacy dir is missing", async () => {
    await withTempDir({ prefix: "player-one-state-" }, async (root) => {
      const newDir = path.join(root, ".1p");
      await fs.mkdir(newDir, { recursive: true });
      const resolved = resolveStateDir({} as NodeJS.ProcessEnv, () => root);
      expect(resolved).toBe(newDir);
    });
  });

  it("falls back to existing legacy state dir when ~/.1p is missing", async () => {
    await withTempDir({ prefix: "player-one-state-legacy-" }, async (root) => {
      const legacyDir = path.join(root, ".clawdbot");
      await fs.mkdir(legacyDir, { recursive: true });
      const resolved = resolveStateDir({} as NodeJS.ProcessEnv, () => root);
      expect(resolved).toBe(legacyDir);
    });
  });

  it("CONFIG_PATH prefers existing config when present", async () => {
    await withTempDir({ prefix: "player-one-config-" }, async (root) => {
      const legacyDir = path.join(root, ".1p");
      await fs.mkdir(legacyDir, { recursive: true });
      const legacyPath = path.join(legacyDir, "1p.json");
      await fs.writeFile(legacyPath, "{}", "utf-8");

      const resolved = resolveConfigPathCandidate({} as NodeJS.ProcessEnv, () => root);
      expect(resolved).toBe(legacyPath);
    });
  });

  it("respects state dir overrides when config is missing", async () => {
    await withTempDir({ prefix: "player-one-config-override-" }, async (root) => {
      const legacyDir = path.join(root, ".1p");
      await fs.mkdir(legacyDir, { recursive: true });
      const legacyConfig = path.join(legacyDir, "1p.json");
      await fs.writeFile(legacyConfig, "{}", "utf-8");

      const overrideDir = path.join(root, "override");
      const env = { PLAYER_ONE_STATE_DIR: overrideDir } as NodeJS.ProcessEnv;
      const resolved = resolveConfigPath(env, overrideDir, () => root);
      // The override dir wins over the existing default config; with nothing
      // inside it yet, a first write lands on the Player One filename (fresh-install
      // default, amended 1.1 ruling, 03652c89d).
      expect(resolved).toBe(path.join(overrideDir, "1p.json"));
    });
  });
});
