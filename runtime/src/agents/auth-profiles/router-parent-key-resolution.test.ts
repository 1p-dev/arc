import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SecretRef } from "../../config/types.secrets.js";
import { collectAuthStoreAssignments } from "../../secrets/runtime-auth-collectors.js";
import { createResolverContext } from "../../secrets/runtime-shared.js";
import { resolveOutboundTransport } from "../providers/outbound-transport.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  type VirtualAccountAdapter,
} from "../providers/virtual-account-adapter.js";
import { log } from "./constants.js";
import { apiKeySourceForProfile, resetMissingRouterParentLogForTests, resolveApiKeyForProfile } from "./oauth.js";
import { upsertAuthProfileWithLock } from "./profiles.js";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } from "./store.js";
import type { AuthProfileStore, VirtualAccountCredential } from "./types.js";

const OLD_ROUTER_REF: SecretRef = { source: "vault", provider: "player-one", id: "vault-cliproxy-old" };
const NEW_ROUTER_REF: SecretRef = { source: "vault", provider: "player-one", id: "vault-cliproxy-new" };
const OTHER_ROUTER_REF: SecretRef = { source: "vault", provider: "player-one", id: "vault-cliproxy-other" };
const DIRECT_REF: SecretRef = { source: "vault", provider: "player-one", id: "vault-anthropic-direct" };

const OLD_ROUTER_KEY = "cpa-test-old-router-key"; // secret-scan-ok: synthetic test fixture
const NEW_ROUTER_KEY = "cpa-test-new-router-key"; // secret-scan-ok: synthetic test fixture
const OTHER_ROUTER_KEY = "cpa-test-other-router-key"; // secret-scan-ok: synthetic test fixture
const DIRECT_KEY = "sk-ant-test-direct-key"; // secret-scan-ok: synthetic test fixture

const vaultCalls: Array<{ principalId: string; ref: SecretRef }> = [];

vi.mock("../../vault/runtime.js", () => ({
  createVaultSecretRefResolver: (ctx: { principalId: string }) => {
    return async (ref: SecretRef): Promise<string> => {
      vaultCalls.push({ principalId: ctx.principalId, ref });
      if (ref.id === OLD_ROUTER_REF.id) {
        return OLD_ROUTER_KEY;
      }
      if (ref.id === NEW_ROUTER_REF.id) {
        return NEW_ROUTER_KEY;
      }
      if (ref.id === OTHER_ROUTER_REF.id) {
        return OTHER_ROUTER_KEY;
      }
      if (ref.id === DIRECT_REF.id) {
        return DIRECT_KEY;
      }
      throw new Error(`Unexpected vault ref ${ref.id}`);
    };
  },
}));

function stubAdapter(id = "cliproxy"): VirtualAccountAdapter {
  return {
    id,
    listAccounts: async () => [],
    nameAccounts: async () => ({ ok: true, results: [] }),
    prepareRequest: () => null,
    fetchAccountUsage: async () => ({ provider: id, displayName: id, windows: [] }),
    classifyError: () => ({
      kind: "upstream_error",
      retryable: false,
      reason: "test",
      trace: { connectionProfileId: `${id}:default`, status: 500 },
    }),
    connectionHealth: () => ({ healthy: true }),
  };
}

function makeVirtual(params: {
  provider?: string;
  adapter?: string;
  connectionProfileId: string;
  prefix: string;
  keyRef: SecretRef;
}): VirtualAccountCredential {
  const adapter = params.adapter ?? "cliproxy";
  return {
    type: "api_key",
    provider: params.provider ?? "anthropic",
    keyRef: { ...params.keyRef },
    accountKind: "subscription",
    servedModels: ["claude-sonnet-5-5"],
    servedKinds: ["chat"],
    via: {
      adapter,
      connectionProfileId: params.connectionProfileId,
      prefix: params.prefix,
      ref: `${params.prefix}.json`,
      label: "CLIProxyAPI",
    },
  };
}

