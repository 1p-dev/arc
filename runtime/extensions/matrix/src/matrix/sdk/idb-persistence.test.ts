import "fake-indexeddb/auto";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DeviceId,
  DeviceLists,
  initAsync,
  KeysUploadRequest,
  OlmMachine,
  UserId,
} from "@matrix-org/matrix-sdk-crypto-wasm";
import { IDBFactory as FakeIDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  IDB_FINGERPRINT_LIMIT,
  MatrixIdbSnapshotPersister,
  persistIdbToDisk,
  restoreIdbFromDisk,
  sweepStaleIdbSnapshotTempFiles,
} from "./idb-persistence.js";
import { LogService } from "./logger.js";

async function clearAllIndexedDbState(): Promise<void> {
  const databases = await indexedDB.databases();
  await Promise.all(
    databases
      .map((entry) => entry.name)
      .filter((name): name is string => Boolean(name))
      .map(
        (name) =>
          new Promise<void>((resolve, reject) => {
            const req = indexedDB.deleteDatabase(name);
            req.onsuccess = () => resolve();
            req.onerror = () => reject(req.error);
            req.onblocked = () => resolve();
          }),
      ),
  );
}

async function seedDatabase(params: {
  name: string;
  version?: number;
  storeName: string;
  records: Array<{ key: IDBValidKey; value: unknown }>;
}): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.open(params.name, params.version ?? 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(params.storeName)) {
        db.createObjectStore(params.storeName);
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(params.storeName, "readwrite");
      const store = tx.objectStore(params.storeName);
      for (const record of params.records) {
        store.put(record.value, record.key);
      }
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  });
}

async function readDatabaseRecords(params: {
  name: string;
  version?: number;
  storeName: string;
}): Promise<Array<{ key: IDBValidKey; value: unknown }>> {
  return await new Promise((resolve, reject) => {
    const req = indexedDB.open(params.name, params.version ?? 1);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(params.storeName, "readonly");
      const store = tx.objectStore(params.storeName);
      const keysReq = store.getAllKeys();
      const valuesReq = store.getAll();
      let keys: IDBValidKey[] | null = null;
      let values: unknown[] | null = null;

      const maybeResolve = () => {
        if (!keys || !values) {
          return;
        }
        db.close();
        const resolvedValues = values;
        resolve(keys.map((key, index) => ({ key, value: resolvedValues[index] })));
      };

      keysReq.onsuccess = () => {
        keys = keysReq.result;
        maybeResolve();
      };
      valuesReq.onsuccess = () => {
        values = valuesReq.result;
        maybeResolve();
      };
      keysReq.onerror = () => reject(keysReq.error);
      valuesReq.onerror = () => reject(valuesReq.error);
    };
    req.onerror = () => reject(req.error);
  });
}

async function putRecord(params: { name: string; storeName: string; key: IDBValidKey; value: unknown }): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.open(params.name);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(params.storeName, "readwrite");
      tx.objectStore(params.storeName).put(params.value, params.key);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  });
}

