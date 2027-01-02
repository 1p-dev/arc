import * as fs from "node:fs";
import fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeProvidersStore,
  FIND_PROVIDERS_BY_ROUTER_MANAGEMENT_KEY_SQL,
  findProvidersByRouterManagementKey,
  setProvidersDbPathForTests,
  upsertProvider,
} from "../agents/providers/store.js";
import { setVaultManagedOidcClientSecretId } from "../canon/platform-oidc-custody-state.js";
import { ensureContextSourceStoreReady } from "../context-sources/service.js";
import { resolvePlatformSessionsPath } from "../infra/platform-sessions.js";
import {
  FIND_MEMORY_ACCOUNTS_BY_VAULT_ITEM_ID_SQL,
  findStoredMemoryAccountsByVaultItemId,
  saveStoredMemoryAccount,
} from "../memory-providers/accounts/store.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { StaticVaultKeyProvider } from "./key-provider.js";
import {
  MANAGED_INFRASTRUCTURE_SOURCE_TYPE,
  MANAGED_OIDC_CLIENT_SECRET_ENV_NAME,
  PLATFORM_SIGN_IN_SESSION_SOURCE_TYPE,
} from "./managed-items.js";
import {
  MANAGED_OIDC_CLIENT_SECRET_SOURCE_ID,
  PLATFORM_OIDC_INTEGRATION_PRINCIPAL,
  PLATFORM_SIGN_IN_SESSION_INTEGRATION_PRINCIPAL,
  platformSessionVaultSourceId,
} from "./platform-sign-in-custody.js";
import { createPlayerOneVaultReferenceSource, registerPlayerOneVaultReferenceSources } from "./reference-sources.js";
import {
  clearVaultItemReferenceSourcesForTests,
  listRegisteredVaultItemReferences,
  registerVaultItemReferenceSource,
  VaultReferenceCheckError,
} from "./references.js";
import { VaultItemInUseError, VaultService } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext, VaultStoredItem } from "./types.js";

const operatorContext: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "operator",
  operator: true,
  projectId: "project-a",
  consumer: "oc_vault_manage",
  purpose: "vault deletion check",
};

