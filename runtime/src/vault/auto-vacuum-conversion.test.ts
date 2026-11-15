// A vault file made before incremental auto-vacuum is turned over to it once,
// by the audit trim's sweep after a pass and never at boot, when it is mostly
// free space (operator ruling, 2026-10-03). The rewrite is one VACUUM: a
// failure or a crash in the middle of it must leave the vault whole, and a
// converted vault must still back up and restore.

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import {
  runVaultAuditTrimSweep,
  stopVaultAuditTrimSweepForTests,
  trimVaultReadAudit,
  VAULT_AUTO_VACUUM_CONVERSION,
} from "./audit-trim-sweep.js";
import { createVaultDatabaseSnapshot } from "./backup.js";
import { StaticVaultKeyProvider } from "./key-provider.js";
import {
  closeVaultRuntimeForTests,
  getOpenVaultStoreForMaintenance,
  getVaultRuntimeStatus,
  setVaultRuntimeOptionsForTests,
} from "./runtime.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext } from "./types.js";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 9, 3, 12);
const KB = 1024;
const MB = 1024 * KB;
/** Small enough for a test file to qualify; the shipped floor is 50 MB. */
const TEST_LIMITS = { minFreeRatio: 0.5, minFreeBytes: 64 * KB, maxLiveBytes: 64 * MB };
const MATERIAL = Buffer.from("synthetic-test-material-not-a-secret"); // secret-scan-ok
const noPause = async (): Promise<void> => {};
const integration: VaultAuthorizationContext = {
  principalType: "integration",
  principalId: "provider-auth",
  consumer: "provider-auth",
  purpose: "secrets refresh",
};

const provider = () =>
  new StaticVaultKeyProvider({ activeKeyId: "key-1", keys: { "key-1": Buffer.alloc(32, 7) }, protection: "memory" });

function sqlite() {
  return requireNodeSqlite();
}

/** A vault file as every instance has one today: made before incremental auto-vacuum. */
function makeOlderFile(dbPath: string): void {
  const db = new (sqlite().DatabaseSync)(dbPath);
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE vault_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  db.close();
}

function inspect(dbPath: string) {
  const db = new (sqlite().DatabaseSync)(dbPath);
  try {
    return {
      autoVacuum: (db.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum: number }).auto_vacuum,
      integrity: (db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check,
      auditRows: (db.prepare("SELECT COUNT(*) AS n FROM vault_audit").get() as { n: number }).n,
      pages: (db.prepare("PRAGMA page_count").get() as { page_count: number }).page_count,
    };
  } finally {
    db.close();
  }
}

