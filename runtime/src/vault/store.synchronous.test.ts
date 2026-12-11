import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { VaultStore } from "./store.js";

/**
 * vault.db commits without an inline fdatasync on the event loop: WAL with
 * synchronous NORMAL, matching 1p.db, usage.db, journal.db, sessions.db,
 * orchestration.db, and resource-store. With SQLite's default FULL, every
 * vault_audit insert waited on fdatasync on the gateway's main thread and
 * stalled mai for up to 8.6 s under disk load (2026-12-11, T-1211).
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
