import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { VaultStore } from "./store.js";

/**
 * vault.db runs in WAL mode with `synchronous = NORMAL` by default, matching
 * 1p.db, usage.db, journal.db, sessions.db, orchestration.db, and
 * resource-store, so routine `vault_audit` and grant commits do not fdatasync
 * on the event loop (2026-12-11, T-1211). Rare item-material and key writes
 * temporarily elevate to `synchronous = FULL` and restore `NORMAL` afterwards
 * (including on error) so rotated OAuth refresh tokens and keys survive a
 * host power cut.
 */

const tempDirs: string[] = [];
const openStores: VaultStore[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (openStores.length > 0) {
    openStores.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createTestKeyProvider(): StaticVaultKeyProvider {
  return new StaticVaultKeyProvider({
    activeKeyId: "key-1",
    keys: {
      "key-1": Buffer.alloc(32, 1),
    },
    protection: "memory",
  });
}

it("opens vault.db in WAL mode with synchronous NORMAL so audit commits do not fsync on the event loop", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vault-store-synchronous-"));
  tempDirs.push(dir);
  const dbPath = path.join(dir, "vault.db");

  const { DatabaseSync: DatabaseSyncCtor } = requireNodeSqlite();
  let openedDb: DatabaseSync | undefined;
  const captureDb = (db: DatabaseSync): void => {
    openedDb ??= db;
  };
  const execDesc = Object.getOwnPropertyDescriptor(DatabaseSyncCtor.prototype, "exec");
  if (!execDesc || typeof execDesc.value !== "function") {
    throw new Error("expected DatabaseSync.prototype.exec to be a function");
  }
  const origExec = execDesc.value as (this: DatabaseSync, sql: string) => void;
  const execSpy = vi.spyOn(DatabaseSyncCtor.prototype, "exec").mockImplementation(function (
    this: DatabaseSync,
    sql: string,
  ) {
    captureDb(this);
    Reflect.apply(origExec, this, [sql]);
  });

  let store: VaultStore;
  try {
    store = new VaultStore({ dbPath });
    openStores.push(store);
  } finally {
    execSpy.mockRestore();
  }

  if (!openedDb) {
    throw new Error("expected VaultStore to open and configure a DatabaseSync handle");
  }
  const journal = openedDb.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
  const synchronous = openedDb.prepare("PRAGMA synchronous").get() as { synchronous: number };
  const secureDelete = openedDb.prepare("PRAGMA secure_delete").get() as { secure_delete: number };
  const foreignKeys = openedDb.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number };

  expect(journal.journal_mode).toBe("wal");
  // 1 is NORMAL; SQLite's default, FULL, is 2.
  expect(synchronous.synchronous).toBe(1);
  expect(secureDelete.secure_delete).toBe(1);
  expect(foreignKeys.foreign_keys).toBe(1);

  const appended = store.appendAudit({
    action: "integration_use",
    context: {
      principalType: "integration",
      principalId: "provider:anthropic",
      consumer: "provider:anthropic",
      purpose: "vault synchronous pragma test",
    },
    outcome: "allowed",
    itemId: "item-1",
  });
  expect(store.listAudit(5).some((row) => row.id === appended.id)).toBe(true);
});

it("lists same-millisecond audit entries newest-first by insertion order rather than random UUID", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vault-store-audit-order-"));
  tempDirs.push(dir);
  const store = new VaultStore({
    dbPath: path.join(dir, "vault.db"),
    now: () => 1_700_000_000_000,
  });
  openStores.push(store);

  const expectedIds: string[] = [];
  for (let i = 0; i < 20; i += 1) {
    const row = store.appendAudit({
      action: "backup_code_reveal",
      context: {
        principalType: "integration",
        principalId: `caller-${i}`,
        consumer: "backup",
        purpose: "same-ms ordering check",
      },
      outcome: "denied",
      detailCode: "browser_operator_required",
    });
    expectedIds.unshift(row.id);
  }

  expect(store.listAudit(20).map((row) => row.id)).toEqual(expectedIds);
});

