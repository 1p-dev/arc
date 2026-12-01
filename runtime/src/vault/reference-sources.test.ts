import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeProvidersStore,
  findProvidersByRouterManagementKey,
  setProvidersDbPathForTests,
  upsertProvider,
} from "../agents/providers/store.js";
import { ensureContextSourceStoreReady } from "../context-sources/service.js";
import { findStoredMemoryAccountsByVaultItemId, saveStoredMemoryAccount } from "../memory-providers/accounts/store.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { registerPlayerOneVaultReferenceSources } from "./reference-sources.js";
import {
  clearVaultItemReferenceSourcesForTests,
  listRegisteredVaultItemReferences,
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
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT id, type, base_url, api, enabled, discovery, meta_json, position, updated_at, updated_by
             FROM providers
            WHERE meta_json IS NOT NULL
              AND json_valid(meta_json)
              AND json_extract(meta_json, '$.routerPanel.managementKeyVaultItemId') = ?
            ORDER BY position, id`,
        )
        .all(item.id) as Array<{ detail: string }>;
      expect(providerPlan.map((row) => row.detail).join(" | ")).toContain("USING INDEX idx_providers_router_mgmt_key");
    } finally {
      providersDb.close();
    }

    const memoryPlan = getPlayerOneDb()
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT * FROM memory_accounts
          WHERE credential_ref IS NOT NULL
            AND json_valid(credential_ref)
            AND json_extract(credential_ref, '$.source') = 'vault'
            AND json_extract(credential_ref, '$.provider') = 'player-one'
            AND json_extract(credential_ref, '$.id') = ?
          ORDER BY created_at, id`,
      )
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
});
