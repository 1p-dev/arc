import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SecretRef } from "../../config/types.secrets.js";
import { collectAuthStoreAssignments } from "../../secrets/runtime-auth-collectors.js";
import { createResolverContext } from "../../secrets/runtime-shared.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  type VirtualAccountAdapter,
} from "../providers/virtual-account-adapter.js";
import { resolveApiKeyForProfile, secretProviderForProfile } from "./oauth.js";
import type { AuthProfileStore, VirtualAccountCredential } from "./types.js";

const ROUTER_VAULT_REF: SecretRef = {
  source: "vault",
  provider: "player-one",
  id: "vault-cliproxy-client-key",
};

const DIRECT_VAULT_REF: SecretRef = {
  source: "vault",
  provider: "player-one",
  id: "vault-anthropic-direct-key",
};

const ROUTER_KEY_VALUE = "router-client-test-value"; // secret-scan-ok
const DIRECT_KEY_VALUE = "direct-anthropic-test-value"; // secret-scan-ok

const vaultCalls: Array<{ principalId: string; ref: SecretRef }> = [];

vi.mock("../../vault/runtime.js", () => ({
  createVaultSecretRefResolver: (ctx: { principalId: string }) => {
    return async (ref: SecretRef): Promise<string> => {
      vaultCalls.push({ principalId: ctx.principalId, ref });
      if (ref.id === ROUTER_VAULT_REF.id) {
        if (ctx.principalId !== "provider:cliproxy") {
          throw new Error(`Vault access denied for ${ctx.principalId} on ${ref.id}`);
        }
        return ROUTER_KEY_VALUE;
      }
      if (ref.id === DIRECT_VAULT_REF.id) {
        if (ctx.principalId !== "provider:anthropic") {
          throw new Error(`Vault access denied for ${ctx.principalId} on ${ref.id}`);
        }
        return DIRECT_KEY_VALUE;
      }
      throw new Error(`Unexpected vault ref ${ref.id}`);
    };
  },
}));

/** Exact credential shape produced by `migrate-virtual-accounts.ts` and `adapter-sync.ts`. */
function makeMigratedStore(): AuthProfileStore {
  const virtualProfile: VirtualAccountCredential = {
    type: "api_key",
    provider: "google-antigravity",
    keyRef: { ...ROUTER_VAULT_REF },
    accountKind: "subscription",
    servedModels: ["gemini-4-neon-high"],
    servedKinds: ["chat"],
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix: "a2",
      ref: "antigravity-d1.json",
      label: "CLIProxyAPI",
    },
  };
  return {
    version: 1,
    profiles: {
      "cliproxy:default": {
        type: "api_key",
        provider: "cliproxy",
        keyRef: { ...ROUTER_VAULT_REF },
      },
      "google-antigravity:via:cliproxy:a2": virtualProfile,
      "anthropic:default": {
        type: "api_key",
        provider: "anthropic",
        keyRef: { ...DIRECT_VAULT_REF },
      },
    },
  };
}

function stubCliProxyAdapter(): VirtualAccountAdapter {
  return {
    id: "cliproxy",
    listAccounts: async () => [],
    nameAccounts: async () => ({ ok: true, results: [] }),
    prepareRequest: () => null,
    fetchAccountUsage: async () => ({ provider: "cliproxy", displayName: "CLIProxyAPI", windows: [] }),
    classifyError: () => ({
      kind: "upstream_error",
      retryable: false,
      reason: "test",
      trace: { connectionProfileId: "cliproxy:default", status: 500 },
    }),
    connectionHealth: () => ({ healthy: true }),
  };
}

