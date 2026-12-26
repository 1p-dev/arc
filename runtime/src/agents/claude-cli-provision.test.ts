import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isOptionalAddonPresent } from "../../test/helpers/optional-addons.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import {
  hasCanonicalCliCredentialFile,
  provisionClaudeCliFromCanonical,
  provisionCliFromCanonical,
} from "./claude-cli-provision.js";
import {
  readCodexCliCredentialsCached,
  resetCliCredentialCachesForTest,
  writeClaudeCliFileCredentials,
} from "./cli-credentials.js";

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "claude-prov-"));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function home() {
  const h = path.join(tmp, "home");
  fs.mkdirSync(h, { recursive: true });
  return h;
}

function readCreds(credPath: string) {
  return JSON.parse(fs.readFileSync(credPath, "utf8")) as {
    claudeAiOauth: {
      accessToken: string;
      refreshToken: string;
      expiresAt: number;
      scopes?: string[];
    };
  };
}

describe("writeClaudeCliFileCredentials (refresh) through a symlink", () => {
  it("refreshes the existing canonical file and keeps the symlink intact", () => {
    const h = home();
    const realStore = path.join(tmp, "data-state-claude");
    fs.mkdirSync(realStore, { recursive: true });
    fs.writeFileSync(
      path.join(realStore, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: { accessToken: "old", refreshToken: "oldr", expiresAt: 1, scopes: ["x"] },
      }),
    );
    fs.symlinkSync(realStore, path.join(h, ".claude"), "dir");

    const newExpires = Date.now() + 3_600_000;
    const ok = writeClaudeCliFileCredentials({ access: "new", refresh: "newr", expires: newExpires }, { homeDir: h });

    expect(ok).toBe(true);
    const creds = readCreds(path.join(realStore, ".credentials.json"));
    expect(creds.claudeAiOauth.accessToken).toBe("new");
    expect(creds.claudeAiOauth.refreshToken).toBe("newr");
    expect(creds.claudeAiOauth.expiresAt).toBe(newExpires);
    // preserves other fields via spread
    expect(creds.claudeAiOauth.scopes).toEqual(["x"]);
    expect(fs.lstatSync(path.join(h, ".claude")).isSymbolicLink()).toBe(true);
  });

  it("returns false (does not provision) when no file exists", () => {
    const h = home();
    const ok = writeClaudeCliFileCredentials({ access: "a", refresh: "r", expires: Date.now() + 1000 }, { homeDir: h });
    expect(ok).toBe(false);
  });
});

