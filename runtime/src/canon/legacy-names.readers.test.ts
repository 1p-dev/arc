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
  LEGACY_VAULT_LAUNCHER_NAMES,
  normalizeLegacyConfig,
  normalizeLegacyConfigHomePath,
  normalizeLegacyVaultLauncherCommand,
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

describe("a command naming the Vault launcher an older build installed (V3)", () => {
  // Copied from a skill, note or scheduled task written before the rename; the
  // old binary is gone, so the command reaches exec under this build's name.
  it("names this build's launcher wherever the old one stands as the command word", () => {
    expect(LEGACY_VAULT_LAUNCHER_NAMES).toEqual(["easy-vault"]);
    const cases: Array<[string, string]> = [
      [
        "easy-vault env GROQ_API_KEY='vault:{item-1}' groq-transcribe in.ogg",
        "player-one-vault env GROQ_API_KEY='vault:{item-1}' groq-transcribe in.ogg",
      ],
      [
        "/usr/local/bin/easy-vault tool --password vault:{item-1}",
        "/usr/local/bin/player-one-vault tool --password vault:{item-1}",
      ],
      ["  easy-vault env K='vault:{item-1}' cmd", "  player-one-vault env K='vault:{item-1}' cmd"],
      ["cd /tmp && easy-vault env K='vault:{item-1}' cmd", "cd /tmp && player-one-vault env K='vault:{item-1}' cmd"],
      ["true; easy-vault x\nfalse || easy-vault y", "true; player-one-vault x\nfalse || player-one-vault y"],
      [
        "mkdir -p out\neasy-vault env K='vault:{item-1}' cmd",
        "mkdir -p out\nplayer-one-vault env K='vault:{item-1}' cmd",
      ],
      ["'easy-vault' env K='vault:{item-1}' cmd", "'player-one-vault' env K='vault:{item-1}' cmd"],
      ["(easy-vault x)", "(player-one-vault x)"],
      ["easy-vault", "player-one-vault"],
    ];
    for (const [given, read] of cases) {
      expect(normalizeLegacyVaultLauncherCommand(given), given).toBe(read);
    }
  });

  it("leaves an argument that only names the old launcher, and every other command, as it is", () => {
    for (const command of [
      "systemctl status easy-vault",
      "cat /var/log/easy-vault.log",
      "echo easy-vault",
      "grep -r 'easy-vault env' notes/",
      "my-easy-vault run",
      "easy-vaults list",
      "/opt/easy-vault/bin/tool",
      "player-one-vault env K='vault:{item-1}' cmd",
      "gws schema calendar.events.list",
    ]) {
      expect(normalizeLegacyVaultLauncherCommand(command), command).toBe(command);
    }
  });

  it("is idempotent", () => {
    const once = normalizeLegacyVaultLauncherCommand("easy-vault env K='vault:{item-1}' cmd");
    expect(normalizeLegacyVaultLauncherCommand(once)).toBe(once);
  });
});