it("uses synchronous FULL during item-material writes and restores NORMAL afterwards and on error, while keeping audit and grant writes on NORMAL", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vault-store-scoped-full-"));
  tempDirs.push(dir);
  const dbPath = path.join(dir, "vault.db");

  const { DatabaseSync: DatabaseSyncCtor } = requireNodeSqlite();
  const execDesc = Object.getOwnPropertyDescriptor(DatabaseSyncCtor.prototype, "exec");
  const prepareDesc = Object.getOwnPropertyDescriptor(DatabaseSyncCtor.prototype, "prepare");
  if (!execDesc || typeof execDesc.value !== "function" || !prepareDesc || typeof prepareDesc.value !== "function") {
    throw new Error("expected DatabaseSync.prototype.exec and prepare to be functions");
  }
  const origExec = execDesc.value as (this: DatabaseSync, sql: string) => void;
  const origPrepare = prepareDesc.value as (this: DatabaseSync, sql: string) => StatementSync;

  const readSynchronous = (db: DatabaseSync): number => {
    const stmt = Reflect.apply(origPrepare, db, ["PRAGMA synchronous"]);
    return (stmt.get() as { synchronous: number }).synchronous;
  };

  let openedDb: DatabaseSync | undefined;
  let recordEvents = false;
  const commitSyncModes: number[] = [];
  const auditSyncModes: number[] = [];
  const systemSecretSyncModes: number[] = [];

  const captureDb = (db: DatabaseSync): void => {
    openedDb ??= db;
  };
  const onExec = (db: DatabaseSync, sql: string): void => {
    captureDb(db);
    if (recordEvents && db === openedDb && sql.trim() === "COMMIT") {
      commitSyncModes.push(readSynchronous(db));
    }
  };
  const onPrepare = (db: DatabaseSync, sql: string): void => {
    if (!recordEvents || db !== openedDb) {
      return;
    }
    if (sql.includes("INSERT INTO vault_audit")) {
      auditSyncModes.push(readSynchronous(db));
    } else if (sql.includes("INSERT INTO vault_system_secrets")) {
      systemSecretSyncModes.push(readSynchronous(db));
    }
  };

  vi.spyOn(DatabaseSyncCtor.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
    onExec(this, sql);
    Reflect.apply(origExec, this, [sql]);
  });
  vi.spyOn(DatabaseSyncCtor.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql: string) {
    onPrepare(this, sql);
    return Reflect.apply(origPrepare, this, [sql]);
  });

  const store = new VaultStore({ dbPath, keyProvider: createTestKeyProvider() });
  openStores.push(store);
  if (!openedDb) {
    throw new Error("expected VaultStore to open a DatabaseSync handle");
  }
  expect(readSynchronous(openedDb)).toBe(1);

  recordEvents = true;

  // 1. createItem (also creates the vault fingerprint key in vault_system_secrets) -> FULL, then restored to NORMAL
  const created = await store.createItem({
    metadata: {
      kind: "oauth-bundle",
      title: "OAuth bundle",
      tags: [],
      aliases: [],
      provenance: { sourceType: "operator" },
    },
    material: Buffer.from("refresh-token-v1"),
  });
  expect(systemSecretSyncModes).toEqual([2]);
  expect(commitSyncModes).toEqual([2]);
  expect(readSynchronous(openedDb)).toBe(1);

  // 2. replaceItem (used by OAuth refresh rotation, replaceForIntegration, and router key rotation) -> FULL, then NORMAL
  commitSyncModes.length = 0;
  await store.replaceItem(created.id, {
    metadata: created.metadata,
    material: Buffer.from("refresh-token-v2"),
  });
  expect(commitSyncModes).toEqual([2]);
  expect(readSynchronous(openedDb)).toBe(1);

  // 3. importItem -> FULL, then NORMAL
  commitSyncModes.length = 0;
  const imported = await store.importItem({
    id: "imported-item-1",
    accessMode: "owner-managed",
    creator: { principalType: "operator", principalId: "operator" },
    status: "active",
    metadata: {
      kind: "api-key",
      title: "Imported key",
      tags: [],
      aliases: [],
      provenance: { sourceType: "operator" },
    },
    material: Buffer.from("imported-secret-value"),
    grants: [],
  });
  expect(imported.status).toBe("imported");
  expect(commitSyncModes).toEqual([2]);
  expect(readSynchronous(openedDb)).toBe(1);

  // 4. rewrapDataKeys -> FULL, then NORMAL
  commitSyncModes.length = 0;
  const rewrapped = await store.rewrapDataKeys();
  expect(rewrapped).toBeGreaterThan(0);
  expect(commitSyncModes).toEqual([2]);
  expect(readSynchronous(openedDb)).toBe(1);

  // 5. Routine grant write -> stays on NORMAL
  commitSyncModes.length = 0;
  store.addGrant({
    itemId: created.id,
    principalType: "integration",
    principalId: "provider:openai",
    actions: ["use"],
  });
  expect(commitSyncModes).toEqual([1]);
  expect(readSynchronous(openedDb)).toBe(1);

  // 6. Routine audit write -> stays on NORMAL
  auditSyncModes.length = 0;
  store.appendAudit({
    action: "integration_use",
    context: {
      principalType: "integration",
      principalId: "provider:openai",
      consumer: "provider:openai",
      purpose: "audit stays NORMAL",
    },
    outcome: "allowed",
    itemId: created.id,
  });
  expect(auditSyncModes).toEqual([1]);
  expect(readSynchronous(openedDb)).toBe(1);

  // 7. Error inside a FULL material write rolls back and still restores NORMAL
  Reflect.apply(origExec, openedDb, [
    "CREATE TEMP TRIGGER fail_vault_version_insert BEFORE INSERT ON vault_versions BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END;",
  ]);
  await expect(
    store.replaceItem(created.id, {
      metadata: created.metadata,
      material: Buffer.from("refresh-token-v3"),
    }),
  ).rejects.toThrow(/simulated write failure/);
  expect(readSynchronous(openedDb)).toBe(1);

  // Subsequent audit write still runs at NORMAL after the failed material write
  auditSyncModes.length = 0;
  store.appendAudit({
    action: "integration_use",
    context: {
      principalType: "integration",
      principalId: "provider:openai",
      consumer: "provider:openai",
      purpose: "audit after error stays NORMAL",
    },
    outcome: "allowed",
    itemId: created.id,
  });
  expect(auditSyncModes).toEqual([1]);
});
