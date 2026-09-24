import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles.js";
import { isManagedInfrastructureCredential } from "../agents/auth-profiles/credential-state.js";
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
      now: () => 1_750_000_000_000,
    };
  }

  it("adopts a legacy process import, removes agent grants, links the provider and rotates", async () => {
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
          keyRef: { source: "vault", provider: "easy", id: legacy.id },
          metadata: {
            vaultCutover: "easy-vault-v1",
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
      profileIds: ["groq:GROQ_API_KEY"],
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
          consumers: ["provider:groq"],
        },
      },
    });
    expect(await service.listItemGrants(operator, legacy.id)).toEqual([
      expect.objectContaining({
        principalType: "integration",
        principalId: "provider:groq",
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
    expect(authStore.profiles["groq:GROQ_API_KEY"]).toMatchObject({
      type: "api_key",
      keyRef: { source: "vault", provider: "easy", id: legacy.id },
      metadata: {
        vaultCutoverMode: "secure",
        vaultMigrationSource: MANAGED_GROQ_SOURCE_ID,
        vaultManaged: MANAGED_GROQ_PROFILE_MARKER,
      },
    });
    expect(authStore.profiles["groq:GROQ_API_KEY"]).not.toHaveProperty("key");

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
        principalId: "provider:groq",
        consumer: "provider:groq",
        purpose: "test managed Groq provider use",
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
      profileIds: ["groq:easy-infrastructure"],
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
  });

  it("protects an old config-environment duplicate and relinks its profile", async () => {
    const value = "managed-groq-existing"; // secret-scan-ok
    const managed = await service.createItem(operator, {
      metadata: {
        kind: "api-key",
        exposure: "secure-only",
        title: "Easy managed Groq voice key",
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
          keyRef: { source: "vault", provider: "easy", id: duplicate.id },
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
        principalId: "provider:groq",
        actions: ["use"],
      }),
    ]);
    expect(authStore.profiles["groq:vault-config-env-groq-api-key"]).toMatchObject({
      type: "api_key",
      keyRef: { source: "vault", provider: "easy", id: managed.id },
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
});
