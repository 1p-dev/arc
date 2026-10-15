import { describe, expect, it } from "vitest";
import { normalizeSkillFilter } from "../agents/skills/filter.js";
import { expandToolGroups } from "../agents/tool-policy-shared.js";
import {
  DYNAMIC_TOOL_SECRET_ALIAS_PREFIX,
  dynamicToolSecretAlias,
  dynamicToolSecretSlotOf,
} from "../agents/tools/dynamic/secret-slot-alias.js";
import { MANIFEST_KEY, readPackageManifestBlock } from "../compat/legacy-names.js";
import {
  LEGACY_DYNAMIC_TOOL_SECRET_ALIAS_PREFIX,
  LEGACY_PACKAGE_MANIFEST_KEYS,
  normalizeLegacyConfig,
  normalizeLegacyConfigHomePath,
} from "./legacy-names.js";

/**
 * The one-line fallbacks at the readers that take an old spelling where a
 * new one is absent (operator ruling 45: read old spellings, write new ones).
 * The old spellings are literal where they stand for data already on disk.
 */

describe("a package.json block", () => {
  it("is read under our key, else under an older package's key", () => {
    expect(readPackageManifestBlock({ [MANIFEST_KEY]: { hooks: ["a"] } })).toEqual({ hooks: ["a"] });
    for (const key of LEGACY_PACKAGE_MANIFEST_KEYS) {
      expect(readPackageManifestBlock({ name: "x", [key]: { extensions: ["./index.ts"] } }), key).toEqual({
        extensions: ["./index.ts"],
      });
    }
    expect(readPackageManifestBlock({ openclaw: { old: true }, [MANIFEST_KEY]: { new: true } })).toEqual({ new: true });
    expect(readPackageManifestBlock({ name: "x", clawdbot: {} })).toBeUndefined();
    expect(readPackageManifestBlock(undefined)).toBeUndefined();
  });
});

describe("an agent's declared skills", () => {
  it("read a shipped skill's old id as the id it ships under now", () => {
    expect(normalizeSkillFilter(["easy-system", " rider-router ", "fold-api"])).toEqual([
      "player-one-system",
      "sidekick-router",
      "fold-api",
    ]);
    expect(normalizeSkillFilter(["my-easy-system"])).toEqual(["my-easy-system"]);
    expect(normalizeSkillFilter(undefined)).toBeUndefined();
  });
});

describe("a tool policy entry", () => {
  it("expands the core group under its old name as under its new one", () => {
    const current = expandToolGroups(["group:player-one"]);
    expect(current.length).toBeGreaterThan(0);
    expect(expandToolGroups(["group:openclaw"])).toEqual(current);
    expect(expandToolGroups(["group:openclawx"])).toEqual(["group:openclawx"]);
  });
});

describe("a dynamic-tool secret slot alias", () => {
  it("is written under the new prefix and read under either", () => {
    expect(dynamicToolSecretAlias("github_token")).toBe(`${DYNAMIC_TOOL_SECRET_ALIAS_PREFIX}github_token`);
    expect(dynamicToolSecretSlotOf(dynamicToolSecretAlias("github_token"))).toBe("github_token");
    expect(dynamicToolSecretSlotOf(`${LEGACY_DYNAMIC_TOOL_SECRET_ALIAS_PREFIX}github_token`)).toBe("github_token");
    expect(dynamicToolSecretSlotOf("github token")).toBeUndefined();
    expect(dynamicToolSecretSlotOf("other:dynamic-tool-secret:x")).toBeUndefined();
  });
});

describe("a path an older build stored under its config home reads under ours (D1)", () => {
  const home = "/home/u/.1p";

  it("maps the old homes, absolute and with a tilde, and keeps the rest of the path", () => {
    expect(normalizeLegacyConfigHomePath("/home/u/.openclaw/workspaces/main", home)).toBe(
      "/home/u/.1p/workspaces/main",
    );
    expect(normalizeLegacyConfigHomePath("/home/u/.easy/agents/main", home)).toBe("/home/u/.1p/agents/main");
    expect(normalizeLegacyConfigHomePath("/home/u/.clawdbot", home)).toBe("/home/u/.1p");
    expect(normalizeLegacyConfigHomePath("~/.moldbot/workspace", home)).toBe("~/.1p/workspace");
    expect(normalizeLegacyConfigHomePath("file:///home/u/.openclaw/x", home)).toBe("file:///home/u/.1p/x");
  });

  it("leaves a path that is not under an old home as it is", () => {
    for (const value of [
      "/home/u/.1p/workspaces/main",
      "/home/other/.openclaw/workspaces/main",
      "/srv/projects/.openclaw/notes",
      "/home/u/.openclawx/workspaces",
      "see /home/u/.openclaw/workspaces/main",
      "/data/state/agents/main",
    ]) {
      expect(normalizeLegacyConfigHomePath(value, home)).toBe(value);
    }
  });

  it("maps agents.defaults.workspace and each agent's workspace and agentDir when given the config home", () => {
    const config = {
      agents: {
        defaults: { workspace: "/home/u/.easy/workspace" },
        list: [
          { id: "main", workspace: "/home/u/.openclaw/workspaces/main", agentDir: "/home/u/.openclaw/agents/main" },
          { id: "other", workspace: "/srv/other" },
        ],
      },
    };
    const before = JSON.stringify(config);
    const out = normalizeLegacyConfig(config, { configHome: home });
    expect(out.agents.defaults.workspace).toBe("/home/u/.1p/workspace");
    expect(out.agents.list[0]).toEqual({
      id: "main",
      workspace: "/home/u/.1p/workspaces/main",
      agentDir: "/home/u/.1p/agents/main",
    });
    expect(out.agents.list[1]).toBe(config.agents.list[1]);
    // Read old, write new: the input is not touched, and without a home nothing moves.
    expect(JSON.stringify(config)).toBe(before);
    expect(normalizeLegacyConfig(config).agents.list[0].workspace).toBe("/home/u/.openclaw/workspaces/main");
  });
});
