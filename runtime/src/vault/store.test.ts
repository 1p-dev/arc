import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { MAX_VAULT_MATERIAL_BYTES, VaultStore } from "./store.js";

const provider = (keyId: string, fill: number) =>
  new StaticVaultKeyProvider({
    activeKeyId: keyId,
    keys: { [keyId]: Buffer.alloc(32, fill) },
    protection: "memory",
  });

describe("vault store", () => {
  let root: string;
  let dbPath: string;
  const stores: VaultStore[] = [];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-vault-"));
    dbPath = path.join(root, "vault.db");
  });

  afterEach(() => {
    for (const store of stores.splice(0)) {
      store.close();
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  function open(keyProvider = provider("key-1", 1)): VaultStore {
    const store = new VaultStore({ dbPath, keyProvider });
    stores.push(store);
    return store;
  }

  it("persists arbitrary material and encrypted searchable metadata across restart", async () => {
    const first = open();
    const created = await first.createItem({
      projectId: "project-a",
      metadata: {
        kind: "private-key",
        title: "Production signing key",
        description: "Used by the release service",
        tags: ["release", "signing"],
        aliases: ["prod signer"],
        provenance: { sourceType: "operator" },
      },
      material: Buffer.from("-----BEGIN PRIVATE KEY-----\nnot-a-real-key\n"), // secret-scan-ok
    });
    const fingerprint = await first.fingerprintMaterial(Buffer.from("same material"));
    first.close();

    const second = open();
    await expect(second.getStatus()).resolves.toMatchObject({ state: "unlocked", itemCount: 1 });
    await expect(second.getItem(created.id)).resolves.toMatchObject({
      id: created.id,
      projectId: "project-a",
      currentVersion: 1,
      metadata: {
        kind: "private-key",
        title: "Production signing key",
        tags: ["release", "signing"],
      },
    });
    await expect(second.getMaterial(created.id)).resolves.toEqual(
      Buffer.from("-----BEGIN PRIVATE KEY-----\nnot-a-real-key\n"), // secret-scan-ok
    );
    await expect(second.fingerprintMaterial(Buffer.from("same material"))).resolves.toBe(fingerprint);
  });

  it("returns stable equality fingerprints scoped to one vault instance", async () => {
    const first = open();
    const material = Buffer.from("shared-material");
    const create = (title: string) =>
      first.createItem({
        metadata: {
          kind: "api-key",
          title,
          tags: [],
          aliases: [],
        },
        material,
      });
    const primary = await create("Primary key");
    const duplicate = await create("Duplicate key");
    const different = await first.createItem({
      metadata: {
        kind: "api-key",
        title: "Different key",
        tags: [],
        aliases: [],
      },
      material: Buffer.from("different-material"),
    });

    expect(primary.materialFingerprint).toBe(duplicate.materialFingerprint);
    expect(primary.materialFingerprint).not.toBe(different.materialFingerprint);

    const other = new VaultStore({
      dbPath: path.join(root, "other-vault.db"),
      keyProvider: provider("key-1", 1),
    });
    stores.push(other);
    const otherItem = await other.createItem({
      metadata: {
        kind: "api-key",
        title: "Other instance key",
        tags: [],
        aliases: [],
      },
      material,
    });
    expect(otherItem.materialFingerprint).not.toBe(primary.materialFingerprint);

    first.close();
    const reopened = open();
    await expect(reopened.getItem(primary.id)).resolves.toMatchObject({
      materialFingerprint: primary.materialFingerprint,
    });
  });

  it("persists retired item UUID redirects across restart", async () => {
    const first = open();
    const create = (title: string) =>
      first.createItem({
        metadata: { kind: "api-key", title, tags: [], aliases: [] },
        material: Buffer.from("redirected-material"),
      });
    const canonical = await create("Canonical key");
    const duplicate = await create("Duplicate key");

    expect(first.mergeItemInto(duplicate.id, canonical.id)).toBe(true);
    expect(first.countItems()).toBe(1);
    await expect(first.getItem(duplicate.id)).resolves.toMatchObject({ id: canonical.id });
    first.close();

    const reopened = open();
    await expect(reopened.getItem(duplicate.id)).resolves.toMatchObject({ id: canonical.id });
    await expect(reopened.getMaterial(duplicate.id)).resolves.toEqual(Buffer.from("redirected-material"));
    expect(reopened.listRedirectSourceIds(canonical.id)).toEqual([duplicate.id]);
  });

  it("persists versioned one-time migration completion markers", () => {
    const first = open();
    expect(first.isMigrationComplete("legacy-credentials-core-v1")).toBe(false);
    expect(first.claimMigration("legacy-credentials-core-v1", "process:first")).toBe("acquired");
    expect(first.claimMigration("legacy-credentials-core-v1", "process:second")).toBe("busy");
    first.completeMigration("legacy-credentials-core-v1", "process:first");
    expect(first.isMigrationComplete("legacy-credentials-core-v1")).toBe(true);
    expect(first.claimMigration("legacy-credentials-core-v1", "process:second")).toBe("complete");
    expect(first.isMigrationComplete("legacy-credentials-core-v2")).toBe(false);
    expect(first.claimMigration("legacy-credentials-core-v2", "process:first")).toBe("acquired");
    expect(first.claimMigration("legacy-credentials-core-v2", "process:second", 0)).toBe("acquired");
    expect(() => first.completeMigration("legacy-credentials-core-v2", "process:first")).toThrow(/claim was lost/i);
    first.completeMigration("legacy-credentials-core-v2", "process:second");
    first.close();

    const second = open();
    expect(second.isMigrationComplete("legacy-credentials-core-v1")).toBe(true);
    expect(second.isMigrationComplete("legacy-credentials-core-v2")).toBe(true);
  });

  it("adds project ownership when opening an existing version-one database", async () => {
    const sqlite = requireNodeSqlite();
    const legacy = new sqlite.DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE vault_items (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        current_version INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER
      )
    `);
    legacy.close();

    const store = open();
    const item = await store.createItem({
      projectId: "project-migrated",
      metadata: { kind: "api-key", title: "Migrated schema", tags: [], aliases: [] },
      material: Buffer.from("migrated-value"),
    });

    await expect(store.getItem(item.id)).resolves.toMatchObject({
      projectId: "project-migrated",
    });
  });

  it("backfills the ACL owner once for items created by an older vault schema", async () => {
    const first = open();
    const item = await first.createItem({
      projectId: "project-legacy",
      metadata: { kind: "api-key", title: "Legacy schema item", tags: [], aliases: [] },
      material: Buffer.from("legacy-schema-value"),
    });
    first.close();

    const sqlite = requireNodeSqlite();
    const legacy = new sqlite.DatabaseSync(dbPath);
    legacy.prepare("DELETE FROM vault_grants WHERE item_id = ?").run(item.id);
    legacy.prepare("UPDATE vault_items SET creator_project_id = '' WHERE id = ?").run(item.id);
    legacy.prepare("DELETE FROM vault_metadata WHERE key = 'acl_v1_backfilled'").run();
    legacy.close();

    const upgraded = open();
    expect(upgraded.listGrants(item.id)).toEqual([
      expect.objectContaining({
        principalType: "agent",
        principalId: "main",
        projectId: "project-legacy",
        effect: "allow",
        actions: expect.arrayContaining(["discover", "use", "manage", "share", "delete"]),
      }),
    ]);
    await expect(upgraded.getItem(item.id)).resolves.toMatchObject({
      accessMode: "owner-managed",
      creator: {
        principalType: "agent",
        principalId: "main",
        projectId: "project-legacy",
      },
    });
    upgraded.close();

    const missingMarker = new sqlite.DatabaseSync(dbPath);
    missingMarker.prepare("DELETE FROM vault_metadata WHERE key = 'acl_v1_backfilled'").run();
    missingMarker.close();

    const reopened = open();
    expect(reopened.listGrants(item.id)).toHaveLength(1);
  });

  it("does not place values or human metadata in the database files", async () => {
    const store = open();
    await store.createItem({
      metadata: {
        kind: "secure-note",
        title: "A uniquely named private note",
        description: "Only the operator should know this description",
        tags: ["uniquely-sensitive-tag"],
        aliases: [],
      },
      material: Buffer.from("uniquely-sensitive-material"),
    });
    store.close();

    const diskBytes = fs.readFileSync(dbPath).toString("utf8");
    expect(diskBytes).not.toContain("uniquely-sensitive-material");
    expect(diskBytes).not.toContain("A uniquely named private note");
    expect(diskBytes).not.toContain("Only the operator should know this description");
    expect(diskBytes).not.toContain("uniquely-sensitive-tag");
  });

  it("stays locked when no independent key provider is configured", async () => {
    const store = new VaultStore({ dbPath });
    stores.push(store);

    await expect(store.getStatus()).resolves.toMatchObject({
      state: "locked",
      reason: "key_provider_unavailable",
    });
    await expect(
      store.createItem({
        metadata: { kind: "api-key", title: "No key", tags: [], aliases: [] },
        material: Buffer.from("must-not-write"),
      }),
    ).rejects.toThrow(/locked/i);
    expect(await store.listItems()).toEqual([]);
    expect(fs.readFileSync(dbPath).toString("utf8")).not.toContain("must-not-write");
  });

  it("fails closed with the wrong wrapping key", async () => {
    const first = open(provider("key-1", 1));
    const item = await first.createItem({
      metadata: { kind: "password", title: "Database", tags: [], aliases: [] },
      material: Buffer.from("correct horse battery staple"),
    });
    first.close();

    const wrong = open(provider("key-1", 2));
    await expect(wrong.getStatus()).resolves.toMatchObject({
      state: "locked",
      reason: "key_unwrap_failed",
    });
    await expect(wrong.getMaterial(item.id)).rejects.toThrow(/locked|authenticate/i);
  });

  it("rejects corrupt ciphertext without replacing it or treating the vault as empty", async () => {
    const first = open();
    const item = await first.createItem({
      metadata: { kind: "api-key", title: "Provider", tags: [], aliases: [] },
      material: Buffer.from("provider-secret"),
    });
    first.close();

    const sqlite = requireNodeSqlite();
    const db = new sqlite.DatabaseSync(dbPath);
    db.prepare("UPDATE vault_versions SET ciphertext = zeroblob(length(ciphertext)) WHERE item_id = ?").run(item.id);
    db.close();

    const reopened = open();
    await expect(reopened.getItem(item.id)).rejects.toThrow(/integrity|authenticate/i);
    expect(reopened.countItems()).toBe(1);
  });

  it("creates immutable versions when material or metadata changes", async () => {
    const store = open();
    const item = await store.createItem({
      metadata: { kind: "api-key", title: "First title", tags: [], aliases: [] },
      material: Buffer.from("first-value"),
    });

    const updated = await store.replaceItem(item.id, {
      metadata: { ...item.metadata, title: "Second title" },
      material: Buffer.from("second-value"),
    });

    expect(updated.currentVersion).toBe(2);
    await expect(store.getMaterial(item.id, 1)).resolves.toEqual(Buffer.from("first-value"));
    await expect(store.getMaterial(item.id)).resolves.toEqual(Buffer.from("second-value"));
    await expect(store.getItem(item.id)).resolves.toMatchObject({
      currentVersion: 2,
      metadata: { title: "Second title" },
    });
  });

  it("rewraps data keys without rewriting encrypted item payloads", async () => {
    const first = open(provider("key-1", 1));
    const item = await first.createItem({
      metadata: { kind: "api-key", title: "Rotated", tags: [], aliases: [] },
      material: Buffer.from("unchanged-value"),
    });
    first.close();

    const sqlite = requireNodeSqlite();
    const beforeDb = new sqlite.DatabaseSync(dbPath);
    const before = beforeDb.prepare("SELECT ciphertext, key_id FROM vault_versions WHERE item_id = ?").get(item.id) as {
      ciphertext: Uint8Array;
      key_id: string;
    };
    beforeDb.close();

    const rotationProvider = new StaticVaultKeyProvider({
      activeKeyId: "key-2",
      keys: { "key-1": Buffer.alloc(32, 1), "key-2": Buffer.alloc(32, 2) },
      protection: "memory",
    });
    const rotating = open(rotationProvider);
    await expect(rotating.rewrapDataKeys()).resolves.toBeGreaterThanOrEqual(2);
    rotating.close();

    const afterDb = new sqlite.DatabaseSync(dbPath);
    const after = afterDb.prepare("SELECT ciphertext, key_id FROM vault_versions WHERE item_id = ?").get(item.id) as {
      ciphertext: Uint8Array;
      key_id: string;
    };
    afterDb.close();
    expect(Buffer.from(after.ciphertext)).toEqual(Buffer.from(before.ciphertext));
    expect(before.key_id).toBe("key-1");
    expect(after.key_id).toBe("key-2");

    const onlyNewKey = open(provider("key-2", 2));
    await expect(onlyNewKey.getMaterial(item.id)).resolves.toEqual(Buffer.from("unchanged-value"));
  });

  it("enforces the first-release material size limit before encryption", async () => {
    const store = open();
    await expect(
      store.createItem({
        metadata: { kind: "secret-text", title: "Too large", tags: [], aliases: [] },
        material: Buffer.alloc(MAX_VAULT_MATERIAL_BYTES + 1),
      }),
    ).rejects.toThrow(/size limit/i);
    expect(store.countItems()).toBe(0);
  });

  it("reads a grant an older build made to a renamed provider as that provider's grant (ruling 45)", async () => {
    const first = open();
    const item = await first.createItem({
      metadata: { kind: "api-key", title: "Voice key", tags: [], aliases: [] },
      material: Buffer.from("voice-material"),
    });
    // Literal on purpose: the principal a grant row written before the rename carries.
    first.addGrant({
      itemId: item.id,
      principalType: "integration",
      principalId: "provider:easy-voice",
      actions: ["use"],
    });
    first.addGrant({ itemId: item.id, principalType: "integration", principalId: "provider:groq", actions: ["use"] });
    first.close();

    const principals = open()
      .listGrants(item.id)
      .map((grant) => grant.principalId)
      .toSorted((a, b) => String(a).localeCompare(String(b)));

    expect(principals).toEqual(["provider:groq", "provider:player-one-voice"]);
  });
});