describe("provisionClaudeCliFromCanonical", () => {
  function storeWithAnthropicOauth(): AuthProfileStore {
    return {
      version: 1,
      profiles: {
        "anthropic:default": {
          type: "oauth",
          provider: "anthropic",
          access: "canon-access",
          refresh: "canon-refresh",
          expires: Date.now() + 3_600_000,
        },
      },
    };
  }

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "projects the active anthropic OAuth profile into the CLI credential store",
    async () => {
      const h = home();
      const result = await provisionClaudeCliFromCanonical({
        store: storeWithAnthropicOauth(),
        homeDir: h,
      });
      expect(result.provisioned).toBe(true);
      if (!result.provisioned) {
        return;
      }
      expect(result.profileId).toBe("anthropic:default");
      const creds = readCreds(path.join(h, ".claude", ".credentials.json"));
      expect(creds.claudeAiOauth.accessToken).toBe("canon-access");
      expect(creds.claudeAiOauth.refreshToken).toBe("canon-refresh");
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "prefers the current successful Anthropic account over the first configured account",
    async () => {
      const h = home();
      const store: AuthProfileStore = {
        version: 1,
        profiles: {
          "anthropic:first": {
            type: "oauth",
            provider: "anthropic",
            access: "first-access",
            refresh: "first-refresh",
            expires: Date.now() + 3_600_000,
          },
          "anthropic:current": {
            type: "oauth",
            provider: "anthropic",
            access: "current-access",
            refresh: "current-refresh",
            expires: Date.now() + 3_600_000,
          },
        },
        order: {
          anthropic: ["anthropic:first", "anthropic:current"],
        },
        lastGood: {
          anthropic: "anthropic:current",
        },
      };

      const result = await provisionClaudeCliFromCanonical({ store, homeDir: h });

      expect(result.provisioned).toBe(true);
      if (!result.provisioned) {
        return;
      }
      expect(result.profileId).toBe("anthropic:current");
      const creds = readCreds(path.join(h, ".claude", ".credentials.json"));
      expect(creds.claudeAiOauth.accessToken).toBe("current-access");
      expect(creds.claudeAiOauth.refreshToken).toBe("current-refresh");
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "projects a new CLI home onto durable state before writing",
    async () => {
      const h = home();
      const stateDir = path.join(tmp, "state");
      const previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
      process.env.PLAYER_ONE_STATE_DIR = stateDir;
      try {
        const result = await provisionClaudeCliFromCanonical({
          store: storeWithAnthropicOauth(),
          homeDir: h,
        });

        expect(result.provisioned).toBe(true);
        expect(fs.lstatSync(path.join(h, ".claude")).isSymbolicLink()).toBe(true);
        expect(fs.existsSync(path.join(stateDir, "claude", ".credentials.json"))).toBe(true);
      } finally {
        if (previousStateDir === undefined) {
          delete process.env.PLAYER_ONE_STATE_DIR;
        } else {
          process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
        }
      }
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "preserves a pre-existing real CLI home until boot reconciles it",
    async () => {
      const h = home();
      const stateDir = path.join(tmp, "state");
      const claudeHome = path.join(h, ".claude");
      const legacyFile = path.join(claudeHome, "legacy-login.json");
      fs.mkdirSync(claudeHome, { recursive: true });
      fs.writeFileSync(legacyFile, "keep");
      const previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
      process.env.PLAYER_ONE_STATE_DIR = stateDir;
      try {
        const result = await provisionClaudeCliFromCanonical({
          store: storeWithAnthropicOauth(),
          homeDir: h,
        });

        expect(result.provisioned).toBe(true);
        expect(fs.lstatSync(claudeHome).isSymbolicLink()).toBe(false);
        expect(fs.readFileSync(legacyFile, "utf8")).toBe("keep");
        expect(fs.existsSync(path.join(claudeHome, ".credentials.json"))).toBe(true);
        expect(fs.existsSync(path.join(stateDir, "claude", ".credentials.json"))).toBe(false);
      } finally {
        if (previousStateDir === undefined) {
          delete process.env.PLAYER_ONE_STATE_DIR;
        } else {
          process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
        }
      }
    },
  );

  it("returns no_oauth_profile when there is no anthropic OAuth credential", async () => {
    const h = home();
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:key": { type: "api_key", provider: "anthropic", key: "sk-test" },
      },
    };
    const result = await provisionClaudeCliFromCanonical({ store, homeDir: h });
    expect(result).toEqual({ provisioned: false, reason: "no_oauth_profile" });
    expect(fs.existsSync(path.join(h, ".claude", ".credentials.json"))).toBe(false);
  });
});