describe("registered vault reference sources (providers.db router keys and memory_accounts)", () => {
  let root: string;
  let store: VaultStore;
  let service: VaultService;

  beforeEach(async () => {
    clearVaultItemReferenceSourcesForTests();
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-ref-sources-"));
    setOrchestrationDbPathForTests(path.join(root, "orchestration.db"));
    setPlayerOneDbPathForTests(path.join(root, "1p.db"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
    ensureContextSourceStoreReady();

    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 7) },
        protection: "memory",
      }),
    });
    service = new VaultService({
      store,
      referenceResolver: (item) => listRegisteredVaultItemReferences(item),
    });
    await service.initialize();
    registerPlayerOneVaultReferenceSources();
  });

  afterEach(() => {
    setVaultManagedOidcClientSecretId(null);
    clearVaultItemReferenceSourcesForTests();
    store.close();
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function createItem(title: string): Promise<VaultStoredItem> {
    return service.createItem(operatorContext, {
      metadata: { kind: "api-key", title, tags: [], aliases: [] },
      material: Buffer.from(`fixture-material-${title}`), // secret-scan-ok
    });
  }

  it("reports a linked router management key in providers.db and blocks plain delete", async () => {
    const linked = await createItem("CLIProxy management key");
    const other = await createItem("Other router key");
    const unused = await createItem("Retired router key");

    upsertProvider(
      {
        id: "cliproxy-prod",
        type: "cliproxy",
        baseUrl: "https://router.example.test",
        enabled: true,
        discovery: true,
        meta: { label: "1p-provider", routerPanel: { managementKeyVaultItemId: linked.id } },
      },
      "connect",
    );
    upsertProvider(
      {
        id: "cliproxy-staging",
        type: "cliproxy",
        baseUrl: "https://staging.example.test",
        enabled: true,
        discovery: true,
        meta: { routerPanel: { managementKeyVaultItemId: other.id } },
      },
      "connect",
    );
    upsertProvider(
      {
        id: "openai",
        type: "openai",
        enabled: true,
        discovery: false,
      },
      "connect",
    );

    const refs = await service.listItemReferences(operatorContext, linked.id);
    expect(refs).toEqual([
      expect.objectContaining({
        source: "router-management-key",
        kind: "integration-link",
        consumer: "provider:cliproxy-prod",
        location: expect.stringContaining("1p-provider (cliproxy-prod)"),
      }),
    ]);

    await expect(service.deleteItem(operatorContext, linked.id)).rejects.toBeInstanceOf(VaultItemInUseError);
    await expect(service.listItemReferences(operatorContext, unused.id)).resolves.toEqual([]);
    await expect(service.deleteItem(operatorContext, unused.id)).resolves.toBeUndefined();
    await expect(service.deleteItem(operatorContext, linked.id, { force: true })).resolves.toBeUndefined();
  });

  it("reports a connected memory account credential_ref in 1p.db and blocks plain delete", async () => {
    const linked = await createItem("Work Fold key");
    const other = await createItem("Personal Fold key");

    await saveStoredMemoryAccount({
      id: "fold-cloud:work-acct",
      provider: "fold-cloud",
      name: "Work Fold",
      url: "https://fold-work.example.test",
      credentialRef: { source: "vault", provider: "player-one", id: linked.id },
      place: "automatic",
      confirmed: true,
    });
    await saveStoredMemoryAccount({
      id: "fold-cloud:personal-acct",
      provider: "fold-cloud",
      name: "Personal Fold",
      url: "https://fold-personal.example.test",
      credentialRef: { source: "vault", provider: "player-one", id: other.id },
      place: "when-picked",
      confirmed: true,
    });

    const refs = await service.listItemReferences(operatorContext, linked.id);
    expect(refs).toEqual([
      expect.objectContaining({
        source: "memory-accounts",
        kind: "native-ref",
        consumer: "memory-account:fold-cloud:work-acct",
        location: expect.stringContaining("Work Fold"),
      }),
    ]);

    await expect(service.deleteItem(operatorContext, linked.id)).rejects.toBeInstanceOf(VaultItemInUseError);
    await expect(service.deleteItem(operatorContext, linked.id, { force: true })).resolves.toBeUndefined();
  });

  it("uses SQLite partial expression indexes (never full table scans) for both lookups", async () => {
    const item = await createItem("Indexed lookup check");
    upsertProvider(
      {
        id: "cliproxy-indexed",
        type: "cliproxy",
        baseUrl: "https://router.example.test",
        enabled: true,
        discovery: true,
        meta: { routerPanel: { managementKeyVaultItemId: item.id } },
      },
      "connect",
    );
    await saveStoredMemoryAccount({
      id: "fold-cloud:indexed",
      provider: "fold-cloud",
      name: "Indexed Fold",
      url: "https://fold-indexed.example.test",
      credentialRef: { source: "vault", provider: "player-one", id: item.id },
      place: "automatic",
      confirmed: true,
    });

    expect(findProvidersByRouterManagementKey(item.id).map((p) => p.id)).toEqual(["cliproxy-indexed"]);
    expect(findStoredMemoryAccountsByVaultItemId(item.id).map((a) => a.id)).toEqual(["fold-cloud:indexed"]);

    const providersDb = new DatabaseSync(path.join(root, "providers.db"), { readOnly: true });
    try {
      const providerPlan = providersDb
        .prepare(`EXPLAIN QUERY PLAN ${FIND_PROVIDERS_BY_ROUTER_MANAGEMENT_KEY_SQL}`)
        .all(item.id) as Array<{ detail: string }>;
      expect(providerPlan.map((row) => row.detail).join(" | ")).toContain("USING INDEX idx_providers_router_mgmt_key");
    } finally {
      providersDb.close();
    }

    const memoryPlan = getPlayerOneDb()
      .prepare(`EXPLAIN QUERY PLAN ${FIND_MEMORY_ACCOUNTS_BY_VAULT_ITEM_ID_SQL}`)
      .all(item.id) as Array<{ detail: string }>;
    expect(memoryPlan.map((row) => row.detail).join(" | ")).toContain("USING INDEX idx_memory_accounts_vault_item");
  });

  it("fails closed when providers.db cannot open so deletion never mistakes an error for unused", async () => {
    const item = await createItem("Fail-closed check");
    // Point providers.db at a directory so SQLite cannot open it as a database file.
    setProvidersDbPathForTests(root);

    await expect(service.listItemReferences(operatorContext, item.id)).rejects.toBeInstanceOf(VaultReferenceCheckError);
    await expect(service.deleteItem(operatorContext, item.id)).rejects.toBeInstanceOf(VaultReferenceCheckError);
  });

  it("blocks unforced deletion of active managed OIDC client secret and live platform session items without leaking session digests", async () => {
    const oidcItem = await service.createItem(operatorContext, {
      metadata: {
        kind: "secret-text",
        exposure: "secure-only",
        title: "Sign in with Player One client secret",
        tags: ["managed", "infrastructure", "platform", "oidc"],
        aliases: [MANAGED_OIDC_CLIENT_SECRET_ENV_NAME],
        provenance: {
          sourceType: MANAGED_INFRASTRUCTURE_SOURCE_TYPE,
          sourceId: MANAGED_OIDC_CLIENT_SECRET_SOURCE_ID,
          sourceName: MANAGED_OIDC_CLIENT_SECRET_ENV_NAME,
          consumers: [PLATFORM_OIDC_INTEGRATION_PRINCIPAL],
          importedAt: Date.now(),
        },
      },
      material: Buffer.from("oidc-secret-ref-guard"), // secret-scan-ok: inert fixture
      accessMode: "operator-managed",
      initialAccess: "none",
    });
    setVaultManagedOidcClientSecretId(oidcItem.id, {
      issuer: "https://auth.example.test/",
      clientId: "app-1",
    });

    const sessionDigest = "secret-session-digest-abcdef123456";
    const sessionItem = await service.createItem(operatorContext, {
      metadata: {
        kind: "oauth-bundle",
        exposure: "secure-only",
        title: "Platform sign-in session tokens",
        tags: ["managed", "infrastructure", "platform", "oidc", "session"],
        aliases: [],
        provenance: {
          sourceType: PLATFORM_SIGN_IN_SESSION_SOURCE_TYPE,
          sourceId: platformSessionVaultSourceId(sessionDigest),
          consumers: [PLATFORM_SIGN_IN_SESSION_INTEGRATION_PRINCIPAL],
          importedAt: Date.now(),
        },
      },
      material: Buffer.from(
        JSON.stringify({ version: 1, sessionDigest, refreshToken: "rt", idToken: "id" }), // secret-scan-ok: inert fixture
      ),
      accessMode: "operator-managed",
      initialAccess: "none",
    });

    clearVaultItemReferenceSourcesForTests();
    registerVaultItemReferenceSource(
      createPlayerOneVaultReferenceSource({
        listFoldSources: () => [],
        listFlowTriggers: async () => [],
        readPlatformSessionsIndex: async () => ({
          [sessionDigest]: {
            user: { id: "u1", username: "u1", role: "admin", createdAt: new Date(0).toISOString() },
            platform: {
              tokenVaultRef: { source: "vault", provider: "player-one", id: sessionItem.id },
              accessTokenExpiresAtMs: Date.now() + 60_000,
              confirmedAtMs: Date.now(),
              refusedAtMs: null,
            },
          },
        }),
      }),
    );

    const oidcRefs = await service.listItemReferences(operatorContext, oidcItem.id);
    expect(oidcRefs).toEqual([
      expect.objectContaining({
        source: "platform-sign-in",
        kind: "integration-link",
        consumer: PLATFORM_OIDC_INTEGRATION_PRINCIPAL,
      }),
    ]);
    await expect(service.deleteItem(operatorContext, oidcItem.id)).rejects.toBeInstanceOf(VaultItemInUseError);

    const sessionRefs = await service.listItemReferences(operatorContext, sessionItem.id);
    expect(sessionRefs).toEqual([
      expect.objectContaining({
        source: "platform-sessions",
        kind: "native-ref",
        consumer: PLATFORM_SIGN_IN_SESSION_INTEGRATION_PRINCIPAL,
      }),
    ]);
    expect(JSON.stringify(sessionRefs)).not.toContain(sessionDigest);
    await expect(service.deleteItem(operatorContext, sessionItem.id)).rejects.toBeInstanceOf(VaultItemInUseError);

    await expect(service.deleteItem(operatorContext, sessionItem.id, { force: true })).resolves.toBeUndefined();
    await expect(service.deleteItem(operatorContext, oidcItem.id, { force: true })).resolves.toBeUndefined();
  });

  it("fails closed when devices/platform-sessions.json cannot be read instead of reporting a platform session item unused", async () => {
    const sessionDigest = "unreadable-session-digest-abcdef123456";
    const sessionItem = await service.createItem(operatorContext, {
      metadata: {
        kind: "oauth-bundle",
        exposure: "secure-only",
        title: "Platform sign-in session tokens",
        tags: ["managed", "infrastructure", "platform", "oidc", "session"],
        aliases: [],
        provenance: {
          sourceType: PLATFORM_SIGN_IN_SESSION_SOURCE_TYPE,
          sourceId: platformSessionVaultSourceId(sessionDigest),
          consumers: [PLATFORM_SIGN_IN_SESSION_INTEGRATION_PRINCIPAL],
          importedAt: Date.now(),
        },
      },
      material: Buffer.from(
        JSON.stringify({ version: 1, sessionDigest, refreshToken: "rt", idToken: "id" }), // secret-scan-ok: inert fixture
      ),
      accessMode: "operator-managed",
      initialAccess: "none",
    });

    clearVaultItemReferenceSourcesForTests();
    registerVaultItemReferenceSource(
      createPlayerOneVaultReferenceSource({
        listFoldSources: () => [],
        listFlowTriggers: async () => [],
      }),
    );

    const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = root;
    const sessionsPath = resolvePlatformSessionsPath();
    const originalReadFile = fsPromises.readFile.bind(fsPromises);
    const readSpy = vi.spyOn(fsPromises, "readFile").mockImplementation(((
      filePath: Parameters<typeof fsPromises.readFile>[0],
      options?: Parameters<typeof fsPromises.readFile>[1],
    ) => {
      if (typeof filePath === "string" && filePath === sessionsPath) {
        const err = new Error(`EACCES: ${sessionsPath}`) as NodeJS.ErrnoException;
        err.code = "EACCES";
        err.path = sessionsPath;
        return Promise.reject(err);
      }
      return originalReadFile(filePath, options);
    }) as typeof fsPromises.readFile);

    try {
      await expect(service.listItemReferences(operatorContext, sessionItem.id)).rejects.toBeInstanceOf(
        VaultReferenceCheckError,
      );
      await expect(service.deleteItem(operatorContext, sessionItem.id)).rejects.toBeInstanceOf(
        VaultReferenceCheckError,
      );
    } finally {
      readSpy.mockRestore();
      if (prevStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
      }
    }
  });
});