describe("turning an older vault file over to incremental auto-vacuum", () => {
  let root = "";
  let dbPath = "";
  let clock = NOW;
  const stores: VaultStore[] = [];
  const handles: Array<{ close(): void }> = [];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-auto-vacuum-"));
    dbPath = path.join(root, "vault.db");
    clock = NOW;
  });

  afterEach(() => {
    stopVaultAuditTrimSweepForTests();
    closeVaultRuntimeForTests();
    vi.restoreAllMocks();
    for (const handle of handles.splice(0)) {
      handle.close();
    }
    for (const store of stores.splice(0)) {
      store.close();
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  function open(file = dbPath): VaultStore {
    const store = new VaultStore({ dbPath: file, keyProvider: provider(), now: () => clock });
    stores.push(store);
    return store;
  }

  async function addItem(store: VaultStore): Promise<string> {
    const item = await store.createItem({
      metadata: {
        kind: "api-key",
        title: "Provider key",
        tags: [],
        aliases: [],
        provenance: { sourceType: "operator" },
      },
      material: MATERIAL,
    });
    return item.id;
  }

  function writeReads(store: VaultStore, count: number, at = NOW - 100 * HOUR): void {
    for (let n = 0; n < count; n++) {
      clock = at + n;
      store.appendAudit({ action: "integration_use", context: integration, outcome: "allowed", itemId: "item-1" });
    }
    clock = NOW;
  }

  it("is never done at boot: opening an older file leaves it as it is", () => {
    makeOlderFile(dbPath);
    open();
    expect(inspect(dbPath).autoVacuum).toBe(0);
  });

  it("is done once, after a trim pass that leaves the file mostly free, and the pages go back to the disk", async () => {
    makeOlderFile(dbPath);
    const store = open();
    const itemId = await addItem(store);
    writeReads(store, 3_000);
    clock = NOW - 100 * HOUR;
    store.appendAudit({ action: "create", context: integration, outcome: "allowed", itemId });
    clock = NOW;
    const pagesBefore = inspect(dbPath).pages;

    const first = await trimVaultReadAudit({ store, now: () => NOW, pause: noPause, convert: TEST_LIMITS });

    expect(first.deleted).toBe(3_000);
    expect(first.conversion).toMatchObject({ status: "converted" });
    if (first.conversion?.status !== "converted") {
      throw new Error("not converted");
    }
    expect(first.conversion.before.freeBytes).toBeGreaterThanOrEqual(first.conversion.before.fileBytes / 2);
    expect(first.conversion.after.fileBytes).toBeLessThan(first.conversion.before.fileBytes / 2);
    const after = inspect(dbPath);
    expect(after).toMatchObject({ autoVacuum: 2, integrity: "ok" });
    expect(after.pages).toBeLessThan(pagesBefore / 2);
    // Everything that was in the vault is still there.
    expect(await store.getMaterial(itemId)).toEqual(MATERIAL);
    expect(store.listAudit(10).map((record) => record.action)).toContain("create");

    // From then on: no second rewrite, and a pass gives its freed pages back in steps.
    writeReads(store, 3_000);
    const second = await trimVaultReadAudit({
      store,
      now: () => NOW,
      pause: noPause,
      convert: TEST_LIMITS,
      reclaim: { stepPages: 16, keepPages: 0 },
    });
    expect(second.conversion).toMatchObject({ status: "skipped", reason: "already_incremental" });
    expect(second.reclaimedPages).toBeGreaterThan(16);
  });

  it("leaves a file that is not mostly free, or holds too much, as it is, and commits nothing", async () => {
    makeOlderFile(dbPath);
    const store = open();
    writeReads(store, 3_000);
    await trimVaultReadAudit({ store, now: () => NOW, pause: noPause, convert: false });
    const watch = new (sqlite().DatabaseSync)(dbPath);
    handles.push(watch);
    const dataVersion = () => (watch.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
    const before = dataVersion();

    // The shipped thresholds: a file this small never pays for a rewrite.
    const small = await trimVaultReadAudit({ store, now: () => NOW, pause: noPause });
    expect(small.conversion).toMatchObject({ status: "skipped", reason: "too_little_free" });
    // Free space under half the file.
    const ratio = await trimVaultReadAudit({
      store,
      now: () => NOW,
      pause: noPause,
      convert: { ...TEST_LIMITS, minFreeRatio: 0.99 },
    });
    expect(ratio.conversion).toMatchObject({ status: "skipped", reason: "too_little_free" });
    // More in use than a rewrite may copy.
    const live = await trimVaultReadAudit({
      store,
      now: () => NOW,
      pause: noPause,
      convert: { ...TEST_LIMITS, maxLiveBytes: 4 * KB },
    });
    expect(live.conversion).toMatchObject({ status: "skipped", reason: "too_much_live" });

    expect(dataVersion()).toBe(before);
    expect(inspect(dbPath).autoVacuum).toBe(0);
    expect(VAULT_AUTO_VACUUM_CONVERSION).toEqual({ minFreeRatio: 0.5, minFreeBytes: 50 * MB, maxLiveBytes: 64 * MB });
  });

  it("does not try again after a failure until the gateway restarts", async () => {
    makeOlderFile(dbPath);
    setVaultRuntimeOptionsForTests({ dbPath, env: { PLAYER_ONE_VAULT_AUTO_INIT: "0" } });
    await getVaultRuntimeStatus();
    const store = getOpenVaultStoreForMaintenance()!;
    const convert = vi.spyOn(store, "convertToIncrementalAutoVacuum").mockImplementation(() => {
      throw new Error("database or disk is full");
    });

    await expect(runVaultAuditTrimSweep()).resolves.toMatchObject({
      conversion: { status: "failed", error: expect.stringContaining("disk is full") },
    });
    await expect(runVaultAuditTrimSweep()).resolves.not.toHaveProperty("conversion");
    expect(convert).toHaveBeenCalledOnce();
    expect(inspect(dbPath).autoVacuum).toBe(0);
  });

  it("leaves the vault whole when the process dies in the middle of the rewrite", async () => {
    makeOlderFile(dbPath);
    const store = open();
    const itemId = await addItem(store);
    store.close();
    stores.splice(0);
    // About 50 MB in use, so the rewrite lasts long enough to be caught writing.
    const fill = new (sqlite().DatabaseSync)(dbPath);
    const insert = fill.prepare(
      `INSERT INTO vault_audit (id, timestamp, item_id, action, principal_type, principal_id, consumer, outcome, detail_code)
       VALUES (?, ?, 'item-1', 'create', 'integration', 'provider-auth', 'provider-auth', 'allowed', ?)`,
    );
    const padding = "x".repeat(260);
    fill.exec("BEGIN");
    for (let n = 0; n < 160_000; n++) {
      insert.run(`row-${n}`, NOW - n, padding);
    }
    fill.exec("COMMIT");
    fill.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    fill.close();
    const before = inspect(dbPath);
    expect(before.pages * 4 * KB).toBeGreaterThan(40 * MB);

    // The same two statements `convertToIncrementalAutoVacuum` runs, in a
    // process that is killed once the rewrite is pouring into the WAL.
    const child = spawn(
      process.execPath,
      [
        "-e",
        `const { DatabaseSync } = require("node:sqlite");
         const db = new DatabaseSync(process.argv[1]);
         db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000");
         process.stdout.write("go\\n");
         db.exec("PRAGMA auto_vacuum = INCREMENTAL");
         db.exec("VACUUM");
         process.stdout.write("done\\n");`,
        dbPath,
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    let output = "";
    let killedAtWalBytes = 0;
    const exited = new Promise<NodeJS.Signals | null>((resolve) =>
      child.on("exit", (_code, signal) => resolve(signal)),
    );
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      if (!output.includes("go")) {
        return;
      }
      const poll = setInterval(() => {
        let size = 0;
        try {
          size = fs.statSync(`${dbPath}-wal`).size;
        } catch {
          // Not created yet.
        }
        if (size > 2 * MB) {
          killedAtWalBytes = size;
          child.kill("SIGKILL");
          clearInterval(poll);
        }
      }, 1);
      child.on("exit", () => clearInterval(poll));
    });

    expect(await exited).toBe("SIGKILL");
    expect(output).not.toContain("done");
    expect(killedAtWalBytes).toBeGreaterThan(2 * MB);

    // Reopened, SQLite rolls the half-written rewrite back: the file is as it was.
    const reopened = open();
    expect(inspect(dbPath)).toMatchObject({ autoVacuum: 0, integrity: "ok", auditRows: before.auditRows });
    expect(await reopened.getMaterial(itemId)).toEqual(MATERIAL);
    // And the conversion still works on it afterwards.
    expect(
      reopened.convertToIncrementalAutoVacuum({ minFreeRatio: 0, minFreeBytes: 0, maxLiveBytes: 1024 * MB }),
    ).toMatchObject({ status: "converted" });
    expect(inspect(dbPath)).toMatchObject({ autoVacuum: 2, integrity: "ok", auditRows: before.auditRows });
    expect(await reopened.getMaterial(itemId)).toEqual(MATERIAL);
  }, 120_000);

  it("leaves a converted vault backing up and restoring as before", async () => {
    makeOlderFile(dbPath);
    const store = open();
    const itemId = await addItem(store);
    writeReads(store, 3_000);
    const pass = await trimVaultReadAudit({ store, now: () => NOW, pause: noPause, convert: TEST_LIMITS });
    expect(pass.conversion).toMatchObject({ status: "converted" });

    const snapshot = path.join(root, "vault.db.snapshot");
    await expect(createVaultDatabaseSnapshot(dbPath, snapshot)).resolves.toBeGreaterThan(0);
    // Restored: the snapshot put in place of a vault opens and hands back the material.
    const restoredPath = path.join(root, "restored", "vault.db");
    fs.mkdirSync(path.dirname(restoredPath));
    fs.copyFileSync(snapshot, restoredPath);
    const restored = open(restoredPath);
    expect(await restored.getMaterial(itemId)).toEqual(MATERIAL);
    expect(inspect(restoredPath)).toMatchObject({ autoVacuum: 2, integrity: "ok" });
  });
});
