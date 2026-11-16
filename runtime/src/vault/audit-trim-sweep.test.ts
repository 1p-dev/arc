// The vault's read-audit trim (operator ruling, 2026-10-03): read and resolve
// rows go once they are 72 hours old and every other row stays; a background
// pass about every 6 hours on a cadence drawn afresh, never before the gateway
// has been ready for 30 minutes; small batches that give the event loop back
// between them; and a pass with nothing to delete writes nothing.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import {
  runVaultAuditTrimSweep,
  startVaultAuditTrimSweep,
  stopVaultAuditTrimSweepForTests,
  trimVaultReadAudit,
  VAULT_AUDIT_TRIM_BATCH_ROWS,
  VAULT_AUDIT_TRIM_INTERVAL_MS,
  VAULT_AUDIT_TRIM_JITTER_MS,
  VAULT_AUDIT_TRIM_READY_MS,
  VAULT_READ_AUDIT_RETENTION_MS,
  vaultAuditTrimDelayMs,
  type VaultAuditTrimTarget,
} from "./audit-trim-sweep.js";
import {
  closeVaultRuntimeForTests,
  getOpenVaultStoreForMaintenance,
  getVaultRuntimeStatus,
  setVaultRuntimeOptionsForTests,
} from "./runtime.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext } from "./types.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = Date.UTC(2026, 9, 3, 12);

const integration: VaultAuthorizationContext = {
  principalType: "integration",
  principalId: "provider-auth",
  consumer: "provider-auth",
  purpose: "secrets refresh",
};

const noPause = async (): Promise<void> => {};

