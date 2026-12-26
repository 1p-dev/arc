import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import openaiCodexPlugin from "../../extensions/openai-codex/index.js";
import openaiPlugin from "../../extensions/openai/index.js";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";

// Bundled plugins through vitest's own import, not the plugin loader: the
// loader would jiti-transpile the runtime's source graph behind them, 40-120 s
// on a busy runner (test/helpers/bundled-provider-plugins.ts).
vi.mock("../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([openaiPlugin, openaiCodexPlugin]);

const previousEnv = {
  PLAYER_ONE_AUTH_SINGLE_STORE: process.env.PLAYER_ONE_AUTH_SINGLE_STORE,
  PLAYER_ONE_AGENT_DIR: process.env.PLAYER_ONE_AGENT_DIR,
  PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
  CODEX_HOME: process.env.CODEX_HOME,
};
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

const { provisionCliFromCanonical } = await import("./claude-cli-provision.js");
const { readCodexCliCredentialsCached, resetCliCredentialCachesForTest } = await import("./cli-credentials.js");
const { refreshOAuthProfileWithLock } = await import("./auth-profiles/profiles.js");
const { loadAuthProfileStore } = await import("./auth-profiles/store.js");
const { flushModelProviderCaches } = await import("./model-provider-cache.js");

describe("Codex refresh projection", () => {
  let root: string;
  let agentDir: string;
  let homeDir: string;
  let authPath: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-codex-refresh-projection-"));
    agentDir = path.join(root, "agent");
    homeDir = path.join(root, "home");
    authPath = path.join(agentDir, "auth-profiles.json");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    process.env.PLAYER_ONE_AGENT_DIR = agentDir;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.CODEX_HOME = path.join(homeDir, ".codex");
    resetCliCredentialCachesForTest();
  });

  afterEach(() => {
    resetCliCredentialCachesForTest();
    fs.rmSync(root, { recursive: true, force: true });
  });

  afterAll(() => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  function projectedTokens(): unknown {
    return JSON.parse(fs.readFileSync(path.join(homeDir, ".codex", "auth.json"), "utf8")).tokens;
  }

  it("keeps the rotated canonical token after an old CLI cache, projection, and flush", async () => {
    const profileId = "openai-codex:default";
    fs.writeFileSync(
      authPath,
      `${JSON.stringify({
        version: 1,
        profiles: {
          [profileId]: {
            type: "oauth",
            provider: "openai-codex",
            access: "old-access",
            refresh: "old-refresh",
            expires: Date.now() + 30 * 60_000,
            accountId: "account-a",
          },
        },
      })}\n`,
      "utf8",
    );
    expect(
      (
        await provisionCliFromCanonical("codex", {
          store: loadAuthProfileStore({ mode: "canonical-no-external-sync" }),
          homeDir,
          onlyIfProfileId: profileId,
        })
      ).provisioned,
    ).toBe(true);
    // The projected file carries no refresh token, so it is never read back as a login of the CLI's own.
    expect(readCodexCliCredentialsCached({ ttlMs: 15 * 60_000 })).toBeNull();
    expect(projectedTokens()).toMatchObject({ access_token: "old-access", refresh_token: "" });

    const refreshed = await refreshOAuthProfileWithLock({
      profileId,
      provider: "openai-codex",
      agentDir,
      exchange: async () => ({
        access: "fresh-access",
        refresh: "fresh-refresh",
        expires: Date.now() + 2 * 60 * 60_000,
      }),
    });
    expect(refreshed.status).toBe("updated");
    if (refreshed.status !== "updated") {
      return;
    }

    expect(
      (
        await provisionCliFromCanonical("codex", {
          store: refreshed.store,
          homeDir,
          onlyIfProfileId: profileId,
        })
      ).provisioned,
    ).toBe(true);
    expect(readCodexCliCredentialsCached({ ttlMs: 15 * 60_000 })).toBeNull();
    expect(projectedTokens()).toMatchObject({ access_token: "fresh-access", refresh_token: "" });

    flushModelProviderCaches();
    expect(loadAuthProfileStore().profiles[profileId]).toMatchObject({
      access: "fresh-access",
      refresh: "fresh-refresh",
    });
  });
});