describe("provisionCliFromCanonical (codex)", () => {
  it("projects the active openai-codex OAuth profile into ~/.codex/auth.json", async () => {
    const h = home();
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai-codex:default": {
          type: "oauth",
          provider: "openai-codex",
          access: "cx-acc",
          refresh: "cx-ref",
          expires: Date.now() + 3_600_000,
          account_id: "acct-9",
        },
      },
    };
    const result = await provisionCliFromCanonical("codex", { store, homeDir: h });
    expect(result.provisioned).toBe(true);
    if (!result.provisioned) {
      return;
    }
    expect(result.profileId).toBe("openai-codex:default");
    const data = JSON.parse(fs.readFileSync(path.join(h, ".codex", "auth.json"), "utf8"));
    expect(data.tokens.access_token).toBe("cx-acc");
    expect(data.tokens.account_id).toBe("acct-9");
  });

  it("invalidates a cached old Codex login after projecting fresh tokens", async () => {
    const h = home();
    const previousCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = path.join(h, ".codex");
    try {
      resetCliCredentialCachesForTest();
      // A `codex login` of the person's own, which holds a refresh token.
      fs.mkdirSync(path.join(h, ".codex"), { recursive: true });
      fs.writeFileSync(
        path.join(h, ".codex", "auth.json"),
        JSON.stringify({ tokens: { access_token: "old-access", refresh_token: "old-refresh" } }),
      );
      expect(readCodexCliCredentialsCached({ ttlMs: 15 * 60_000 })).toMatchObject({
        access: "old-access",
        refresh: "old-refresh",
      });

      const nextStore: AuthProfileStore = {
        version: 1,
        profiles: {
          "openai-codex:default": {
            type: "oauth",
            provider: "openai-codex",
            access: "fresh-access",
            refresh: "fresh-refresh",
            expires: Date.now() + 3_600_000,
          },
        },
      };
      expect((await provisionCliFromCanonical("codex", { store: nextStore, homeDir: h })).provisioned).toBe(true);
      // Arc's own projection carries no refresh token, so it is never read back as a login of the CLI's.
      expect(readCodexCliCredentialsCached({ ttlMs: 15 * 60_000 })).toBeNull();
      const data = JSON.parse(fs.readFileSync(path.join(h, ".codex", "auth.json"), "utf8"));
      expect(data.tokens).toMatchObject({ access_token: "fresh-access", refresh_token: "" });
    } finally {
      resetCliCredentialCachesForTest();
      if (previousCodexHome === undefined) {
        delete process.env.CODEX_HOME;
      } else {
        process.env.CODEX_HOME = previousCodexHome;
      }
    }
  });

  it("writes only to ~/.codex/auth.json and ignores CODEX_HOME (matching base)", async () => {
    const h = home();
    const customCodexHome = path.join(tmp, "custom-codex-home");
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai-codex:default": {
          type: "oauth",
          provider: "openai-codex",
          access: "env-acc",
          refresh: "env-ref",
          expires: Date.now() + 3_600_000,
        },
      },
    };
    const previousCodexHome = process.env.CODEX_HOME;
    const previousHome = process.env.HOME;
    process.env.CODEX_HOME = customCodexHome;
    process.env.HOME = h;
    try {
      const result = await provisionCliFromCanonical("codex", { store });
      expect(result.provisioned).toBe(true);
      expect(fs.existsSync(path.join(h, ".codex", "auth.json"))).toBe(true);
      expect(fs.existsSync(path.join(customCodexHome, "auth.json"))).toBe(false);
      expect(hasCanonicalCliCredentialFile("codex")).toBe(true);
    } finally {
      if (previousCodexHome === undefined) {
        delete process.env.CODEX_HOME;
      } else {
        process.env.CODEX_HOME = previousCodexHome;
      }
      if (previousHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = previousHome;
      }
    }
  });

  it("returns no_oauth_profile when the harness provider has no OAuth credential", async () => {
    const h = home();
    const store: AuthProfileStore = { version: 1, profiles: {} };
    expect(await provisionCliFromCanonical("codex", { store, homeDir: h })).toEqual({
      provisioned: false,
      reason: "no_oauth_profile",
    });
  });

  it("never projects a named account into the default Codex CLI slot", async () => {
    const h = home();
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai-codex:default": {
          type: "oauth",
          provider: "openai-codex",
          access: "account-a-access",
          refresh: "account-a-refresh",
          expires: Date.now() + 3_600_000,
        },
        "openai-codex:account-b": {
          type: "oauth",
          provider: "openai-codex",
          access: "account-b-access",
          refresh: "account-b-refresh",
          expires: Date.now() + 3_600_000,
        },
      },
      order: {
        "openai-codex": ["openai-codex:account-b", "openai-codex:default"],
      },
    };

    expect(
      await provisionCliFromCanonical("codex", {
        store,
        homeDir: h,
        onlyIfProfileId: "openai-codex:account-b",
      }),
    ).toEqual({ provisioned: false, reason: "profile_not_selected" });
    expect(fs.existsSync(path.join(h, ".codex", "auth.json"))).toBe(false);

    const result = await provisionCliFromCanonical("codex", {
      store,
      homeDir: h,
      onlyIfProfileId: "openai-codex:default",
    });
    expect(result.provisioned).toBe(true);
    const data = JSON.parse(fs.readFileSync(path.join(h, ".codex", "auth.json"), "utf8"));
    expect(data.tokens.access_token).toBe("account-a-access");
    expect(data.tokens.refresh_token).toBe("");
  });
});

describe("hasCanonicalCliCredentialFile", () => {
  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "accepts structurally valid Claude and Codex native credential files",
    async () => {
      const h = home();
      const store: AuthProfileStore = {
        version: 1,
        profiles: {
          "anthropic:default": {
            type: "oauth",
            provider: "anthropic",
            access: "claude-access",
            refresh: "claude-refresh",
            expires: Date.now() + 3_600_000,
          },
          "openai-codex:default": {
            type: "oauth",
            provider: "openai-codex",
            access: "codex-access",
            refresh: "codex-refresh",
            expires: Date.now() + 3_600_000,
          },
        },
      };
      expect((await provisionClaudeCliFromCanonical({ store, homeDir: h })).provisioned).toBe(true);
      expect((await provisionCliFromCanonical("codex", { store, homeDir: h })).provisioned).toBe(true);

      expect(hasCanonicalCliCredentialFile("claude", { homeDir: h })).toBe(true);
      expect(hasCanonicalCliCredentialFile("codex", { homeDir: h })).toBe(true);
    },
  );

  it("rejects missing or malformed native credential files", () => {
    const h = home();
    expect(hasCanonicalCliCredentialFile("claude", { homeDir: h })).toBe(false);
    expect(hasCanonicalCliCredentialFile("codex", { homeDir: h })).toBe(false);

    fs.mkdirSync(path.join(h, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(h, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(h, ".claude", ".credentials.json"), "{}\n");
    fs.writeFileSync(path.join(h, ".codex", "auth.json"), "{}\n");

    expect(hasCanonicalCliCredentialFile("claude", { homeDir: h })).toBe(false);
    expect(hasCanonicalCliCredentialFile("codex", { homeDir: h })).toBe(false);
  });
});
