import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";

vi.mock("../plugins/web-search-providers.js", () => ({
  resolveBundledPluginWebSearchProviders: () => [],
}));
vi.mock("../plugins/web-search-providers.runtime.js", () => ({
  resolvePluginWebSearchProviders: () => [],
}));
const asked: unknown[] = [];
vi.mock("./vault-resolution.js", () => ({
  createVaultResolverForSecretPath: () => async (ref: unknown) => {
    asked.push(ref);
    return "resolved-from-vault"; // secret-scan-ok: synthetic value
  },
  vaultConsumerForSecretPath: (path: string) => `test:${path}`,
}));

import { clearSecretsRuntimeSnapshot, prepareSecretsRuntimeSnapshot } from "./runtime.js";

const asConfig = (value: unknown): PlayerOneConfig => value as PlayerOneConfig;

describe("prepareSecretsRuntimeSnapshot - a vault ref an older build wrote", () => {
  afterEach(() => {
    clearSecretsRuntimeSnapshot();
    asked.length = 0;
  });

  it.each(["easy", "openclaw"])('resolves provider "%s" from the vault as this build\'s ref', async (provider) => {
    const snapshot = await prepareSecretsRuntimeSnapshot({
      config: asConfig({
        cron: { webhookToken: { source: "vault", provider, id: "item-1" } }, // secret-scan-ok: synthetic VaultRef
      }),
      agentDirs: [],
      loadAuthStore: () => ({ version: 1, profiles: {} }),
    });

    expect(snapshot.warnings).toEqual([]);
    expect(snapshot.config.cron?.webhookToken).toBe("resolved-from-vault");
    expect(asked).toEqual([{ source: "vault", provider: "player-one", id: "item-1" }]);
  });
});