async function openDatabase(name: string, upgrade?: (db: IDBDatabase) => void): Promise<IDBDatabase> {
  return await new Promise((resolve, reject) => {
    const req = indexedDB.open(name);
    req.onupgradeneeded = () => upgrade?.(req.result);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Runs one readwrite transaction and says how it ended. */
async function inTransaction(
  name: string,
  storeName: string,
  write: (store: IDBObjectStore, tx: IDBTransaction) => void,
): Promise<"complete" | "abort"> {
  const db = await openDatabase(name);
  try {
    return await new Promise((resolve) => {
      const tx = db.transaction(storeName, "readwrite");
      tx.oncomplete = () => resolve("complete");
      tx.onabort = () => resolve("abort");
      write(tx.objectStore(storeName), tx);
    });
  } finally {
    db.close();
  }
}

function keysOnDisk(snapshotPath: string, databaseName: string, storeName: string): unknown[] {
  return (recordsOnDisk(snapshotPath, databaseName, storeName) as Array<{ key: unknown }>).map((record) => record.key);
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Fails fast, rather than at the test timeout, when a persist never gets as far as its write. */
async function reachedWithin(promise: Promise<void>, what: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} never reached its write`)), 5_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function deleteDatabase(name: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase(name);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

type SnapshotOnDisk = Array<{
  name: string;
  version: number;
  stores: Array<{ name: string; records: Array<{ key: IDBValidKey; value: unknown }> }>;
}>;

function readSnapshot(snapshotPath: string): SnapshotOnDisk {
  return JSON.parse(fs.readFileSync(snapshotPath, "utf8")) as SnapshotOnDisk;
}

function recordsOnDisk(snapshotPath: string, databaseName: string, storeName: string): unknown[] {
  const database = readSnapshot(snapshotPath).find((entry) => entry.name === databaseName);
  return database?.stores.find((store) => store.name === storeName)?.records ?? [];
}

const OWN_DB = "player-one-matrix-test::matrix-sdk-crypto";
const OWN_META_DB = "player-one-matrix-test::matrix-sdk-crypto-meta";
const OTHER_DB = "other-prefix::matrix-sdk-crypto";

describe("Matrix IndexedDB persistence", () => {
  let tmpDir: string;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "matrix-idb-persist-"));
    warnSpy = vi.spyOn(LogService, "warn").mockImplementation(() => {});
    await clearAllIndexedDbState();
  });

  afterEach(async () => {
    warnSpy.mockRestore();
    await clearAllIndexedDbState();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("persists and restores database contents for the selected prefix", async () => {
    const snapshotPath = path.join(tmpDir, "crypto-idb-snapshot.json");
    await seedDatabase({
      name: "player-one-matrix-test::matrix-sdk-crypto",
      storeName: "sessions",
      records: [{ key: "room-1", value: { session: "abc123" } }],
    });
    await seedDatabase({
      name: "other-prefix::matrix-sdk-crypto",
      storeName: "sessions",
      records: [{ key: "room-2", value: { session: "should-not-restore" } }],
    });

    await persistIdbToDisk({
      snapshotPath,
      databasePrefix: "player-one-matrix-test",
    });
    expect(fs.existsSync(snapshotPath)).toBe(true);

    const mode = fs.statSync(snapshotPath).mode & 0o777;
    expect(mode).toBe(0o600);

    await clearAllIndexedDbState();

    const restored = await restoreIdbFromDisk(snapshotPath);
    expect(restored).toBe(true);

    const restoredRecords = await readDatabaseRecords({
      name: "player-one-matrix-test::matrix-sdk-crypto",
      storeName: "sessions",
    });
    expect(restoredRecords).toEqual([{ key: "room-1", value: { session: "abc123" } }]);

    const dbs = await indexedDB.databases();
    expect(dbs.some((entry) => entry.name === "other-prefix::matrix-sdk-crypto")).toBe(false);
  });

  it("returns false and logs a warning for malformed snapshots", async () => {
    const snapshotPath = path.join(tmpDir, "bad-snapshot.json");
    fs.writeFileSync(snapshotPath, JSON.stringify([{ nope: true }]), "utf8");

    const restored = await restoreIdbFromDisk(snapshotPath);
    expect(restored).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(
      "IdbPersistence",
      expect.stringContaining(`Failed to restore IndexedDB snapshot from ${snapshotPath}:`),
      expect.any(Error),
    );
  });

  it("returns false for empty snapshot payloads without restoring databases", async () => {
    const snapshotPath = path.join(tmpDir, "empty-snapshot.json");
    fs.writeFileSync(snapshotPath, JSON.stringify([]), "utf8");

    const restored = await restoreIdbFromDisk(snapshotPath);
    expect(restored).toBe(false);

    const dbs = await indexedDB.databases();
    expect(dbs).toEqual([]);
  });
});

describe("MatrixIdbSnapshotPersister", () => {
  let tmpDir: string;
  let snapshotPath: string;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  const seedOwnDatabase = () =>
    seedDatabase({ name: OWN_DB, storeName: "sessions", records: [{ key: "room-1", value: { session: "abc123" } }] });

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "matrix-idb-persister-"));
    snapshotPath = path.join(tmpDir, "crypto-idb-snapshot.json");
    warnSpy = vi.spyOn(LogService, "warn").mockImplementation(() => {});
    await clearAllIndexedDbState();
  });

  afterEach(async () => {
    // A write the tracker could not account for would turn every later check
    // in this file into a persist, so name the test that caused it.
    expect(warnSpy).not.toHaveBeenCalledWith(
      "IdbPersistence",
      expect.stringContaining("Lost track"),
      expect.anything(),
    );
    vi.restoreAllMocks();
    await clearAllIndexedDbState();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("skips the dump and the write when nothing changed, but persist() still writes", async () => {
    await seedOwnDatabase();
    const persister = new MatrixIdbSnapshotPersister({ snapshotPath, databasePrefix: "player-one-matrix-test" });
    expect(await persister.persist()).toBe("written");
    const databasesSpy = vi.spyOn(indexedDB, "databases");
    const renameSpy = vi.spyOn(fs.promises, "rename");

    expect(persister.hasUnpersistedChanges()).toBe(false);
    expect(await persister.persistIfChanged()).toBe("unchanged");
    expect(databasesSpy).not.toHaveBeenCalled();
    expect(renameSpy).not.toHaveBeenCalled();

    // The final persist on stop does not ask whether anything changed.
    expect(await persister.persist()).toBe("written");
    expect(renameSpy).toHaveBeenCalledTimes(1);
    expect(recordsOnDisk(snapshotPath, OWN_DB, "sessions")).toEqual([{ key: "room-1", value: { session: "abc123" } }]);
  });

  it("writes the snapshot again when another writer replaced or removed it, though the store did not change", async () => {
    const infoSpy = vi.spyOn(LogService, "info").mockImplementation(() => {});
    await seedOwnDatabase();
    const persister = new MatrixIdbSnapshotPersister({ snapshotPath, databasePrefix: "player-one-matrix-test" });
    expect(await persister.persist()).toBe("written");
    const ours = fs.readFileSync(snapshotPath, "utf8");
    const replacedMessage = expect.stringContaining(`The crypto snapshot at ${snapshotPath} was replaced`);

    // A one-off client in another process (a CLI command for the same
    // account) restored an older snapshot and renames its own copy over ours.
    const theirs = path.join(tmpDir, "theirs.tmp");
    fs.writeFileSync(theirs, JSON.stringify([{ name: OWN_DB, version: 1, stores: [] }]), { mode: 0o600 });
    fs.renameSync(theirs, snapshotPath);
    expect(persister.hasUnpersistedChanges()).toBe(false);
    expect(await persister.persistIfChanged()).toBe("written");
    expect(fs.readFileSync(snapshotPath, "utf8")).toBe(ours);
    expect(infoSpy).toHaveBeenCalledWith("IdbPersistence", replacedMessage);
    // Put back, the file is ours again, and the next tick has nothing to do.
    expect(await persister.persistIfChanged()).toBe("unchanged");

    // Written over in place, keeping the inode.
    fs.writeFileSync(snapshotPath, "[]");
    expect(await persister.persistIfChanged()).toBe("written");
    expect(fs.readFileSync(snapshotPath, "utf8")).toBe(ours);
    expect(await persister.persistIfChanged()).toBe("unchanged");

    fs.rmSync(snapshotPath);
    expect(await persister.persistIfChanged()).toBe("written");
    expect(fs.readFileSync(snapshotPath, "utf8")).toBe(ours);
    expect(fs.statSync(snapshotPath).mode & 0o777).toBe(0o600);
    expect(infoSpy).toHaveBeenCalledWith(
      "IdbPersistence",
      expect.stringContaining(`The crypto snapshot at ${snapshotPath} was removed`),
    );
    expect(await persister.persistIfChanged()).toBe("unchanged");
    expect(infoSpy).toHaveBeenCalledTimes(3);
  });

  it("logs a snapshot that keeps being replaced once, and writes it again on every tick", async () => {
    const infoSpy = vi.spyOn(LogService, "info").mockImplementation(() => {});
    await seedOwnDatabase();
    const persister = new MatrixIdbSnapshotPersister({ snapshotPath, databasePrefix: "player-one-matrix-test" });
    expect(await persister.persist()).toBe("written");
    for (let i = 0; i < 3; i += 1) {
      fs.rmSync(snapshotPath);
      expect(await persister.persistIfChanged()).toBe("written");
    }
    expect(infoSpy).toHaveBeenCalledTimes(1);
  });

  it("logs a replacement found after ticks that wrote changes, and one found on a tick that has changes too", async () => {
    const infoSpy = vi.spyOn(LogService, "info").mockImplementation(() => {});
    await seedOwnDatabase();
    const persister = new MatrixIdbSnapshotPersister({ snapshotPath, databasePrefix: "player-one-matrix-test" });
    expect(await persister.persist()).toBe("written");
    const theirs = path.join(tmpDir, "theirs.tmp");
    const replace = () => {
      fs.writeFileSync(theirs, JSON.stringify([{ name: OWN_DB, version: 1, stores: [] }]), { mode: 0o600 });
      fs.renameSync(theirs, snapshotPath);
    };
    let room = 1;
    const change = async () => {
      room += 1;
      await putRecord({ name: OWN_DB, storeName: "sessions", key: `room-${room}`, value: { session: `s-${room}` } });
    };

    replace();
    expect(await persister.persistIfChanged()).toBe("written");
    expect(infoSpy).toHaveBeenCalledTimes(1);
    // Ticks that write changes leave this persister's own file in place.
    for (let i = 0; i < 3; i += 1) {
      await change();
      expect(await persister.persistIfChanged()).toBe("written");
    }
    expect(infoSpy).toHaveBeenCalledTimes(1);

    // A second replacement, found on a quiet tick, is a new one.
    replace();
    expect(persister.hasUnpersistedChanges()).toBe(false);
    expect(await persister.persistIfChanged()).toBe("written");
    expect(infoSpy).toHaveBeenCalledTimes(2);

    // A third, found on a tick that has a change of its own to write, after a
    // tick that found this persister's file and so ended the second run.
    await change();
    expect(await persister.persistIfChanged()).toBe("written");
    replace();
    await change();
    expect(await persister.persistIfChanged()).toBe("written");
    expect(infoSpy).toHaveBeenCalledTimes(3);
    expect(keysOnDisk(snapshotPath, OWN_DB, "sessions")).toEqual(
      Array.from({ length: room }, (_, index) => `room-${index + 1}`),
    );
    expect(await persister.persistIfChanged()).toBe("unchanged");
    expect(infoSpy).toHaveBeenCalledTimes(3);
  });

  it("writes the snapshot again when it cannot stat it", async () => {
    await seedOwnDatabase();
    const persister = new MatrixIdbSnapshotPersister({ snapshotPath, databasePrefix: "player-one-matrix-test" });
    expect(await persister.persist()).toBe("written");
    vi.spyOn(fs.promises, "lstat").mockRejectedValueOnce(
      Object.assign(new Error("EACCES: permission denied, lstat"), { code: "EACCES" }),
    );
    expect(await persister.persistIfChanged()).toBe("written");
    expect(await persister.persistIfChanged()).toBe("unchanged");
  });

  it("checks no file after a persist that found nothing to write", async () => {
    const persister = new MatrixIdbSnapshotPersister({ snapshotPath, databasePrefix: "player-one-matrix-test" });
    expect(await persister.persist()).toBe("empty");
    const lstatSpy = vi.spyOn(fs.promises, "lstat");
    expect(await persister.persistIfChanged()).toBe("unchanged");
    expect(lstatSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(snapshotPath)).toBe(false);
  });

  it("persists on every tick, and says why once, when the global indexedDB is not the one it watches", async () => {
    await seedOwnDatabase();
    const persister = new MatrixIdbSnapshotPersister({ snapshotPath, databasePrefix: "player-one-matrix-test" });
    expect(await persister.persist()).toBe("written");
    expect(persister.hasUnpersistedChanges()).toBe(false);

    vi.stubGlobal("indexedDB", new FakeIDBFactory());
    try {
      expect(persister.hasUnpersistedChanges()).toBe(true);
      expect(persister.hasUnpersistedChanges()).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
    const notWatched = (warnSpy.mock.calls as unknown[][]).filter(
      ([, message]) =>
        typeof message === "string" &&
        message.startsWith("The global indexedDB is not the fake-indexeddb whose writes are tracked"),
    );
    expect(notWatched).toHaveLength(1);
    expect(persister.hasUnpersistedChanges()).toBe(false);
  });

  it("writes once after a change to its own databases, and ignores another account's", async () => {
    await seedOwnDatabase();
    await seedDatabase({ name: OTHER_DB, storeName: "sessions", records: [] });
    const persister = new MatrixIdbSnapshotPersister({ snapshotPath, databasePrefix: "player-one-matrix-test" });
    await persister.persist();

    await putRecord({ name: OTHER_DB, storeName: "sessions", key: "room-9", value: { session: "theirs" } });
    expect(await persister.persistIfChanged()).toBe("unchanged");

    await putRecord({ name: OWN_DB, storeName: "sessions", key: "room-2", value: { session: "def456" } });
    expect(persister.hasUnpersistedChanges()).toBe(true);
    expect(await persister.persistIfChanged()).toBe("written");
    expect(recordsOnDisk(snapshotPath, OWN_DB, "sessions")).toEqual([
      { key: "room-1", value: { session: "abc123" } },
      { key: "room-2", value: { session: "def456" } },
    ]);
    expect(readSnapshot(snapshotPath).map((entry) => entry.name)).toEqual([OWN_DB]);

    expect(await persister.persistIfChanged()).toBe("unchanged");
  });

  it("counts a schema upgrade and a deleted database as changes", async () => {
    await seedOwnDatabase();
    await seedDatabase({ name: OWN_META_DB, storeName: "meta", records: [] });
    const persister = new MatrixIdbSnapshotPersister({ snapshotPath, databasePrefix: "player-one-matrix-test" });
    await persister.persist();

    // An upgrade alone, with no readwrite transaction after it.
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(OWN_META_DB, 2);
      req.onupgradeneeded = () => req.result.createObjectStore("migrations");
      req.onsuccess = () => {
        req.result.close();
        resolve();
      };
      req.onerror = () => reject(req.error);
    });
    expect(await persister.persistIfChanged()).toBe("written");
    expect(readSnapshot(snapshotPath).find((entry) => entry.name === OWN_META_DB)?.version).toBe(2);

    await deleteDatabase(OWN_META_DB);
    expect(await persister.persistIfChanged()).toBe("written");
    expect(readSnapshot(snapshotPath).map((entry) => entry.name)).toEqual([OWN_DB]);
  });

  it("forgets a database's digests when an upgrade drops and recreates a store, so a record written back counts", async () => {
    // Constructed first, so the seeded record is digested.
    const persister = new MatrixIdbSnapshotPersister({ snapshotPath, databasePrefix: "player-one-matrix-test" });
    await seedOwnDatabase();
    expect(await persister.persist()).toBe("written");

    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(OWN_DB, 2);
      req.onupgradeneeded = () => {
        req.result.deleteObjectStore("sessions");
        req.result.createObjectStore("sessions");
      };
      req.onsuccess = () => {
        req.result.close();
        resolve();
      };
      req.addEventListener("error", () => reject(req.error));
    });
    expect(await persister.persistIfChanged()).toBe("written");
    expect(recordsOnDisk(snapshotPath, OWN_DB, "sessions")).toEqual([]);

    // The value it held before the upgrade: still a change from what is stored.
    await putRecord({ name: OWN_DB, storeName: "sessions", key: "room-1", value: { session: "abc123" } });
    expect(await persister.persistIfChanged()).toBe("written");
    expect(recordsOnDisk(snapshotPath, OWN_DB, "sessions")).toEqual([{ key: "room-1", value: { session: "abc123" } }]);
  });

  it("forgets a database's digests when the restore loads it, so a record written back counts", async () => {
    const persister = new MatrixIdbSnapshotPersister({ snapshotPath, databasePrefix: "player-one-matrix-test" });
    await seedDatabase({
      name: OWN_DB,
      storeName: "sessions",
      records: [{ key: "room-1", value: { session: "old" } }],
    });
    expect(await persister.persist()).toBe("written");
    await putRecord({ name: OWN_DB, storeName: "sessions", key: "room-1", value: { session: "new" } });

    // The bulk load puts "old" back without digesting it.
    expect(await restoreIdbFromDisk(snapshotPath)).toBe(true);
    expect(await readDatabaseRecords({ name: OWN_DB, storeName: "sessions" })).toEqual([
      { key: "room-1", value: { session: "old" } },
    ]);
    expect(await persister.persist()).toBe("written");

    await putRecord({ name: OWN_DB, storeName: "sessions", key: "room-1", value: { session: "new" } });
    expect(await persister.persistIfChanged()).toBe("written");
    expect(recordsOnDisk(snapshotPath, OWN_DB, "sessions")).toEqual([{ key: "room-1", value: { session: "new" } }]);
  });

  it("keeps digests for the most recently written records only, and counts one that dropped out as changed", async () => {
    const persister = new MatrixIdbSnapshotPersister({ snapshotPath, databasePrefix: "player-one-matrix-test" });
    const value = (index: number) => ({ session: `s-${index}` });
    await seedDatabase({
      name: OWN_DB,
      storeName: "sessions",
      records: Array.from({ length: IDB_FINGERPRINT_LIMIT + 1 }, (_, index) => ({
        key: `room-${index}`,
        value: value(index),
      })),
    });
    expect(await persister.persist()).toBe("written");

    // The newest record's digest is held, so writing it back unchanged does not count.
    const newest = IDB_FINGERPRINT_LIMIT;
    await putRecord({ name: OWN_DB, storeName: "sessions", key: `room-${newest}`, value: value(newest) });
    expect(await persister.persistIfChanged()).toBe("unchanged");
    // The oldest one's dropped out, so the same write back counts.
    await putRecord({ name: OWN_DB, storeName: "sessions", key: "room-0", value: value(0) });
    expect(await persister.persistIfChanged()).toBe("written");
  });

  it("leaves a tick that finds a persist running to that persist", async () => {
    await seedOwnDatabase();
    const persister = new MatrixIdbSnapshotPersister({ snapshotPath, databasePrefix: "player-one-matrix-test" });
    const running = persister.persist();
    expect(await persister.persistIfChanged()).toBe("busy");
    expect(await running).toBe("written");
  });

  it.skipIf(process.platform === "win32")("creates the snapshot owner-only from its first byte", async () => {
    await seedOwnDatabase();
    const realOpen = fs.promises.open.bind(fs.promises);
    const modesAtCreation: number[] = [];
    vi.spyOn(fs.promises, "open").mockImplementation(async (...args: Parameters<typeof fs.promises.open>) => {
      const handle = await realOpen(...args);
      modesAtCreation.push((await handle.stat()).mode & 0o777);
      return handle;
    });

    const persister = new MatrixIdbSnapshotPersister({ snapshotPath, databasePrefix: "player-one-matrix-test" });
    expect(await persister.persist()).toBe("written");

    expect(modesAtCreation).toEqual([0o600]);
    expect(fs.statSync(snapshotPath).mode & 0o777).toBe(0o600);
  });

  it("leaves the previous snapshot intact when a write fails, and persists the change on the next tick", async () => {
    await seedOwnDatabase();
    const persister = new MatrixIdbSnapshotPersister({ snapshotPath, databasePrefix: "player-one-matrix-test" });
    await persister.persist();
    const previous = fs.readFileSync(snapshotPath, "utf8");
    await putRecord({ name: OWN_DB, storeName: "sessions", key: "room-2", value: { session: "def456" } });

    // The disk fills part way through the write.
    const realOpen = fs.promises.open.bind(fs.promises);
    const openSpy = vi
      .spyOn(fs.promises, "open")
      .mockImplementation(async (...args: Parameters<typeof fs.promises.open>) => {
        const handle = await realOpen(...args);
        handle.writeFile = (async (data: string) => {
          await handle.write(String(data).slice(0, 16));
          throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
        }) as typeof handle.writeFile;
        return handle;
      });

    expect(await persister.persistIfChanged()).toBe("failed");
    expect(fs.readFileSync(snapshotPath, "utf8")).toBe(previous);
    expect(fs.readdirSync(tmpDir)).toEqual(["crypto-idb-snapshot.json"]);
    expect(warnSpy).toHaveBeenCalledWith("IdbPersistence", "Failed to persist IndexedDB snapshot:", expect.any(Error));

    openSpy.mockRestore();
    expect(persister.hasUnpersistedChanges()).toBe(true);
    expect(await persister.persistIfChanged()).toBe("written");
    expect(recordsOnDisk(snapshotPath, OWN_DB, "sessions")).toEqual([
      { key: "room-1", value: { session: "abc123" } },
      { key: "room-2", value: { session: "def456" } },
    ]);
  });

  it("does not count a transaction that leaves every record as it was, nor one that is rolled back", async () => {
    const persister = new MatrixIdbSnapshotPersister({ snapshotPath, databasePrefix: "player-one-matrix-test" });
    await seedOwnDatabase();
    expect(await persister.persist()).toBe("written");

    // What rust crypto commits on every quiet sync: a transaction that writes
    // nothing, and one that puts a record back exactly as it was.
    expect(await inTransaction(OWN_DB, "sessions", () => {})).toBe("complete");
    await putRecord({ name: OWN_DB, storeName: "sessions", key: "room-1", value: { session: "abc123" } });
    expect(persister.hasUnpersistedChanges()).toBe(false);
    expect(await persister.persistIfChanged()).toBe("unchanged");

    // A rolled-back write changed nothing, and the value it tried to write is
    // still a change when it does land.
    const rolledBack = await inTransaction(OWN_DB, "sessions", (store, tx) => {
      store.put({ session: "second" }, "room-1");
      tx.abort();
    });
    expect(rolledBack).toBe("abort");
    expect(await persister.persistIfChanged()).toBe("unchanged");
    await putRecord({ name: OWN_DB, storeName: "sessions", key: "room-1", value: { session: "second" } });
    expect(await persister.persistIfChanged()).toBe("written");
    expect(recordsOnDisk(snapshotPath, OWN_DB, "sessions")).toEqual([{ key: "room-1", value: { session: "second" } }]);
  });

  it("tells records apart by key: keys taken from the value, compound keys and binary keys", async () => {
    const persister = new MatrixIdbSnapshotPersister({ snapshotPath, databasePrefix: "player-one-matrix-test" });
    const db = await openDatabase(OWN_DB, (upgrade) => {
      upgrade.createObjectStore("byId", { keyPath: "id" });
      upgrade.createObjectStore("compound");
    });
    db.close();
    expect(await persister.persist()).toBe("written");
    const tick = async (storeName: string, write: (store: IDBObjectStore) => void) => {
      expect(await inTransaction(OWN_DB, storeName, write)).toBe("complete");
      return await persister.persistIfChanged();
    };

    expect(await tick("byId", (store) => store.put({ id: "a", value: 1 }))).toBe("written");
    expect(await tick("byId", (store) => store.put({ id: "a", value: 1 }))).toBe("unchanged");
    expect(await tick("byId", (store) => store.put({ id: "a", value: 2 }))).toBe("written");

    // The same value under a different key is a new record.
    expect(await tick("compound", (store) => store.put("same", ["room", 1]))).toBe("written");
    expect(await tick("compound", (store) => store.put("same", ["room", 1]))).toBe("unchanged");
    expect(await tick("compound", (store) => store.put("same", ["room", 2]))).toBe("written");
    expect(await tick("compound", (store) => store.put("same", new Uint8Array([1, 2])))).toBe("written");
    expect(await tick("compound", (store) => store.put("same", new Uint8Array([1, 3])))).toBe("written");
    expect(await tick("compound", (store) => store.add("same", "added"))).toBe("written");
    expect(keysOnDisk(snapshotPath, OWN_DB, "compound")).toHaveLength(5);
  });

  it("counts deletes, clears and cursor writes, and compares again after them", async () => {
    const persister = new MatrixIdbSnapshotPersister({ snapshotPath, databasePrefix: "player-one-matrix-test" });
    await seedOwnDatabase();
    expect(await persister.persist()).toBe("written");
    const tick = async (write: (store: IDBObjectStore) => void) => {
      expect(await inTransaction(OWN_DB, "sessions", write)).toBe("complete");
      return await persister.persistIfChanged();
    };
    const withCursor = (use: (cursor: IDBCursorWithValue) => void) => (store: IDBObjectStore) => {
      const request = store.openCursor();
      request.onsuccess = () => {
        if (request.result) {
          use(request.result);
        }
      };
    };

    expect(await tick((store) => store.delete("room-1"))).toBe("written");
    expect(await tick((store) => store.delete("room-1"))).toBe("unchanged");
    // Back as it was before the delete: still a change from what is stored.
    expect(await tick((store) => store.put({ session: "abc123" }, "room-1"))).toBe("written");
    expect(await tick((store) => store.clear())).toBe("written");
    expect(await tick((store) => store.put({ session: "abc123" }, "room-1"))).toBe("written");
    expect(await tick((store) => store.delete(IDBKeyRange.bound("room-0", "room-9")))).toBe("written");
    expect(await tick((store) => store.put({ session: "abc123" }, "room-1"))).toBe("written");

    expect(await tick(withCursor((cursor) => cursor.update({ session: "via-cursor" })))).toBe("written");
    expect(await tick(withCursor((cursor) => cursor.update({ session: "via-cursor" })))).toBe("unchanged");
    expect(await tick((store) => store.put({ session: "via-cursor" }, "room-1"))).toBe("unchanged");
    expect(await tick(withCursor((cursor) => cursor.delete()))).toBe("written");
    expect(await tick((store) => store.delete("room-1"))).toBe("unchanged");
    expect(recordsOnDisk(snapshotPath, OWN_DB, "sessions")).toEqual([]);
  });

  it("follows the writes of a cursor opened on an index to the index's object store", async () => {
    const persister = new MatrixIdbSnapshotPersister({ snapshotPath, databasePrefix: "player-one-matrix-test" });
    const db = await openDatabase(OWN_DB, (upgrade) => {
      upgrade.createObjectStore("byId", { keyPath: "id" }).createIndex("byRoom", "room");
    });
    db.close();
    expect(await inTransaction(OWN_DB, "byId", (store) => store.put({ id: "a", room: "r1", value: 1 }))).toBe(
      "complete",
    );
    expect(await persister.persist()).toBe("written");
    const tick = async (use: (cursor: IDBCursorWithValue) => void) => {
      const outcome = await inTransaction(OWN_DB, "byId", (store) => {
        const request = store.index("byRoom").openCursor();
        request.onsuccess = () => {
          if (request.result) {
            use(request.result);
          }
        };
      });
      expect(outcome).toBe("complete");
      return await persister.persistIfChanged();
    };

    expect(await tick((cursor) => cursor.update({ id: "a", room: "r1", value: 2 }))).toBe("written");
    expect(await tick((cursor) => cursor.update({ id: "a", room: "r1", value: 2 }))).toBe("unchanged");
    // The same record written through the store compares against the cursor's write.
    expect(await inTransaction(OWN_DB, "byId", (store) => store.put({ id: "a", room: "r1", value: 2 }))).toBe(
      "complete",
    );
    expect(await persister.persistIfChanged()).toBe("unchanged");
    expect(await tick((cursor) => cursor.delete())).toBe("written");
    expect(recordsOnDisk(snapshotPath, OWN_DB, "byId")).toEqual([]);
  });

  it("still counts a write that lands while a persist is running", async () => {
    await seedOwnDatabase();
    const persister = new MatrixIdbSnapshotPersister({ snapshotPath, databasePrefix: "player-one-matrix-test" });
    await persister.persist();
    await putRecord({ name: OWN_DB, storeName: "sessions", key: "room-2", value: { session: "def456" } });

    const realOpen = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, "open").mockImplementationOnce(async (...args: Parameters<typeof fs.promises.open>) => {
      // The dump has been taken by now, so this write is not in it.
      await putRecord({ name: OWN_DB, storeName: "sessions", key: "room-3", value: { session: "ghi789" } });
      return await realOpen(...args);
    });

    expect(await persister.persistIfChanged()).toBe("written");
    expect(keysOnDisk(snapshotPath, OWN_DB, "sessions")).toEqual(["room-1", "room-2"]);
    expect(persister.hasUnpersistedChanges()).toBe(true);
    expect(await persister.persistIfChanged()).toBe("written");
    expect(keysOnDisk(snapshotPath, OWN_DB, "sessions")).toEqual(["room-1", "room-2", "room-3"]);
  });

  it("queues the final persist behind a periodic one still running, so the newest dump is the one left", async () => {
    await seedOwnDatabase();
    const persister = new MatrixIdbSnapshotPersister({ snapshotPath, databasePrefix: "player-one-matrix-test" });
    await persister.persist();
    await putRecord({ name: OWN_DB, storeName: "sessions", key: "room-2", value: { session: "def456" } });

    const realOpen = fs.promises.open.bind(fs.promises);
    const reachedWrite = deferred();
    const releaseWrite = deferred();
    vi.spyOn(fs.promises, "open").mockImplementationOnce(async (...args: Parameters<typeof fs.promises.open>) => {
      reachedWrite.resolve();
      await releaseWrite.promise;
      return await realOpen(...args);
    });

    const periodic = persister.persistIfChanged();
    // The periodic dump is taken, without room-3, and its write is held.
    await reachedWithin(reachedWrite.promise, "the periodic persist");
    await putRecord({ name: OWN_DB, storeName: "sessions", key: "room-3", value: { session: "ghi789" } });
    const final = persister.persist();
    // A final persist that did not wait would be finished well inside this.
    await Promise.race([final, delay(250)]);
    releaseWrite.resolve();

    expect(await periodic).toBe("written");
    expect(await final).toBe("written");
    expect(keysOnDisk(snapshotPath, OWN_DB, "sessions")).toEqual(["room-1", "room-2", "room-3"]);
  });

  it.skipIf(process.platform === "win32")(
    "writes the snapshot owner-only where the filesystem refuses chmod",
    async () => {
      await seedOwnDatabase();
      const realOpen = fs.promises.open.bind(fs.promises);
      vi.spyOn(fs.promises, "open").mockImplementation(async (...args: Parameters<typeof fs.promises.open>) => {
        const handle = await realOpen(...args);
        handle.chmod = (async () => {
          throw Object.assign(new Error("EPERM: operation not permitted, fchmod"), { code: "EPERM" });
        }) as typeof handle.chmod;
        return handle;
      });

      const persister = new MatrixIdbSnapshotPersister({ snapshotPath, databasePrefix: "player-one-matrix-test" });
      expect(await persister.persist()).toBe("written");
      expect(recordsOnDisk(snapshotPath, OWN_DB, "sessions")).toEqual([
        { key: "room-1", value: { session: "abc123" } },
      ]);
      expect(fs.statSync(snapshotPath).mode & 0o777).toBe(0o600);
      expect(persister.hasUnpersistedChanges()).toBe(false);
    },
  );

  it("does not persist after a quiet rust crypto sync, and does after one that changes the account", async () => {
    await initAsync();
    const prefix = "player-one-matrix-olm";
    const persister = new MatrixIdbSnapshotPersister({ snapshotPath, databasePrefix: prefix });
    const machine = await OlmMachine.initialize(new UserId("@bot:example.org"), new DeviceId("BOTDEVICE"), prefix);
    try {
      expect(await persister.persist()).toBe("written");
      // Publish the device's keys, as the first sync after login does, and let
      // the account settle into the state a long-running client keeps.
      const upload = (await machine.outgoingRequests()).find((request) => request instanceof KeysUploadRequest);
      if (!upload) {
        throw new Error("expected a keys upload request from a new device");
      }
      await machine.markRequestAsSent(
        upload.id,
        upload.type,
        JSON.stringify({ one_time_key_counts: { signed_curve25519: 50 } }),
      );
      const sync = (oneTimeKeys: number) =>
        machine.receiveSyncChanges(
          "[]",
          new DeviceLists(),
          new Map([["signed_curve25519", oneTimeKeys]]),
          new Set(["signed_curve25519"]),
        );
      await sync(50);
      await persister.persistIfChanged();

      // Each quiet sync commits two write transactions, one empty and one that
      // puts the account back as it was.
      const databasesSpy = vi.spyOn(indexedDB, "databases");
      for (let i = 0; i < 3; i += 1) {
        await sync(50);
        await machine.outgoingRequests();
        expect(await persister.persistIfChanged()).toBe("unchanged");
      }
      expect(databasesSpy).not.toHaveBeenCalled();

      // Few one-time keys left on the server: the account makes more.
      await sync(10);
      expect(await persister.persistIfChanged()).toBe("written");
      expect(databasesSpy).toHaveBeenCalledTimes(1);
    } finally {
      machine.close();
    }
  });
});

describe("sweepStaleIdbSnapshotTempFiles", () => {
  let tmpDir: string;
  let snapshotPath: string;
  const hourAndAMinuteAgo = (Date.now() - 61 * 60 * 1000) / 1000;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "matrix-idb-sweep-"));
    snapshotPath = path.join(tmpDir, "crypto-idb-snapshot.json");
    vi.spyOn(LogService, "info").mockImplementation(() => {});
    vi.spyOn(LogService, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const writeFile = (name: string, options: { old?: boolean } = {}) => {
    const filePath = path.join(tmpDir, name);
    fs.writeFileSync(filePath, "keys", { mode: 0o600 });
    if (options.old) {
      fs.utimesSync(filePath, hourAndAMinuteAgo, hourAndAMinuteAgo);
    }
    return filePath;
  };

  it("removes only this snapshot's temp files that nobody has written for an hour", async () => {
    const stale = writeFile(`crypto-idb-snapshot.json.${randomUUID()}.tmp`, { old: true });
    const fresh = writeFile(`crypto-idb-snapshot.json.${randomUUID()}.tmp`);
    const kept = [
      fresh,
      writeFile("crypto-idb-snapshot.json", { old: true }),
      writeFile("crypto-idb-snapshot.json.tmp", { old: true }),
      writeFile(`crypto-idb-snapshot.json.${randomUUID()}.tmp.bak`, { old: true }),
      writeFile(`other-snapshot.json.${randomUUID()}.tmp`, { old: true }),
      writeFile(`crypto-idb-snapshot.json.${randomUUID().toUpperCase()}.tmp`, { old: true }),
    ];

    expect(await sweepStaleIdbSnapshotTempFiles(snapshotPath)).toBe(1);
    expect(fs.existsSync(stale)).toBe(false);
    for (const filePath of kept) {
      expect(fs.existsSync(filePath)).toBe(true);
    }
  });

  it.skipIf(process.platform === "win32")("leaves a symlink or a directory with a temp file's name alone", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "matrix-idb-sweep-outside-"));
    try {
      const target = path.join(outside, "victim");
      fs.writeFileSync(target, "not ours");
      fs.utimesSync(target, hourAndAMinuteAgo, hourAndAMinuteAgo);
      const link = path.join(tmpDir, `crypto-idb-snapshot.json.${randomUUID()}.tmp`);
      fs.symlinkSync(target, link);
      fs.lutimesSync(link, hourAndAMinuteAgo, hourAndAMinuteAgo);
      const directory = path.join(tmpDir, `crypto-idb-snapshot.json.${randomUUID()}.tmp`);
      fs.mkdirSync(directory);
      fs.utimesSync(directory, hourAndAMinuteAgo, hourAndAMinuteAgo);

      expect(await sweepStaleIdbSnapshotTempFiles(snapshotPath)).toBe(0);
      expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(target, "utf8")).toBe("not ours");
      expect(fs.statSync(directory).isDirectory()).toBe(true);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("does nothing for a relative path, a missing directory or a clock it cannot read", async () => {
    const stale = writeFile(`crypto-idb-snapshot.json.${randomUUID()}.tmp`, { old: true });
    expect(await sweepStaleIdbSnapshotTempFiles(path.relative(process.cwd(), snapshotPath))).toBe(0);
    expect(await sweepStaleIdbSnapshotTempFiles(path.join(tmpDir, "missing", "crypto-idb-snapshot.json"))).toBe(0);
    expect(await sweepStaleIdbSnapshotTempFiles(snapshotPath, Number.NaN)).toBe(0);
    expect(fs.existsSync(stale)).toBe(true);
  });
});
