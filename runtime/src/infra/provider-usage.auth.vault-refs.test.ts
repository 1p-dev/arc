import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeAuthProfileStoreSnapshots } from "../agents/auth-profiles.js";
import type { ModelProviderConfig } from "../config/types.models.js";
import { StaticVaultKeyProvider } from "../vault/key-provider.js";
import { storeProviderVaultCredential } from "../vault/provider-credentials.js";
import { closeVaultRuntimeForTests, getVaultService, setVaultRuntimeOptionsForTests } from "../vault/runtime.js";
import type { VaultAuthorizationContext } from "../vault/types.js";

process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

const resolveProviderUsageAuthWithPluginMock = vi.fn();

vi.mock("../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/provider-runtime.js")>()),
  resolveProviderUsageAuthWithPlugin: resolveProviderUsageAuthWithPluginMock,
}));

const operator: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "usage-auth-test",
  operator: true,
  consumer: "usage-auth-test",
  purpose: "test provider usage auth",
};

describe("provider usage auth native vault refs", () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "provider-usage-vault-ref-"));
    setVaultRuntimeOptionsForTests({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 29) },
        protection: "memory",
      }),
      env: {},
    });
    clearRuntimeAuthProfileStoreSnapshots();
    resolveProviderUsageAuthWithPluginMock.mockReset();
    resolveProviderUsageAuthWithPluginMock.mockImplementation(async (params: unknown) => {
      const request = params as {
        provider: string;
        context: {
          resolveApiKey?: (options: { providerIds: string[] }) => Promise<string | undefined>;
          resolveApiKeyFromConfigAndStore: (options: { providerIds: string[] }) => string | undefined;
        };
      };
      const providerIds = request.provider === "kimi" ? ["kimi", "kimi-code", "kimi-coding"] : ["moonshot"];
      const token = request.context.resolveApiKey // secret-scan-ok: resolver call, no literal
        ? await request.context.resolveApiKey({ providerIds })
        : request.context.resolveApiKeyFromConfigAndStore({ providerIds }); // secret-scan-ok: a call, no key
      return token ? { token } : null;
    });
  });

  afterEach(async () => {
    closeVaultRuntimeForTests();
    clearRuntimeAuthProfileStoreSnapshots();
    await fs.rm(root, { recursive: true, force: true });
  });

  it.each([
    ["kimi", "environment", "vault-kimi-code-key", "KIMI_API_KEY"],
    ["kimi", "config", "vault-kimi-code-key", "KIMI_API_KEY"],
    ["moonshot", "environment", "vault-kimi-api-key", "MOONSHOT_API_KEY"],
    ["moonshot", "config", "vault-kimi-api-key", "MOONSHOT_API_KEY"],
  ] as const)(
    "prefers a secure vault-backed %s profile over stale %s auth",
    async (provider, staleSource, key, envName) => {
      const service = await getVaultService();
      const stored = await storeProviderVaultCredential(
        { provider, label: "default", value: key },
        { service, context: operator },
      );
      const agentDir = path.join(root, "agents", "main", "agent");
      await fs.mkdir(agentDir, { recursive: true });
      await fs.writeFile(
        path.join(agentDir, "auth-profiles.json"),
        `${JSON.stringify(
          {
            version: 1,
            profiles: {
              [`${provider}:default`]: {
                type: "api_key",
                provider,
                keyRef: stored.ref,
                metadata: {
                  vaultCutover: "player-one-vault-v1",
                  vaultCutoverMode: "secure",
                  vaultManaged: "auth-profile-write-v1",
                },
              },
            },
          },
          null,
          2,
        )}\n`,
        "utf8",
      );

      const { resolveProviderAuths } = await import("./provider-usage.auth.js");
      const env: NodeJS.ProcessEnv = {
        HOME: root,
        PLAYER_ONE_STATE_DIR: root,
        KIMI_API_KEY: undefined,
        KIMICODE_API_KEY: undefined,
        MOONSHOT_API_KEY: undefined,
      };
      if (staleSource === "environment") {
        env[envName] = `stale-${provider}-environment-key`;
      }
      await expect(
        resolveProviderAuths({
          providers: [provider],
          agentDir,
          config: {
            models: {
              providers: {
                // An entry as an older build wrote it, with its retired key.
                [provider]: {
                  apiKey: staleSource === "config" ? `stale-${provider}-config-key` : undefined,
                  baseUrl: provider === "kimi" ? "https://api.kimi.com/coding/" : "https://api.moonshot.ai/v1",
                  models: [],
                } as ModelProviderConfig,
              },
            },
          },
          env,
        }),
      ).resolves.toEqual([{ provider, token: key, profileId: `${provider}:default`, credentialType: "api_key" }]);
      expect(resolveProviderUsageAuthWithPluginMock).toHaveBeenCalledTimes(1);
    },
  );

  // The control (plan one-provider-connection, phase 7): with no connection,
  // the stale environment and config keys alone read no usage at all.
  it.each([
    ["kimi", "KIMI_API_KEY"],
    ["moonshot", "MOONSHOT_API_KEY"],
  ] as const)(
    "takes no %s key from the environment or the config when it has no connection",
    async (provider, envName) => {
      const agentDir = path.join(root, "agents", "main", "agent");
      await fs.mkdir(agentDir, { recursive: true });
      await fs.writeFile(
        path.join(agentDir, "auth-profiles.json"),
        `${JSON.stringify({ version: 1, profiles: {} })}\n`,
      );

      const staleConfigKey = `stale-${provider}-config-key`; // secret-scan-ok: inert fixture
      const { resolveProviderAuths } = await import("./provider-usage.auth.js");
      await expect(
        resolveProviderAuths({
          providers: [provider],
          agentDir,
          config: {
            models: {
              providers: {
                [provider]: {
                  apiKey: staleConfigKey, // secret-scan-ok: inert fixture
                  baseUrl: provider === "kimi" ? "https://api.kimi.com/coding/" : "https://api.moonshot.ai/v1",
                  models: [],
                } as ModelProviderConfig,
              },
            },
          },
          env: { HOME: root, PLAYER_ONE_STATE_DIR: root, [envName]: `stale-${provider}-environment-key` },
        }),
      ).resolves.toEqual([]);
      expect(resolveProviderUsageAuthWithPluginMock).not.toHaveBeenCalled();
    },
  );
});
