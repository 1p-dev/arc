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
  it("prefers OPENCLAW_OAUTH_DIR over EASY_STATE_DIR", () => {
    const env = {
      OPENCLAW_OAUTH_DIR: "/custom/oauth",
      EASY_STATE_DIR: "/custom/state",
    } as NodeJS.ProcessEnv;

    expect(resolveOAuthDir(env, "/custom/state")).toBe(path.resolve("/custom/oauth"));
    expect(resolveOAuthPath(env, "/custom/state")).toBe(
      path.join(path.resolve("/custom/oauth"), "oauth.json"),
    );
  });

  it("derives oauth path from EASY_STATE_DIR when unset", () => {
    const env = {
      EASY_STATE_DIR: "/custom/state",
    } as NodeJS.ProcessEnv;

    expect(resolveOAuthDir(env, "/custom/state")).toBe(path.join("/custom/state", "credentials"));
    expect(resolveOAuthPath(env, "/custom/state")).toBe(
      path.join("/custom/state", "credentials", "oauth.json"),
    );
  });
});

describe("state + config path candidates", () => {
  function expectEasyHomeDefaults(env: NodeJS.ProcessEnv): void {
    const configuredHome = env.EASY_HOME;
    if (!configuredHome) {
      throw new Error("EASY_HOME must be set for this assertion helper");
    }
    const resolvedHome = path.resolve(configuredHome);
    // A barren home resolves the Easy state dir: fresh installs are born on
    // the Easy names (amended 1.1 ruling, 03652c89d). An existing old-named
    // dir still wins; that case is pinned separately below.
    expect(resolveStateDir(env)).toBe(path.join(resolvedHome, ".easy"));

    // Every candidate hangs off the configured home and the PREFERRED spelling
    // leads (the 2026-09-02 ruling). Nothing exists under this home, so the
    // preference is the fresh-install one; membership is what the guard
    // depends on, and it is unchanged.
    const candidates = resolveDefaultConfigCandidates(env);
    expect(candidates.every((candidate) => candidate.startsWith(resolvedHome))).toBe(true);
    expect(candidates[0]).toBe(path.join(resolvedHome, ".easy", "easy.json"));
    expect(candidates).toContain(path.join(resolvedHome, ".openclaw", "openclaw.json"));
    expect(candidates).toHaveLength(16);
  }

  it("uses EASY_STATE_DIR when set", () => {
    const env = {
      EASY_STATE_DIR: "/new/state",
    } as NodeJS.ProcessEnv;

    expect(resolveStateDir(env, () => "/home/test")).toBe(path.resolve("/new/state"));
  });

  it("uses EASY_HOME for default state/config locations", () => {
    const env = {
      EASY_HOME: "/srv/openclaw-home",
    } as NodeJS.ProcessEnv;
    expectEasyHomeDefaults(env);
  });

  it("prefers EASY_HOME over HOME for default state/config locations", () => {
    const env = {
      EASY_HOME: "/srv/openclaw-home",
      HOME: "/home/other",
    } as NodeJS.ProcessEnv;
    expectEasyHomeDefaults(env);
  });

  it("EASY_HOME with an existing ~/.openclaw keeps resolving the old name", async () => {
    // The fresh-default flip (03652c89d) moved only the nothing-exists end of
    // the ladder; an existing old-named install under the configured home is
    // never displaced.
    await withTempDir({ prefix: "easy-home-existing-" }, async (root) => {
      const oldDir = path.join(root, ".openclaw");
      await fs.mkdir(oldDir, { recursive: true });
      const env = { EASY_HOME: root } as NodeJS.ProcessEnv;
      expect(resolveStateDir(env)).toBe(oldDir);
    });
  });

  it("orders default config candidates in a stable order", () => {
    const home = "/home/test";
    const resolvedHome = path.resolve(home);
    const candidates = resolveDefaultConfigCandidates({} as NodeJS.ProcessEnv, () => home);
    // The preferred spelling leads on both axes. This home is barren, so the
    // preference is the fresh-install one -- `~/.easy` and `easy.json` -- and
    // the older spellings follow, oldest last. Only an EXISTING candidate is
    // ever returned, so the order decides nothing on an install that has one.
    const expected = [".easy", ".openclaw", ".clawdbot", ".moldbot"].flatMap((dir) =>
      ["easy.json", "openclaw.json", "clawdbot.json", "moldbot.json"].map((name) =>
        path.join(resolvedHome, dir, name),
      ),
    );
    expect(candidates).toEqual(expected);
  });

  it("can include central fallback paths after an explicit config path", () => {
    const env = {
      EASY_CONFIG_PATH: "/custom/gateway.json",
      EASY_STATE_DIR: "/custom/state",
    } as NodeJS.ProcessEnv;

    expect(
      resolveDefaultConfigCandidates(env, () => "/home/test", {
        includeFallbacksWhenExplicit: true,
      }).slice(0, 5),
    ).toEqual([
      path.resolve("/custom/gateway.json"),
      path.join(path.resolve("/custom/state"), "easy.json"),
      path.join(path.resolve("/custom/state"), "openclaw.json"),
      path.join(path.resolve("/custom/state"), "clawdbot.json"),
      path.join(path.resolve("/custom/state"), "moldbot.json"),
    ]);
  });

  it("prefers ~/.openclaw when it exists and legacy dir is missing", async () => {
    await withTempDir({ prefix: "openclaw-state-" }, async (root) => {
      const newDir = path.join(root, ".openclaw");
      await fs.mkdir(newDir, { recursive: true });
      const resolved = resolveStateDir({} as NodeJS.ProcessEnv, () => root);
      expect(resolved).toBe(newDir);
    });
  });

  it("falls back to existing legacy state dir when ~/.openclaw is missing", async () => {
    await withTempDir({ prefix: "easy-state-legacy-" }, async (root) => {
      const legacyDir = path.join(root, ".clawdbot");
      await fs.mkdir(legacyDir, { recursive: true });
      const resolved = resolveStateDir({} as NodeJS.ProcessEnv, () => root);
      expect(resolved).toBe(legacyDir);
    });
  });

  it("CONFIG_PATH prefers existing config when present", async () => {
    await withTempDir({ prefix: "openclaw-config-" }, async (root) => {
      const legacyDir = path.join(root, ".openclaw");
      await fs.mkdir(legacyDir, { recursive: true });
      const legacyPath = path.join(legacyDir, "openclaw.json");
      await fs.writeFile(legacyPath, "{}", "utf-8");

      const resolved = resolveConfigPathCandidate({} as NodeJS.ProcessEnv, () => root);
      expect(resolved).toBe(legacyPath);
    });
  });

  it("respects state dir overrides when config is missing", async () => {
    await withTempDir({ prefix: "easy-config-override-" }, async (root) => {
      const legacyDir = path.join(root, ".openclaw");
      await fs.mkdir(legacyDir, { recursive: true });
      const legacyConfig = path.join(legacyDir, "openclaw.json");
      await fs.writeFile(legacyConfig, "{}", "utf-8");

      const overrideDir = path.join(root, "override");
      const env = { EASY_STATE_DIR: overrideDir } as NodeJS.ProcessEnv;
      const resolved = resolveConfigPath(env, overrideDir, () => root);
      // The override dir wins over the existing default config; with nothing
      // inside it yet, a first write lands on the Easy filename (fresh-install
      // default, amended 1.1 ruling, 03652c89d).
      expect(resolved).toBe(path.join(overrideDir, "easy.json"));
    });
  });
});