describe("via-account secret provider lookup (roll 69 regression)", () => {
  afterEach(() => {
    clearVirtualAccountAdaptersForTests();
    vaultCalls.length = 0;
  });

  it("resolves a migrated via api_key profile under the parent connection's provider, not the upstream service", async () => {
    registerVirtualAccountAdapter(stubCliProxyAdapter());
    const store = makeMigratedStore();
    const cfg = {} as PlayerOneConfig;

    const resolved = await resolveApiKeyForProfile({
      cfg,
      store,
      profileId: "google-antigravity:via:cliproxy:a2",
    });

    expect(resolved).toEqual({
      apiKey: ROUTER_KEY_VALUE,
      provider: "google-antigravity",
    });
    expect(vaultCalls).toEqual([{ principalId: "provider:cliproxy", ref: ROUTER_VAULT_REF }]);
  });

  it("resolves a via token profile under the parent connection's provider", async () => {
    registerVirtualAccountAdapter(stubCliProxyAdapter());
    const store = makeMigratedStore();
    store.profiles["openai-codex:via:cliproxy:a6"] = {
      type: "token",
      provider: "openai-codex",
      tokenRef: { ...ROUTER_VAULT_REF },
      expires: Date.now() + 3_600_000,
      // Runtime stores can carry `via` on token credentials too; `secretProviderForProfile` covers both branches.
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a6",
        ref: "codex-1.json",
        label: "CLIProxyAPI",
      },
    } as AuthProfileStore["profiles"][string];

    const resolved = await resolveApiKeyForProfile({
      cfg: {} as PlayerOneConfig,
      store,
      profileId: "openai-codex:via:cliproxy:a6",
    });

    expect(resolved).toEqual({
      apiKey: ROUTER_KEY_VALUE,
      provider: "openai-codex",
    });
    expect(vaultCalls).toEqual([{ principalId: "provider:cliproxy", ref: ROUTER_VAULT_REF }]);
  });

  it("keeps a direct profile on its own provider and never resolves the router key for it", async () => {
    const store = makeMigratedStore();

    const direct = await resolveApiKeyForProfile({
      cfg: {} as PlayerOneConfig,
      store,
      profileId: "anthropic:default",
    });
    expect(direct).toEqual({
      apiKey: DIRECT_KEY_VALUE,
      provider: "anthropic",
    });
    expect(vaultCalls).toEqual([{ principalId: "provider:anthropic", ref: DIRECT_VAULT_REF }]);

    // Even if a direct profile pointed at the router's keyRef, Vault must still ask as provider:anthropic and deny it.
    vaultCalls.length = 0;
    store.profiles["anthropic:wrong-ref"] = {
      type: "api_key",
      provider: "anthropic",
      keyRef: { ...ROUTER_VAULT_REF },
    };
    const denied = await resolveApiKeyForProfile({
      cfg: {} as PlayerOneConfig,
      store,
      profileId: "anthropic:wrong-ref",
    });
    expect(denied).toBeNull();
    expect(vaultCalls).toEqual([{ principalId: "provider:anthropic", ref: ROUTER_VAULT_REF }]);
  });

  it("falls back cleanly when the parent connection is missing and never hands the router key to a direct profile", async () => {
    registerVirtualAccountAdapter(stubCliProxyAdapter());
    const store = makeMigratedStore();
    delete store.profiles["cliproxy:default"];

    expect(secretProviderForProfile(store, store.profiles["google-antigravity:via:cliproxy:a2"])).toBe("cliproxy");
    expect(secretProviderForProfile(store, store.profiles["anthropic:default"])).toBe("anthropic");

    const resolvedVia = await resolveApiKeyForProfile({
      cfg: {} as PlayerOneConfig,
      store,
      profileId: "google-antigravity:via:cliproxy:a2",
    });
    expect(resolvedVia).toEqual({
      apiKey: ROUTER_KEY_VALUE,
      provider: "google-antigravity",
    });

    vaultCalls.length = 0;
    const resolvedDirect = await resolveApiKeyForProfile({
      cfg: {} as PlayerOneConfig,
      store,
      profileId: "anthropic:default",
    });
    expect(resolvedDirect).toEqual({
      apiKey: DIRECT_KEY_VALUE,
      provider: "anthropic",
    });
    expect(vaultCalls).toEqual([{ principalId: "provider:anthropic", ref: DIRECT_VAULT_REF }]);
  });

  it("uses secretProviderForProfile in runtime-auth-collectors for both api_key and token via profiles", () => {
    const store = makeMigratedStore();
    store.profiles["openai-codex:via:cliproxy:a6"] = {
      type: "token",
      provider: "openai-codex",
      tokenRef: { ...ROUTER_VAULT_REF },
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a6",
        ref: "codex-1.json",
        label: "CLIProxyAPI",
      },
    } as AuthProfileStore["profiles"][string];

    const context = createResolverContext({ sourceConfig: {} as PlayerOneConfig, env: {} });
    collectAuthStoreAssignments({ store, context, agentDir: "/tmp/agent" });

    const consumersByPath = new Map(context.assignments.map((a) => [a.warningPath, a.vaultConsumer]));
    expect(consumersByPath.get("auth-profiles.cliproxy:default.key")).toBe("provider:cliproxy");
    expect(consumersByPath.get("auth-profiles.google-antigravity:via:cliproxy:a2.key")).toBe("provider:cliproxy");
    expect(consumersByPath.get("auth-profiles.openai-codex:via:cliproxy:a6.token")).toBe("provider:cliproxy");
    expect(consumersByPath.get("auth-profiles.anthropic:default.key")).toBe("provider:anthropic");
  });
});
