/**
 * The mask's value set: the vault's maskable values, plaintext credentials and
 * synced CLI OAuth tokens from `auth-profiles.json`, and the gateway's own
 * credential environment, nothing short, rebuilt only when stores change,
 * and remaining sets alone (never a failed tool call) when one store is away.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MIN_MASKABLE_SECRET_LENGTH } from "../../vault/maskable-values.js";
import { recheckAuthSingleStoreEnabled } from "../auth-profiles/paths.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { extractAuthProfileSecrets } from "./auth-profiles.runtime.js";
import { type MaskSecretsVault, maskableSecrets, resetMaskableSecretsForTests, vaultAnswered } from "./secrets.js";

const stored = (label: string) => `sample-${label}-${"q7Lm".repeat(4)}`;

function fakeVault(items: Array<{ name: string; values: string[] }>) {
  const vault = {
    generation: 1,
    listMaskableSecrets: vi.fn(async () => items),
  };
  return vault satisfies MaskSecretsVault;
}

describe("maskableSecrets", () => {
  beforeEach(() => {
    resetMaskableSecretsForTests();
  });

  it("joins the vault's values and the gateway's credential environment, longest first", async () => {
    const vault = fakeVault([{ name: "Stripe key", values: [stored("stripe")] }]);
    const entries = await maskableSecrets({
      loadVault: async () => vault,
      authProfiles: () => [],
      env: () => [{ name: "OPENAI_API_KEY", value: `${stored("openai")}-longer` }],
    });
    expect(entries.map((entry) => entry.name)).toEqual(["OPENAI_API_KEY", "Stripe key"]);
  });

  it("also matches a value as JSON writes it, so a key with newlines is caught in a JSON result", async () => {
    const pem = `${stored("line-one")}\n${stored("line-two")}`;
    const entries = await maskableSecrets({
      loadVault: async () => fakeVault([{ name: "Deploy key", values: [pem] }]),
      authProfiles: () => [],
      env: () => [],
    });
    const windows = pem.replace("\n", "\r\n");
    const inJson = (value: string) => JSON.stringify(value).slice(1, -1);
    // And with the line end a terminal or a Windows computer prints.
    expect(entries.map((entry) => entry.value).toSorted()).toEqual(
      [pem, inJson(pem), windows, inJson(windows)].toSorted(),
    );
    expect(entries.every((entry) => entry.name === "Deploy key")).toBe(true);
  });

  it("finds a value stored with Windows line ends where the output has plain ones", async () => {
    const lines = ["first line of a sample", "second line of a sample"];
    const entries = await maskableSecrets({
      loadVault: async () => fakeVault([{ name: "Deploy key", values: [lines.join("\r\n")] }]),
      authProfiles: () => [],
      env: () => [],
    });
    expect(entries.map((entry) => entry.value)).toContain(lines.join("\n"));
  });

  it("does not hold a tool call for a slow vault: the environment goes on while the rebuild lands", async () => {
    vi.useFakeTimers();
    try {
      let release: (items: Array<{ name: string; values: string[] }>) => void = () => {};
      const vault = {
        generation: 1,
        listMaskableSecrets: () =>
          new Promise<Array<{ name: string; values: string[] }>>((resolve) => {
            release = resolve;
          }),
      };
      const deps = {
        loadVault: async () => vault,
        authProfiles: () => [],
        env: () => [{ name: "GATEWAY_TOKEN", value: stored("gateway") }],
      };
      const first = maskableSecrets(deps);
      await vi.advanceTimersByTimeAsync(2_001);
      expect((await first).map((entry) => entry.name)).toEqual(["GATEWAY_TOKEN"]);
      release([{ name: "Stripe key", values: [stored("stripe")] }]);
      await vi.advanceTimersByTimeAsync(0);
      expect((await maskableSecrets(deps)).map((entry) => entry.name)).toEqual(["GATEWAY_TOKEN", "Stripe key"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says whether the vault has answered: not before it has, and not after it failed", async () => {
    const base = { authProfiles: () => [], env: () => [] };
    await maskableSecrets({ ...base, loadVault: async () => undefined });
    expect(vaultAnswered()).toBe(false);
    await maskableSecrets({ ...base, loadVault: async () => fakeVault([]) });
    expect(vaultAnswered()).toBe(true);
    await maskableSecrets({ ...base, loadVault: async () => Promise.reject(new Error("closed")) });
    expect(vaultAnswered()).toBe(false);
  });

  it("says no while a newer list is on its way, and yes once it is there", async () => {
    vi.useFakeTimers();
    try {
      const base = { authProfiles: () => [], env: () => [] };
      await maskableSecrets({ ...base, loadVault: async () => fakeVault([]) });
      let release: (items: Array<{ name: string; values: string[] }>) => void = () => {};
      const newer = {
        generation: 99,
        listMaskableSecrets: () =>
          new Promise<Array<{ name: string; values: string[] }>>((resolve) => {
            release = resolve;
          }),
      };
      const waited = maskableSecrets({ ...base, loadVault: async () => newer as MaskSecretsVault });
      await vi.advanceTimersByTimeAsync(2_001);
      await waited;
      expect(vaultAnswered()).toBe(false);
      release([]);
      await vi.advanceTimersByTimeAsync(0);
      expect(vaultAnswered()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("masks the environment alone while nothing has opened the vault, and never opens it", async () => {
    const loadVault = vi.fn(async () => undefined);
    const deps = {
      loadVault,
      authProfiles: () => [],
      env: () => [{ name: "GATEWAY_TOKEN", value: stored("gateway") }],
    };
    expect((await maskableSecrets(deps)).map((entry) => entry.name)).toEqual(["GATEWAY_TOKEN"]);
    expect((await maskableSecrets(deps)).map((entry) => entry.name)).toEqual(["GATEWAY_TOKEN"]);
    expect(loadVault).toHaveBeenCalledTimes(2);
  });

  it("drops an environment value shorter than the minimum", async () => {
    const entries = await maskableSecrets({
      loadVault: async () => fakeVault([]),
      authProfiles: () => [],
      env: () => [{ name: "SHORT_TOKEN", value: "z".repeat(MIN_MASKABLE_SECRET_LENGTH - 1) }],
    });
    expect(entries).toEqual([]);
  });

  it("reads the vault once and again only when its generation moves", async () => {
    const vault = fakeVault([{ name: "Stripe key", values: [stored("stripe")] }]);
    const deps = { loadVault: async () => vault, authProfiles: () => [], env: () => [], now: () => 1_000 };
    await maskableSecrets(deps);
    await maskableSecrets(deps);
    expect(vault.listMaskableSecrets).toHaveBeenCalledTimes(1);
    vault.generation = 2;
    await maskableSecrets(deps);
    expect(vault.listMaskableSecrets).toHaveBeenCalledTimes(2);
  });

  it("masks the environment alone when the vault is locked, and tries the vault again a minute later", async () => {
    let now = 1_000;
    const loadVault = vi.fn(async (): Promise<MaskSecretsVault> => {
      throw new Error("Vault is locked: key unavailable");
    });
    const deps = {
      loadVault,
      authProfiles: () => [],
      env: () => [{ name: "GATEWAY_TOKEN", value: stored("gateway") }],
      now: () => now,
    };
    expect((await maskableSecrets(deps)).map((entry) => entry.name)).toEqual(["GATEWAY_TOKEN"]);
    await maskableSecrets(deps);
    expect(loadVault).toHaveBeenCalledTimes(1);
    now += 60_000;
    await maskableSecrets(deps);
    expect(loadVault).toHaveBeenCalledTimes(2);
  });

  it("includes legacy plaintext auth-profile keys and OAuth tokens even when the vault is away", async () => {
    const apiKey = stored("legacy-api");
    const oauthAccess = stored("cli-oauth-access");
    const entries = await maskableSecrets({
      loadVault: async () => undefined,
      authProfiles: () => [
        { name: "auth-profile:openai:legacy", value: apiKey },
        { name: "auth-profile:openai-codex:default", value: oauthAccess },
      ],
      env: () => [{ name: "GATEWAY_TOKEN", value: stored("gateway") }],
    });
    expect(entries.map((entry) => entry.value)).toContain(apiKey);
    expect(entries.map((entry) => entry.value)).toContain(oauthAccess);
  });
});

describe("extractAuthProfileSecrets", () => {
  it("extracts plaintext api_key, token, and oauth credentials while skipping metadata, machine profiles, and short strings", () => {
    const legacyKey = stored("legacy-key");
    const staticToken = stored("static-tok");
    const accessVal = stored("oauth-access");
    const refreshVal = stored("oauth-refresh");
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai:legacy": {
          type: "api_key",
          provider: "openai",
          key: legacyKey,
          email: "operator@example.com",
          metadata: { note: stored("non-secret-meta") },
        },
        "github:pat": {
          type: "token",
          provider: "github",
          token: staticToken,
        },
        "openai-codex:default": {
          type: "oauth",
          provider: "openai-codex",
          access: accessVal,
          refresh: refreshVal,
          expires: Date.now() + 3_600_000,
          clientId: stored("client-id"),
          email: "dev@example.com",
        },
        "short:key": {
          type: "api_key",
          provider: "custom",
          key: "x".repeat(MIN_MASKABLE_SECRET_LENGTH - 1),
        },
        "google-antigravity:node-1": {
          type: "machine",
          provider: "google-antigravity",
          nodeId: "node-1",
          status: "signed-in",
          statusAt: Date.now(),
        },
      },
    };

    const extracted = extractAuthProfileSecrets(store);
    expect(extracted).toEqual([
      { name: "auth-profile:openai:legacy", value: legacyKey },
      { name: "auth-profile:github:pat", value: staticToken },
      { name: "auth-profile:openai-codex:default", value: accessVal },
      { name: "auth-profile:openai-codex:default", value: refreshVal },
    ]);
  });
});

describe("maskableSecrets default auth-profile store integration", () => {
  const prevEnv: Record<string, string | undefined> = {};
  let tmpDir: string;

  beforeEach(() => {
    resetMaskableSecretsForTests();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mask-auth-profiles-"));
    for (const key of ["HOME", "PLAYER_ONE_CONFIG_HOME", "PLAYER_ONE_STATE_DIR", "CODEX_HOME"]) {
      prevEnv[key] = process.env[key];
    }
    process.env.HOME = tmpDir;
    process.env.PLAYER_ONE_CONFIG_HOME = path.join(tmpDir, ".1p");
    process.env.PLAYER_ONE_STATE_DIR = path.join(tmpDir, "state");
    process.env.CODEX_HOME = path.join(tmpDir, ".codex");
    recheckAuthSingleStoreEnabled();
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    recheckAuthSingleStoreEnabled();
    resetMaskableSecretsForTests();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("reads plaintext keys and OAuth tokens from auth-profiles.json on disk via the default loader", async () => {
    const legacyKey = stored("disk-api-key");
    const cliAccess = stored("disk-oauth-access");
    const cliRefresh = stored("disk-oauth-refresh");
    const authDir = path.join(tmpDir, ".1p", "agents", "default", "agent");
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(
      path.join(authDir, "auth-profiles.json"),
      JSON.stringify({
        version: 1,
        profiles: {
          "anthropic:legacy": {
            type: "api_key",
            provider: "anthropic",
            key: legacyKey,
          },
          "openai-codex:default": {
            type: "oauth",
            provider: "openai-codex",
            access: cliAccess,
            refresh: cliRefresh,
            expires: Date.now() + 3_600_000,
          },
        },
      }),
    );

    const entries = await maskableSecrets({
      loadVault: async () => undefined,
      env: () => [],
      now: () => 50_000,
    });
    expect(entries.map((entry) => entry.value)).toEqual(expect.arrayContaining([legacyKey, cliAccess, cliRefresh]));
  });
});
