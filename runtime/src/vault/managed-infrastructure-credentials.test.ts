import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiKeyCredential, AuthProfileStore } from "../agents/auth-profiles.js";
import { isManagedInfrastructureCredential } from "../agents/auth-profiles/credential-state.js";
import { PLAYER_ONE_VOICE_PROFILE_ID, PLAYER_ONE_VOICE_PROVIDER_ID } from "../canon/player-one-voice.js";
import { StaticVaultKeyProvider } from "./key-provider.js";
import {
  MANAGED_GROQ_ENV_NAME,
  MANAGED_GROQ_PROFILE_MARKER,
  MANAGED_GROQ_SOURCE_ID,
  syncManagedGroqCredential,
  type ManagedGroqCredentialSyncDependencies,
} from "./managed-infrastructure-credentials.js";
import { VaultService } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext } from "./types.js";

const operator: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "test-operator",
  operator: true,
  consumer: "test",
  purpose: "test managed infrastructure credential",
};

describe("managed infrastructure credentials", () => {
  let root: string;
  let store: VaultStore;
  let service: VaultService;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-managed-infrastructure-"));
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 31) },
        protection: "memory",
      }),
    });
    service = new VaultService({ store });
    await service.initialize();
  });

  afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function dependencies(authStore: AuthProfileStore): ManagedGroqCredentialSyncDependencies {
    return {
      getVaultService: async () => service,
      loadAuthProfileStore: () => authStore,
      upsertAuthProfileWithLock: vi.fn(async ({ profileId, credential }) => {
        authStore.profiles[profileId] = credential;
        return authStore;
      }),
      removeAuthProfilesWithLock: vi.fn(async (profileIds: readonly string[]) => {
        for (const profileId of profileIds) {
          delete authStore.profiles[profileId];
        }
        return true;
      }),
      now: () => 1_750_000_000_000,
    };
  }

  it("adopts a legacy process import, removes agent grants, links Player One Provider and rotates", async () => {
    const initialValue = "managed-groq-initial"; // secret-scan-ok
    const legacy = await service.createItem(operator, {
      metadata: {
        kind: "api-key",
        exposure: "legacy-exposed",
        title: "Groq key from legacy environment",
        tags: ["migration"],
        aliases: [MANAGED_GROQ_ENV_NAME],
        provenance: {
          sourceType: "process-env",
          sourceId: `process-env:${MANAGED_GROQ_ENV_NAME}`,
          sourceName: MANAGED_GROQ_ENV_NAME,
          provider: "groq",
          consumers: ["provider:groq"],
        },
      },
      material: Buffer.from(initialValue, "utf8"),
    });
    await service.grantItem(operator, {
      itemId: legacy.id,
      principalType: "trusted-agents",
      actions: ["discover"],
    });
    await service.grantItem(operator, {
      itemId: legacy.id,
      principalType: "integration",
      principalId: "provider:groq",
      actions: ["use"],
    });
    const authStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "groq:GROQ_API_KEY": {
          type: "api_key",
          provider: "groq",
          keyRef: { source: "vault", provider: "player-one", id: legacy.id },
          metadata: {
            vaultCutover: "player-one-vault-v1",
            vaultCutoverMode: "legacy-bridge",
            vaultMigrationSource: `process-env:${MANAGED_GROQ_ENV_NAME}`,
            legacyEnvironmentName: MANAGED_GROQ_ENV_NAME,
          },
        },
      },
    };
    const deps = dependencies(authStore);

    const first = await syncManagedGroqCredential({ env: { [MANAGED_GROQ_ENV_NAME]: initialValue } }, deps);

    expect(first).toMatchObject({
      status: "synced",
      itemId: legacy.id,
      profileIds: [PLAYER_ONE_VOICE_PROFILE_ID],
      removedLegacyProfileIds: ["groq:GROQ_API_KEY"],
      created: false,
      rotated: false,
      adoptedLegacy: true,
    });
    expect(JSON.stringify(first)).not.toContain(initialValue);
    const adopted = await service.findImportedItem(operator, MANAGED_GROQ_SOURCE_ID);
    expect(adopted).toMatchObject({
      id: legacy.id,
      metadata: {
        exposure: "secure-only",
        aliases: expect.arrayContaining([MANAGED_GROQ_ENV_NAME, "Groq voice"]),
        provenance: {
          sourceType: "managed-infrastructure-env",
          sourceId: MANAGED_GROQ_SOURCE_ID,
          consumers: [`provider:${PLAYER_ONE_VOICE_PROVIDER_ID}`],
        },
      },
    });
    // Only Player One Voice may use it: the `provider:groq` grant is gone.
    expect(await service.listItemGrants(operator, legacy.id)).toEqual([
      expect.objectContaining({
        principalType: "integration",
        principalId: `provider:${PLAYER_ONE_VOICE_PROVIDER_ID}`,
        actions: ["use"],
      }),
    ]);
    expect(
      await service.search(
        {
          principalType: "agent",
          principalId: "worker",
          agentId: "worker",
          sessionKey: "agent:worker:test",
          consumer: "oc_vault",
          purpose: "search vault metadata",
        },
        { query: MANAGED_GROQ_ENV_NAME },
      ),
    ).toEqual([]);
    // The key is Player One Voice's: no `groq` account holds it any more.
    expect(authStore.profiles["groq:GROQ_API_KEY"]).toBeUndefined();
    expect(Object.values(authStore.profiles).map((profile) => profile.provider)).toEqual([
      PLAYER_ONE_VOICE_PROVIDER_ID,
    ]);
    expect(authStore.profiles[PLAYER_ONE_VOICE_PROFILE_ID]).toMatchObject({
      type: "api_key",
      provider: PLAYER_ONE_VOICE_PROVIDER_ID,
      keyRef: { source: "vault", provider: "player-one", id: legacy.id },
      metadata: {
        vaultCutoverMode: "secure",
        vaultMigrationSource: MANAGED_GROQ_SOURCE_ID,
        vaultManaged: MANAGED_GROQ_PROFILE_MARKER,
      },
    });
    expect(authStore.profiles[PLAYER_ONE_VOICE_PROFILE_ID]).not.toHaveProperty("key");

    const rotatedValue = "managed-groq-rotated"; // secret-scan-ok
    const second = await syncManagedGroqCredential({ env: { [MANAGED_GROQ_ENV_NAME]: rotatedValue } }, deps);
    expect(second).toMatchObject({
      status: "synced",
      itemId: legacy.id,
      created: false,
      rotated: true,
      adoptedLegacy: false,
    });
    expect(store.countItems()).toBe(1);
    const resolved = await service.resolveForIntegration(
      {
        principalType: "integration",
        principalId: `provider:${PLAYER_ONE_VOICE_PROVIDER_ID}`,
        consumer: `provider:${PLAYER_ONE_VOICE_PROVIDER_ID}`,
        purpose: "test Player One Provider use",
      },
      legacy.id,
    );
    try {
      expect(resolved.toString("utf8")).toBe(rotatedValue);
    } finally {
      resolved.fill(0);
    }
  });

  it("creates the same secure native binding on a new installation", async () => {
    const authStore: AuthProfileStore = { version: 1, profiles: {} };
    const result = await syncManagedGroqCredential(
      { env: { [MANAGED_GROQ_ENV_NAME]: "managed-groq-new-install" } }, // secret-scan-ok
      dependencies(authStore),
    );

    expect(result).toMatchObject({
      status: "synced",
      profileIds: [PLAYER_ONE_VOICE_PROFILE_ID],
      removedLegacyProfileIds: [],
      created: true,
      adoptedLegacy: false,
    });
    expect((await service.listItems(operator))[0]).toMatchObject({
      metadata: {
        exposure: "secure-only",
        provenance: { sourceId: MANAGED_GROQ_SOURCE_ID },
      },
    });
  });

  it("links a profile every chat surface recognises as managed infrastructure (#764)", async () => {
    const authStore: AuthProfileStore = { version: 1, profiles: {} };
    await syncManagedGroqCredential(
      { env: { [MANAGED_GROQ_ENV_NAME]: "managed-groq-marker" } }, // secret-scan-ok
      dependencies(authStore),
    );

    const linked = Object.values(authStore.profiles);
    expect(linked).toHaveLength(1);
    expect(isManagedInfrastructureCredential(linked[0])).toBe(true);
    expect(linked[0].provider).toBe(PLAYER_ONE_VOICE_PROVIDER_ID);
  });

  it("moves the old groq:easy-infrastructure account to Player One Provider, so Groq chat cannot reach the key", async () => {
    const value = "managed-groq-old-profile"; // secret-scan-ok
    const authStore: AuthProfileStore = { version: 1, profiles: {} };
    const deps = dependencies(authStore);
    await syncManagedGroqCredential({ env: { [MANAGED_GROQ_ENV_NAME]: value } }, deps);
    // An earlier build linked the same item as a groq account.
    const linked = authStore.profiles[PLAYER_ONE_VOICE_PROFILE_ID];
    expect(linked?.type).toBe("api_key");
    authStore.profiles["groq:easy-infrastructure"] = {
      ...(linked as ApiKeyCredential),
      provider: "groq",
    };
    delete authStore.profiles[PLAYER_ONE_VOICE_PROFILE_ID];

    const result = await syncManagedGroqCredential({ env: { [MANAGED_GROQ_ENV_NAME]: value } }, deps);

    expect(result).toMatchObject({ removedLegacyProfileIds: ["groq:easy-infrastructure"] });
    expect(deps.removeAuthProfilesWithLock).toHaveBeenLastCalledWith(["groq:easy-infrastructure"]);
    expect(Object.keys(authStore.profiles)).toEqual([PLAYER_ONE_VOICE_PROFILE_ID]);
  });

  it("leaves an operator's own Groq account alone", async () => {
    const authStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "groq:operator": { type: "api_key", provider: "groq", key: "operator-own-groq" }, // secret-scan-ok
      },
    };
    await syncManagedGroqCredential(
      { env: { [MANAGED_GROQ_ENV_NAME]: "managed-groq-beside-operator" } }, // secret-scan-ok
      dependencies(authStore),
    );
    expect(Object.keys(authStore.profiles).toSorted()).toEqual(["groq:operator", PLAYER_ONE_VOICE_PROFILE_ID]);
  });

  it("protects an old config-environment duplicate and moves its profile to Player One Provider", async () => {
    const value = "managed-groq-existing"; // secret-scan-ok
    const managed = await service.createItem(operator, {
      metadata: {
        kind: "api-key",
        exposure: "secure-only",
        title: "Player One managed Groq voice key",
        tags: ["managed", "infrastructure", "groq"],
        aliases: [MANAGED_GROQ_ENV_NAME],
        provenance: {
          sourceType: "managed-infrastructure-env",
          sourceId: MANAGED_GROQ_SOURCE_ID,
          sourceName: MANAGED_GROQ_ENV_NAME,
          provider: "groq",
          consumers: ["provider:groq"],
        },
      },
      material: Buffer.from(value, "utf8"),
    });
    const duplicate = await service.createItem(operator, {
      metadata: {
        kind: "api-key",
        exposure: "legacy-exposed",
        title: "Groq credential from config environment",
        tags: ["migration", "provider", "groq"],
        aliases: [MANAGED_GROQ_ENV_NAME],
        provenance: {
          sourceType: "config-env",
          sourceId: `config-env:${MANAGED_GROQ_ENV_NAME}`,
          sourceName: MANAGED_GROQ_ENV_NAME,
          provider: "groq",
          consumers: ["provider:groq"],
        },
      },
      material: Buffer.from(value, "utf8"),
    });
    await service.grantItem(operator, {
      itemId: duplicate.id,
      principalType: "trusted-agents",
      actions: ["discover"],
    });
    const authStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "groq:vault-config-env-groq-api-key": {
          type: "api_key",
          provider: "groq",
          keyRef: { source: "vault", provider: "player-one", id: duplicate.id },
          metadata: {
            vaultMigrationSource: `config-env:${MANAGED_GROQ_ENV_NAME}`,
            legacyEnvironmentName: MANAGED_GROQ_ENV_NAME,
          },
        },
      },
    };

    const result = await syncManagedGroqCredential(
      { env: { [MANAGED_GROQ_ENV_NAME]: value } },
      dependencies(authStore),
    );

    expect(result).toMatchObject({
      status: "synced",
      itemId: managed.id,
      created: false,
      rotated: false,
      adoptedLegacy: false,
    });
    expect(await service.getManagedItem(operator, duplicate.id)).toMatchObject({
      metadata: {
        exposure: "secure-only",
        title: "Protected legacy Groq infrastructure key",
      },
    });
    expect(await service.listItemGrants(operator, duplicate.id)).toEqual([
      expect.objectContaining({
        principalType: "integration",
        principalId: `provider:${PLAYER_ONE_VOICE_PROVIDER_ID}`,
        actions: ["use"],
      }),
    ]);
    expect(result).toMatchObject({
      removedLegacyProfileIds: ["groq:vault-config-env-groq-api-key"],
    });
    expect(authStore.profiles["groq:vault-config-env-groq-api-key"]).toBeUndefined();
    expect(authStore.profiles[PLAYER_ONE_VOICE_PROFILE_ID]).toMatchObject({
      type: "api_key",
      keyRef: { source: "vault", provider: "player-one", id: managed.id },
      metadata: {
        vaultCutoverMode: "secure",
        vaultMigrationSource: MANAGED_GROQ_SOURCE_ID,
        vaultManaged: MANAGED_GROQ_PROFILE_MARKER,
      },
    });
    expect(
      await service.search(
        {
          principalType: "agent",
          principalId: "worker",
          agentId: "worker",
          sessionKey: "agent:worker:test",
          consumer: "oc_vault",
          purpose: "search vault metadata",
        },
        { query: MANAGED_GROQ_ENV_NAME },
      ),
    ).toEqual([]);
  });

  it("does nothing when infrastructure has not supplied the key", async () => {
    const getVaultService = vi.fn(async () => service);
    await expect(
      syncManagedGroqCredential(
        { env: {} },
        {
          ...dependencies({ version: 1, profiles: {} }),
          getVaultService,
        },
      ),
    ).resolves.toEqual({ status: "not-configured" });
    expect(getVaultService).not.toHaveBeenCalled();
  });

  it("skips Groq key sync and clears stale managed profiles and vault items when PLAYER_ONE_VOICE_BASE_URL is set", async () => {
    const authStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "groq:operator-own": {
          type: "api_key",
          provider: "groq",
          keyRef: { source: "vault", provider: "player-one", id: "operator-key" },
        },
      },
    };
    const deps = dependencies(authStore);
    const synced = await syncManagedGroqCredential(
      { env: { [MANAGED_GROQ_ENV_NAME]: "gsk_old_shared_key" } }, // secret-scan-ok: unit-test dummy
      deps,
    );
    expect(synced.status).toBe("synced");
    const syncedItemId = synced.status === "synced" ? synced.itemId : "";
    const operatorItem = await service.createItem(operator, {
      metadata: {
        kind: "api-key",
        exposure: "secure-only",
        title: "Operator Groq key",
        tags: ["operator"],
        aliases: [],
      },
      material: Buffer.from("gsk_operator_own_key", "utf8"), // secret-scan-ok: unit-test dummy
    });
    authStore.profiles["groq:easy-infrastructure"] = {
      type: "api_key",
      provider: "groq",
      keyRef: { source: "vault", provider: "player-one", id: syncedItemId },
    };
    vi.mocked(deps.upsertAuthProfileWithLock).mockClear();

    const result = await syncManagedGroqCredential(
      {
        env: {
          PLAYER_ONE_VOICE_BASE_URL: "https://dev.example.com/groq",
          [MANAGED_GROQ_ENV_NAME]: "gsk_ignored_when_proxy_is_set", // secret-scan-ok: unit-test dummy
        },
      },
      deps,
    );

    expect(result).toEqual({
      status: "proxy-configured",
      removedProfileIds: ["groq:easy-infrastructure", PLAYER_ONE_VOICE_PROFILE_ID],
      removedVaultItemIds: [syncedItemId],
    });
    expect(deps.upsertAuthProfileWithLock).not.toHaveBeenCalled();
    expect(authStore.profiles[PLAYER_ONE_VOICE_PROFILE_ID]).toBeUndefined();
    expect(authStore.profiles["groq:easy-infrastructure"]).toBeUndefined();
    expect(authStore.profiles["groq:operator-own"]).toBeDefined();
    expect(await service.findImportedItem(operator, MANAGED_GROQ_SOURCE_ID)).toBeUndefined();
    expect(await service.getManagedItem(operator, operatorItem.id)).toBeDefined();
  });
});