describe("a vault read-audit trim pass", () => {
  let root = "";
  let dbPath = "";
  let clock = NOW;
  const stores: VaultStore[] = [];
  const handles: Array<{ close(): void }> = [];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-audit-trim-"));
    dbPath = path.join(root, "vault.db");
    clock = NOW;
  });

  afterEach(() => {
    for (const handle of handles.splice(0)) {
      handle.close();
    }
    for (const store of stores.splice(0)) {
      store.close();
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  function open(): VaultStore {
    const store = new VaultStore({ dbPath, now: () => clock });
    stores.push(store);
    return store;
  }

  /** A second connection on the same file, to watch for commits the store makes. */
  function watcher() {
    const db = new (requireNodeSqlite().DatabaseSync)(dbPath);
    handles.push(db);
    return {
      dataVersion: () => (db.prepare("PRAGMA data_version").get() as { data_version: number }).data_version,
      freePages: () => (db.prepare("PRAGMA freelist_count").get() as { freelist_count: number }).freelist_count,
      rows: () =>
        db.prepare("SELECT action, outcome, timestamp FROM vault_audit ORDER BY timestamp, action").all() as Array<{
          action: string;
          outcome: string;
          timestamp: number;
        }>,
    };
  }

  function write(store: VaultStore, at: number, action: string, outcome: "allowed" | "denied" | "error" = "allowed") {
    clock = at;
    store.appendAudit({ action, context: integration, outcome, itemId: "item-1" });
    clock = NOW;
  }

  it("removes the read and resolve rows older than 72 hours and keeps every other row", async () => {
    const store = open();
    const old = NOW - 100 * HOUR;
    for (const action of ["integration_use", "integration_use", "get_use", "lease_consume", "item_list"]) {
      write(store, old, action);
    }
    write(store, old + 1, "capability_use:process-inspection");
    // Old rows that stay: refusals and errors of reads, writes, sharing, administration.
    write(store, old, "integration_use", "denied");
    write(store, old, "get_use", "error");
    for (const action of ["create", "replace", "grant", "revoke", "delete", "key_rewrap", "access_request"]) {
      write(store, old, action);
    }
    // Reads that are not yet 72 hours old stay.
    write(store, NOW - VAULT_READ_AUDIT_RETENTION_MS, "integration_use");
    write(store, NOW - 71 * HOUR, "integration_use");
    write(store, NOW - HOUR, "get_use");

    const result = await trimVaultReadAudit({ store, now: () => NOW, pause: noPause });

    expect(result).toMatchObject({ deleted: 6, complete: true });
    expect(watcher().rows()).toEqual([
      { action: "access_request", outcome: "allowed", timestamp: old },
      { action: "create", outcome: "allowed", timestamp: old },
      { action: "delete", outcome: "allowed", timestamp: old },
      { action: "get_use", outcome: "error", timestamp: old },
      { action: "grant", outcome: "allowed", timestamp: old },
      { action: "integration_use", outcome: "denied", timestamp: old },
      { action: "key_rewrap", outcome: "allowed", timestamp: old },
      { action: "replace", outcome: "allowed", timestamp: old },
      { action: "revoke", outcome: "allowed", timestamp: old },
      { action: "integration_use", outcome: "allowed", timestamp: NOW - VAULT_READ_AUDIT_RETENTION_MS },
      { action: "integration_use", outcome: "allowed", timestamp: NOW - 71 * HOUR },
      { action: "get_use", outcome: "allowed", timestamp: NOW - HOUR },
    ]);
  });

  it("with nothing to delete, commits nothing, not even to give back free pages", async () => {
    const store = open();
    const old = NOW - 100 * HOUR;
    for (let n = 0; n < 600; n++) {
      write(store, old + n, "integration_use");
    }
    write(store, old, "integration_use", "denied");
    write(store, old, "create");
    write(store, NOW - HOUR, "integration_use");
    // An earlier pass deleted and kept its free pages for new rows.
    await trimVaultReadAudit({ store, now: () => NOW, pause: noPause, reclaim: { stepPages: 8, keepPages: 1e9 } });
    const watch = watcher();
    expect(watch.freePages()).toBeGreaterThan(8);
    const before = watch.dataVersion();

    const result = await trimVaultReadAudit({
      store,
      now: () => NOW,
      pause: noPause,
      reclaim: { stepPages: 8, keepPages: 0 },
    });

    expect(result).toMatchObject({ deleted: 0, reclaimedPages: 0, complete: true });
    expect(watch.dataVersion()).toBe(before);
    expect(watch.rows()).toHaveLength(3);
  });

  it("starts the next pass where the last one stopped: one query over an empty window, and no commit", async () => {
    const store = open();
    for (let n = 0; n < 40; n++) {
      write(store, NOW - 100 * HOUR + n, n % 4 === 0 ? "create" : "integration_use");
    }
    const first = await trimVaultReadAudit({ store, now: () => NOW, pause: noPause });
    expect(first).toMatchObject({ deleted: 30, complete: true });
    const watch = watcher();
    const before = watch.dataVersion();

    const batch = vi.spyOn(store, "trimReadAuditBatch");
    const second = await trimVaultReadAudit({ store, now: () => NOW + HOUR, after: first.resumeFrom, pause: noPause });

    expect(second).toMatchObject({ deleted: 0, scanned: 0, batches: 1 });
    expect(batch).toHaveBeenCalledOnce();
    expect(watch.dataVersion()).toBe(before);
  });

  it("trims every row of a millisecond that spans batches, and reads each kept row once", async () => {
    const store = open();
    const old = NOW - 100 * HOUR;
    // More kept rows in one millisecond than a batch holds, then reads in the same millisecond.
    for (let n = 0; n < 600; n++) {
      write(store, old, "grant");
    }
    for (let n = 0; n < 600; n++) {
      write(store, old, "integration_use");
    }

    const result = await trimVaultReadAudit({ store, now: () => NOW });

    expect(result).toMatchObject({ deleted: 600, scanned: 1_200, complete: true });
    expect(
      new Set(
        watcher()
          .rows()
          .map((row) => row.action),
      ),
    ).toEqual(new Set(["grant"]));
  });

  it("deletes in bounded batches and gives the event loop a turn between every two", async () => {
    const store = open();
    for (let n = 0; n < 2_400; n++) {
      write(store, NOW - 100 * HOUR + n, n % 10 === 0 ? "grant" : "integration_use");
    }
    const events: string[] = [];
    const limits: number[] = [];
    const target: VaultAuditTrimTarget = {
      trimReadAuditBatch: (input) => {
        events.push("batch");
        limits.push(input.limit);
        const batch = store.trimReadAuditBatch(input);
        expect(batch.deleted).toBeLessThanOrEqual(input.limit);
        return batch;
      },
      reclaimFreePages: (input) => store.reclaimFreePages(input),
    };
    // A turn of the event loop, recorded every time one comes round while the pass runs.
    let running = true;
    const turn = (): void => {
      events.push("turn");
      if (running) {
        setImmediate(turn);
      }
    };
    setImmediate(turn);

    // The production pause between batches, not a stand-in. The turn loop
    // stops whatever happens, so a failure here cannot spin into later tests.
    const result = await trimVaultReadAudit({ store: target, now: () => NOW }).finally(() => {
      running = false;
    });

    expect(result.deleted).toBe(2_160);
    expect(result.batches).toBeGreaterThanOrEqual(3);
    expect(limits[0]).toBe(VAULT_AUDIT_TRIM_BATCH_ROWS.initial);
    expect(Math.max(...limits)).toBeLessThanOrEqual(VAULT_AUDIT_TRIM_BATCH_ROWS.max);
    const batchesOnly = events.join(" ").split("batch").slice(1, -1);
    expect(batchesOnly.length).toBe(result.batches - 1);
    for (const between of batchesOnly) {
      expect(between).toContain("turn");
    }
  });

  it("makes its batches smaller when each one takes longer than its share of the loop", async () => {
    const store = open();
    for (let n = 0; n < 1_000; n++) {
      write(store, NOW - 100 * HOUR + n, "integration_use");
    }
    const limits: number[] = [];
    let elapsed = 0;
    const target: VaultAuditTrimTarget = {
      trimReadAuditBatch: (input) => {
        limits.push(input.limit);
        elapsed += 100; // every batch "takes" 100 ms, five times the target
        return store.trimReadAuditBatch(input);
      },
      reclaimFreePages: (input) => store.reclaimFreePages(input),
    };

    await trimVaultReadAudit({ store: target, now: () => NOW, clock: () => elapsed, pause: noPause });

    expect(limits.slice(0, 3)).toEqual([500, 100, VAULT_AUDIT_TRIM_BATCH_ROWS.min]);
  });

  it("stops between batches when the gateway stops it", async () => {
    const store = open();
    for (let n = 0; n < 1_500; n++) {
      write(store, NOW - 100 * HOUR + n, "integration_use");
    }
    let batches = 0;
    const result = await trimVaultReadAudit({
      store,
      now: () => NOW,
      pause: async () => {
        batches += 1;
      },
      shouldContinue: () => batches < 1,
    });
    expect(result).toMatchObject({ complete: false, batches: 1, deleted: 500 });
  });

  it("gives freed pages back in steps on a vault created with incremental auto-vacuum", async () => {
    const store = open();
    for (let n = 0; n < 3_000; n++) {
      write(store, NOW - 100 * HOUR + n, "integration_use");
    }
    const pages = () => {
      const db = new (requireNodeSqlite().DatabaseSync)(dbPath);
      try {
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        return (db.prepare("PRAGMA page_count").get() as { page_count: number }).page_count;
      } finally {
        db.close();
      }
    };
    const before = pages();
    const steps: number[] = [];
    const target: VaultAuditTrimTarget = {
      trimReadAuditBatch: (input) => store.trimReadAuditBatch(input),
      reclaimFreePages: (input) => {
        const step = store.reclaimFreePages(input);
        expect(step.autoVacuum).toBe("incremental");
        steps.push(step.reclaimedPages);
        return step;
      },
    };

    const result = await trimVaultReadAudit({
      store: target,
      now: () => NOW,
      pause: noPause,
      reclaim: { stepPages: 8, keepPages: 0 },
    });

    expect(result.deleted).toBe(3_000);
    expect(result.reclaimedPages).toBeGreaterThan(16);
    expect(Math.max(...steps)).toBeLessThanOrEqual(8);
    expect(pages()).toBeLessThanOrEqual(before - result.reclaimedPages);
  });

  it("on an older vault without auto-vacuum, deletes and leaves the free pages for new rows", async () => {
    const legacy = new (requireNodeSqlite().DatabaseSync)(dbPath);
    legacy.exec("CREATE TABLE vault_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    legacy.close();
    const store = open();
    for (let n = 0; n < 500; n++) {
      write(store, NOW - 100 * HOUR + n, "integration_use");
    }
    const result = await trimVaultReadAudit({ store, now: () => NOW, pause: noPause });
    expect(result).toMatchObject({ deleted: 500, reclaimedPages: 0 });
    expect(store.reclaimFreePages({ maxPages: 8, keepPages: 0 })).toMatchObject({
      autoVacuum: "none",
      reclaimedPages: 0,
    });
  });
});

describe("the scheduled vault read-audit trim", () => {
  let root: string | undefined;

  afterEach(() => {
    stopVaultAuditTrimSweepForTests();
    closeVaultRuntimeForTests();
    vi.useRealTimers();
    if (root) {
      fs.rmSync(root, { recursive: true, force: true });
    }
    root = undefined;
  });

  it("waits 30 minutes before the first pass and 6 hours after each, plus a different draw each time", () => {
    const draws = [0, 0.25, 0.5, 0.999, 1];
    const first = draws.map((draw) => vaultAuditTrimDelayMs(false, () => draw));
    const later = draws.map((draw) => vaultAuditTrimDelayMs(true, () => draw));
    for (const delay of first) {
      expect(delay).toBeGreaterThanOrEqual(30 * MINUTE);
      expect(delay).toBeLessThanOrEqual(VAULT_AUDIT_TRIM_READY_MS + VAULT_AUDIT_TRIM_JITTER_MS);
    }
    for (const delay of later) {
      expect(delay).toBeGreaterThanOrEqual(6 * HOUR);
      expect(delay).toBeLessThanOrEqual(VAULT_AUDIT_TRIM_INTERVAL_MS + VAULT_AUDIT_TRIM_JITTER_MS);
    }
    expect(new Set(first).size).toBe(draws.length);
    expect(new Set(later).size).toBe(draws.length);
  });

  it("makes no pass at boot, nor until the gateway has been ready for 30 minutes", async () => {
    vi.useFakeTimers({ now: 0 });
    let readySince: number | null = null;
    const sweep = vi.fn(async () => undefined);
    startVaultAuditTrimSweep({ random: () => 0, readySinceMs: () => readySince, sweep });
    expect(sweep).not.toHaveBeenCalled();
    // Hours without readiness: nothing.
    await vi.advanceTimersByTimeAsync(5 * HOUR);
    expect(sweep).not.toHaveBeenCalled();
    // Ready five minutes from now: the next tick finds it ready for 25 minutes only.
    readySince = Date.now() + 5 * MINUTE;
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(sweep).not.toHaveBeenCalled();
    // The tick after finds it ready for 55 minutes: the first pass.
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(sweep).toHaveBeenCalledOnce();
  });

  it("passes about every 6 hours once ready, on a cadence drawn afresh each time", async () => {
    vi.useFakeTimers({ now: 0 });
    const draws = [0.9, 0.1, 0.6, 0.3, 0.8, 0.2];
    let next = 0;
    const passes: number[] = [];
    const sweep = vi.fn(async () => {
      passes.push(Date.now());
    });
    startVaultAuditTrimSweep({
      random: () => draws[next++ % draws.length],
      readySinceMs: () => -24 * HOUR,
      sweep,
    });
    await vi.advanceTimersByTimeAsync(40 * HOUR);
    expect(passes.length).toBeGreaterThanOrEqual(5);
    // The first pass comes 30 minutes plus its draw after the start, not 6 hours.
    expect(passes[0]).toBeGreaterThanOrEqual(VAULT_AUDIT_TRIM_READY_MS);
    expect(passes[0]).toBeLessThan(VAULT_AUDIT_TRIM_READY_MS + VAULT_AUDIT_TRIM_JITTER_MS);
    const gaps = passes.slice(1).map((at, index) => at - passes[index]);
    for (const gap of gaps) {
      expect(gap).toBeGreaterThanOrEqual(VAULT_AUDIT_TRIM_INTERVAL_MS);
      expect(gap).toBeLessThanOrEqual(VAULT_AUDIT_TRIM_INTERVAL_MS + VAULT_AUDIT_TRIM_JITTER_MS);
    }
    expect(new Set(gaps).size).toBeGreaterThan(1);
  });

  it("starts once however many times it is asked", async () => {
    vi.useFakeTimers({ now: 0 });
    const sweep = vi.fn(async () => undefined);
    for (let n = 0; n < 3; n++) {
      startVaultAuditTrimSweep({ random: () => 0, readySinceMs: () => -HOUR, sweep });
    }
    await vi.advanceTimersByTimeAsync(VAULT_AUDIT_TRIM_READY_MS);
    expect(sweep).toHaveBeenCalledOnce();
  });

  it("is started by the gateway's registrations as a timer, never run there", () => {
    // The wiring pin: every pin above passes while nothing starts the sweep.
    const install = fs.readFileSync(new URL("../gateway/player-one-registrations/install.ts", import.meta.url), "utf8");
    expect(install).toContain("startVaultAuditTrimSweep()");
    expect(install).not.toMatch(/runVaultAuditTrimSweep|trimVaultReadAudit/);
  });

  it("opens no vault the gateway has not opened", async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-audit-trim-runtime-"));
    setVaultRuntimeOptionsForTests({ dbPath: path.join(root, "vault.db"), env: { PLAYER_ONE_VAULT_AUTO_INIT: "0" } });
    await expect(runVaultAuditTrimSweep()).resolves.toBeUndefined();
    expect(fs.existsSync(path.join(root, "vault.db"))).toBe(false);
  });

  it("trims the open vault, and its next pass starts where this one stopped", async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-audit-trim-runtime-"));
    const dbPath = path.join(root, "vault.db");
    setVaultRuntimeOptionsForTests({ dbPath, env: { PLAYER_ONE_VAULT_AUTO_INIT: "0" } });
    await getVaultRuntimeStatus();
    const store = getOpenVaultStoreForMaintenance();
    expect(store).toBeDefined();
    const old = Date.now() - 100 * HOUR;
    const db = new (requireNodeSqlite().DatabaseSync)(dbPath);
    const insert = db.prepare(
      `INSERT INTO vault_audit (id, timestamp, item_id, action, principal_type, principal_id, consumer, outcome)
       VALUES (?, ?, 'item-1', ?, 'integration', 'provider-auth', 'provider-auth', 'allowed')`,
    );
    for (const [n, action] of ["integration_use", "integration_use", "get_use", "create"].entries()) {
      insert.run(`row-${n}`, old + n, action);
    }
    db.close();

    await expect(runVaultAuditTrimSweep()).resolves.toMatchObject({ deleted: 3, complete: true });
    const batch = vi.spyOn(store!, "trimReadAuditBatch");
    await expect(runVaultAuditTrimSweep()).resolves.toMatchObject({ deleted: 0, scanned: 0, batches: 1 });
    expect(batch).toHaveBeenCalledOnce();
    expect(store!.listAudit(10).map((record) => record.action)).toEqual(["create"]);
  });
});