describe("router-derived account parent-first key resolution (T-1212)", () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    clearVirtualAccountAdaptersForTests();
    resetMissingRouterParentLogForTests();
    clearRuntimeAuthProfileStoreSnapshots();
    vaultCalls.length = 0;
    vi.restoreAllMocks();
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("heals an already-diverged on-disk store immediately on both resolveApiKeyForProfile and runtime secrets snapshot", async () => {
    registerVirtualAccountAdapter(stubAdapter("cliproxy"));
    // Simulates an install that replaced cliproxy:default before this fix: parent holds NEW_ROUTER_REF,
    // while the derived virtual account still carries its stale copied OLD_ROUTER_REF.
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": {
          type: "api_key",
          provider: "cliproxy",
          keyRef: { ...NEW_ROUTER_REF },
        },
        "anthropic:via:cliproxy:a1": makeVirtual({
          connectionProfileId: "cliproxy:default",
          prefix: "a1",
          keyRef: OLD_ROUTER_REF,
        }),
      },
    };

    const resolved = await resolveApiKeyForProfile({
      cfg: {} as PlayerOneConfig,
      store,
      profileId: "anthropic:via:cliproxy:a1",
    });
    expect(resolved?.apiKey).toBe(NEW_ROUTER_KEY);
    expect(vaultCalls).toEqual([{ principalId: "provider:cliproxy", ref: NEW_ROUTER_REF }]);

    // Runtime secrets snapshot collector also reads the parent's NEW_ROUTER_REF with no operator action.
    const snapshotStore = structuredClone(store);
    const context = createResolverContext({
      sourceConfig: {} as PlayerOneConfig,
      env: {},
    });
    collectAuthStoreAssignments({
      store: snapshotStore,
      context,
      agentDir: "/tmp/diverged-agent",
    });
    const virtualAssignment = context.assignments.find((entry) =>
      entry.path.endsWith("auth-profiles.anthropic:via:cliproxy:a1.key"),
    );
    expect(virtualAssignment?.ref).toEqual(NEW_ROUTER_REF);
    expect(virtualAssignment?.vaultConsumer).toBe("provider:cliproxy");
    // Collector also syncs the snapshot profile's keyRef to the parent's ref and applies the parent's resolved key (M5).
    expect((snapshotStore.profiles["anthropic:via:cliproxy:a1"] as { keyRef?: SecretRef }).keyRef).toEqual(
      NEW_ROUTER_REF,
    );
    virtualAssignment?.apply(NEW_ROUTER_KEY);
    expect((snapshotStore.profiles["anthropic:via:cliproxy:a1"] as { key?: string }).key).toBe(NEW_ROUTER_KEY);
  });

  it("matches strictly on the derived account's recorded parent connectionProfileId and leaves non-router profiles untouched", async () => {
    registerVirtualAccountAdapter(stubAdapter("cliproxy"));
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": {
          type: "api_key",
          provider: "cliproxy",
          keyRef: { ...NEW_ROUTER_REF },
        },
        "cliproxy:second": {
          type: "api_key",
          provider: "cliproxy",
          keyRef: { ...OTHER_ROUTER_REF },
        },
        "anthropic:via:cliproxy:a1": makeVirtual({
          connectionProfileId: "cliproxy:default",
          prefix: "a1",
          keyRef: OLD_ROUTER_REF,
        }),
        "anthropic:via:cliproxy:b1": makeVirtual({
          connectionProfileId: "cliproxy:second",
          prefix: "b1",
          keyRef: OLD_ROUTER_REF,
        }),
        "anthropic:default": {
          type: "api_key",
          provider: "anthropic",
          keyRef: { ...DIRECT_REF },
        },
      },
    };

    const viaDefault = await resolveApiKeyForProfile({
      cfg: {} as PlayerOneConfig,
      store,
      profileId: "anthropic:via:cliproxy:a1",
    });
    const viaSecond = await resolveApiKeyForProfile({
      cfg: {} as PlayerOneConfig,
      store,
      profileId: "anthropic:via:cliproxy:b1",
    });
    const direct = await resolveApiKeyForProfile({
      cfg: {} as PlayerOneConfig,
      store,
      profileId: "anthropic:default",
    });

    expect(viaDefault?.apiKey).toBe(NEW_ROUTER_KEY);
    expect(viaSecond?.apiKey).toBe(OTHER_ROUTER_KEY);
    expect(direct?.apiKey).toBe(DIRECT_KEY);
    expect(apiKeySourceForProfile(store, "anthropic:default", store.profiles["anthropic:default"])).toEqual({
      value: undefined,
      valueRef: DIRECT_REF,
      fromParent: false,
    });
  });

  it("falls back to the derived account's copied credential and logs once when its recorded parent is missing", async () => {
    registerVirtualAccountAdapter(stubAdapter("cliproxy"));
    const warnSpy = vi.spyOn(log, "warn").mockImplementation(() => {});
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        // Another cliproxy profile exists, but NOT the one recorded in via.connectionProfileId.
        "cliproxy:default": {
          type: "api_key",
          provider: "cliproxy",
          keyRef: { ...NEW_ROUTER_REF },
        },
        "anthropic:via:cliproxy:orphan": makeVirtual({
          connectionProfileId: "cliproxy:missing",
          prefix: "orphan",
          keyRef: OLD_ROUTER_REF,
        }),
      },
    };

    const first = await resolveApiKeyForProfile({
      cfg: {} as PlayerOneConfig,
      store,
      profileId: "anthropic:via:cliproxy:orphan",
    });
    const second = await resolveApiKeyForProfile({
      cfg: {} as PlayerOneConfig,
      store,
      profileId: "anthropic:via:cliproxy:orphan",
    });

    // Never fell across to cliproxy:default by provider prefix; used its own copied ref and logged once.
    expect(first?.apiKey).toBe(OLD_ROUTER_KEY);
    expect(second?.apiKey).toBe(OLD_ROUTER_KEY);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0]?.[0] ?? "")).toContain("cliproxy:missing");
  });

  it("fails closed when a virtual account's recorded parent exists but is a non-router provider (P3-1)", async () => {
    registerVirtualAccountAdapter(stubAdapter("cliproxy"));
    const warnSpy = vi.spyOn(log, "warn").mockImplementation(() => {});
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai:default": {
          type: "api_key",
          provider: "openai",
          key: "sk-openai-direct-fake-key", // secret-scan-ok: synthetic test fixture
        },
        "anthropic:via:cliproxy:tampered": makeVirtual({
          connectionProfileId: "openai:default",
          prefix: "tampered",
          keyRef: OLD_ROUTER_REF,
        }),
      },
    };

    const resolved = await resolveApiKeyForProfile({
      cfg: {} as PlayerOneConfig,
      store,
      profileId: "anthropic:via:cliproxy:tampered",
    });
    expect(resolved).toBeNull();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0]?.[0] ?? "")).toContain("non-cliproxy parent openai:default");

    const transport = resolveOutboundTransport(
      store,
      "anthropic:via:cliproxy:tampered",
      "anthropic/claude-sonnet-5-5",
      "chat",
      { baseUrl: "http://127.0.0.1:8317/v1" },
    );
    expect(transport.ok).toBe(false);
    if (!transport.ok) {
      expect(transport.reason).toBe("missing_client_token");
    }

    // Runtime secrets snapshot collector also drops the tampered virtual profile and never resolves openai:default for it.
    const snapshotStore = structuredClone(store);
    const context = createResolverContext({
      sourceConfig: {} as PlayerOneConfig,
      env: {},
    });
    collectAuthStoreAssignments({
      store: snapshotStore,
      context,
      agentDir: "/tmp/tampered-agent",
    });
    expect(snapshotStore.profiles["anthropic:via:cliproxy:tampered"]).toBeUndefined();
    expect(
      context.assignments.some((entry) => entry.path.endsWith("auth-profiles.anthropic:via:cliproxy:tampered.key")),
    ).toBe(false);
  });

  it("refuses chaining when a virtual account's recorded parent is itself another virtual account (M2)", async () => {
    registerVirtualAccountAdapter(stubAdapter("cliproxy"));
    const warnSpy = vi.spyOn(log, "warn").mockImplementation(() => {});
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:via:cliproxy:a1": makeVirtual({
          connectionProfileId: "cliproxy:default",
          prefix: "a1",
          keyRef: NEW_ROUTER_REF,
        }),
        "anthropic:via:cliproxy:chained": makeVirtual({
          connectionProfileId: "anthropic:via:cliproxy:a1",
          prefix: "chained",
          keyRef: OLD_ROUTER_REF,
        }),
      },
    };

    const resolved = await resolveApiKeyForProfile({
      cfg: {} as PlayerOneConfig,
      store,
      profileId: "anthropic:via:cliproxy:chained",
    });
    expect(resolved).toBeNull();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(
      apiKeySourceForProfile(store, "anthropic:via:cliproxy:chained", store.profiles["anthropic:via:cliproxy:chained"]),
    ).toMatchObject({ value: undefined, valueRef: undefined, fromParent: false, invalidParent: true });
  });

  it("prefers the parent connection's inline key over a stale virtual profile key in resolveOutboundTransport when clientToken is omitted (M4)", () => {
    registerVirtualAccountAdapter({
      ...stubAdapter("cliproxy"),
      prepareRequest: (conn, via, req) => ({
        baseUrl: conn.baseUrl,
        api: "anthropic-messages",
        token: conn.clientToken ?? "", // secret-scan-ok: adapter passthrough in test
        wireModelId: `${via.prefix}/${req.modelId}`,
        headers: {},
      }),
    });
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": {
          type: "api_key",
          provider: "cliproxy",
          key: NEW_ROUTER_KEY,
        },
        "anthropic:via:cliproxy:a1": {
          ...makeVirtual({
            connectionProfileId: "cliproxy:default",
            prefix: "a1",
            keyRef: OLD_ROUTER_REF,
          }),
          key: OLD_ROUTER_KEY,
        },
      },
    };

    const transport = resolveOutboundTransport(
      store,
      "anthropic:via:cliproxy:a1",
      "anthropic/claude-sonnet-5-5",
      "chat",
      { baseUrl: "http://127.0.0.1:8317/v1" },
    );
    expect(transport.ok && transport.mode === "virtual").toBe(true);
    if (transport.ok && transport.mode === "virtual") {
      expect(transport.token).toBe(NEW_ROUTER_KEY);
    }
  });

  it("propagates a parent connection's new keyRef only to derived accounts of that exact connection on upsert", async () => {
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "router-parent-sync-"));
    tmpDirs.push(agentDir);
    const prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    try {
      const initialStore: AuthProfileStore = {
        version: 1,
        profiles: {
          "cliproxy:default": {
            type: "api_key",
            provider: "cliproxy",
            keyRef: { ...OLD_ROUTER_REF },
          },
          "anthropic:via:cliproxy:a1": makeVirtual({
            connectionProfileId: "cliproxy:default",
            prefix: "a1",
            keyRef: OLD_ROUTER_REF,
          }),
          "anthropic:via:cliproxy:b1": makeVirtual({
            connectionProfileId: "cliproxy:other",
            prefix: "b1",
            keyRef: OTHER_ROUTER_REF,
          }),
          "anthropic:default": {
            type: "api_key",
            provider: "anthropic",
            keyRef: { ...DIRECT_REF },
          },
        },
      };
      fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify(initialStore), "utf8");

      const updated = await upsertAuthProfileWithLock({
        profileId: "cliproxy:default",
        credential: {
          type: "api_key",
          provider: "cliproxy",
          keyRef: { ...NEW_ROUTER_REF },
        },
        agentDir,
      });

      expect(updated).not.toBeNull();
      const reloaded = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
      expect((reloaded.profiles["cliproxy:default"] as { keyRef?: SecretRef }).keyRef).toEqual(NEW_ROUTER_REF);
      expect((reloaded.profiles["anthropic:via:cliproxy:a1"] as { keyRef?: SecretRef }).keyRef).toEqual(NEW_ROUTER_REF);
      expect((reloaded.profiles["anthropic:via:cliproxy:b1"] as { keyRef?: SecretRef }).keyRef).toEqual(
        OTHER_ROUTER_REF,
      );
      expect((reloaded.profiles["anthropic:default"] as { keyRef?: SecretRef }).keyRef).toEqual(DIRECT_REF);
    } finally {
      if (prevSingleStore === undefined) {
        delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
      } else {
        process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingleStore;
      }
    }
  });
});
