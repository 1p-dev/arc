import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles.js";
import type { PlayerOneConfig } from "../config/config.js";

vi.mock("../plugins/web-search-providers.js", () => ({
  resolveBundledPluginWebSearchProviders: () => [],
}));
vi.mock("../plugins/web-search-providers.runtime.js", () => ({
  resolvePluginWebSearchProviders: () => [],
}));
vi.mock("./vault-resolution.js", () => ({
  createVaultResolverForSecretPath: () => async () => {
    throw new Error("synthetic vault item is unavailable");
  },
  vaultConsumerForSecretPath: (path: string) => `test:${path}`,
}));

import { clearSecretsRuntimeSnapshot, prepareSecretsRuntimeSnapshot } from "./runtime.js";

const asConfig = (value: unknown): PlayerOneConfig => value as PlayerOneConfig;
const missingVaultRef = {
  source: "vault",
  provider: "player-one",
  id: "missing-native-vault-item",
} as const;

describe("prepareSecretsRuntimeSnapshot - unavailable native vault items", () => {
  afterEach(() => {
    clearSecretsRuntimeSnapshot();
  });

  it("disables only the affected config surface and auth profile", async () => {
    const authStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "groq:stale": {
          type: "api_key",
          provider: "groq",
          key: "must-not-be-used", // secret-scan-ok: synthetic fixture
          keyRef: missingVaultRef,
        },
      },
      order: { groq: ["groq:stale"] },
      lastGood: { groq: "groq:stale" },
    };

    const snapshot = await prepareSecretsRuntimeSnapshot({
      config: asConfig({
        cron: { webhookToken: missingVaultRef }, // secret-scan-ok: synthetic native VaultRef fixture
      }),
      agentDirs: ["/tmp/native-vault-stale-profile", "/tmp/native-vault-stale-profile-second"],
      loadAuthStore: () => authStore,
    });

    expect(snapshot.config.cron?.webhookToken).toBeUndefined();
    for (const { store } of snapshot.authStores) {
      expect(store.profiles["groq:stale"]).toBeUndefined();
      expect(store.order).toBeUndefined();
      expect(store.lastGood).toBeUndefined();
    }
    expect(snapshot.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "NATIVE_VAULT_REF_UNRESOLVED_DISABLED",
          path: "cron.webhookToken",
        }),
        expect.objectContaining({
          code: "NATIVE_VAULT_REF_UNRESOLVED_DISABLED",
          path: "auth-profiles.groq:stale.key",
        }),
      ]),
    );
    expect(snapshot.warnings.filter((warning) => warning.code === "NATIVE_VAULT_REF_UNRESOLVED_DISABLED")).toHaveLength(
      2,
    );
  });
});
