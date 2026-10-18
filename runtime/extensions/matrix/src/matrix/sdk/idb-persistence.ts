import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  IDBCursor as FakeIDBCursor,
  IDBDatabase as FakeIDBDatabase,
  IDBFactory as FakeIDBFactory,
  IDBKeyRange as FakeIDBKeyRange,
  IDBObjectStore as FakeIDBObjectStore,
  indexedDB as fakeIndexedDB,
} from "fake-indexeddb";
import { resolveStateDir } from "player-one/plugin-sdk/state-paths";
import { LogService, noop } from "./logger.js";

type IdbStoreSnapshot = {
  name: string;
  keyPath: IDBObjectStoreParameters["keyPath"];
  autoIncrement: boolean;
  indexes: { name: string; keyPath: string | string[]; multiEntry: boolean; unique: boolean }[];
  records: { key: IDBValidKey; value: unknown }[];
};

type IdbDatabaseSnapshot = {
  name: string;
  version: number;
  stores: IdbStoreSnapshot[];
};

function isValidIdbIndexSnapshot(value: unknown): value is IdbStoreSnapshot["indexes"][number] {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Partial<IdbStoreSnapshot["indexes"][number]>;
  return (
    typeof candidate.name === "string" &&
    (typeof candidate.keyPath === "string" ||
      (Array.isArray(candidate.keyPath) && candidate.keyPath.every((entry) => typeof entry === "string"))) &&
    typeof candidate.multiEntry === "boolean" &&
    typeof candidate.unique === "boolean"
  );
}

function isValidIdbRecordSnapshot(value: unknown): value is IdbStoreSnapshot["records"][number] {
  if (!value || typeof value !== "object") {
    return false;
  }
  return "key" in value && "value" in value;
}

function isValidIdbStoreSnapshot(value: unknown): value is IdbStoreSnapshot {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Partial<IdbStoreSnapshot>;
  const validKeyPath =
    candidate.keyPath === null ||
    typeof candidate.keyPath === "string" ||
    (Array.isArray(candidate.keyPath) && candidate.keyPath.every((entry) => typeof entry === "string"));
  return (
    typeof candidate.name === "string" &&
    validKeyPath &&
    typeof candidate.autoIncrement === "boolean" &&
    Array.isArray(candidate.indexes) &&
    candidate.indexes.every((entry) => isValidIdbIndexSnapshot(entry)) &&
    Array.isArray(candidate.records) &&
    candidate.records.every((entry) => isValidIdbRecordSnapshot(entry))
  );
}

function isValidIdbDatabaseSnapshot(value: unknown): value is IdbDatabaseSnapshot {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Partial<IdbDatabaseSnapshot>;
  return (
    typeof candidate.name === "string" &&
    typeof candidate.version === "number" &&
    Number.isFinite(candidate.version) &&
    candidate.version > 0 &&
    Array.isArray(candidate.stores) &&
    candidate.stores.every((entry) => isValidIdbStoreSnapshot(entry))
  );
}

function parseSnapshotPayload(data: string): IdbDatabaseSnapshot[] | null {
  const parsed = JSON.parse(data) as unknown;
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return null;
  }
  if (!parsed.every((entry) => isValidIdbDatabaseSnapshot(entry))) {
    throw new Error("Malformed IndexedDB snapshot payload");
  }
  return parsed;
}

function idbReq<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function matchesDatabasePrefix(name: string, databasePrefix?: string): boolean {
  return !databasePrefix || name.startsWith(`${databasePrefix}::`);
}

/**
 * Every change to the data in a fake-indexeddb database, counted where it lands.
 *
 * `seq` goes up by one for each committed transaction that changed what a
 * snapshot would hold, and for each deleted database, and `lastWriteByDatabase`
 * holds the `seq` of the latest one per database name. Comparing that against
 * the `seq` a persist started from says whether the store changed since,
 * without reading it.
 *
 * A committed readwrite transaction is not a change in itself. On every sync,
 * however quiet, rust crypto (matrix-sdk-crypto-wasm 18.3.1) commits one on
 * `tracked_users` that writes nothing and one on `core` that puts the `account`
 * record back exactly as it was. So the tracker follows the writes inside each
 * transaction: when it commits, each record written is compared with what was
 * last written to the same key, by a digest of its value's JSON, which is the
 * form the snapshot stores it in, and only a difference counts. A record the
 * tracker has not seen since start-up counts as changed, and so does anything
 * it cannot compare record by record: a clear, a delete by key range, a schema
 * upgrade, a value JSON cannot serialise.
 */
type IdbWriteTracker = {
  seq: number;
  lastWriteByDatabase: Map<string, number>;
  /**
   * The digest of the value last written to each record, or
   * IDB_DELETED_FINGERPRINT, least recently written first. Bounded: a record
   * that has dropped out counts as changed when it is next written, so the
   * bound can cost a persist but never hide a change.
   */
  fingerprints: Map<string, string>;
  transactions: WeakMap<IDBTransaction, PendingIdbTransaction>;
  /** Set once a write could not be accounted for: from then on every persist is treated as needed. */
  lost: boolean;
  /** Set once the warning that the global indexedDB is not the watched one has been logged. */
  foreignGlobalReported: boolean;
};

type PendingIdbWrite = {
  store: string;
  /** Absent for a write that cannot be compared record by record: it counts, and the store's digests are dropped. */
  record?: { key: IDBValidKey; fingerprint: string };
};

type PendingIdbTransaction = {
  database: string;
  writes: PendingIdbWrite[];
  /** A schema upgrade, or the restore's bulk load: a change however its writes compare. */
  changesEverything: boolean;
  /** The restore's bulk load, whose values are not each digested: a persist follows it unconditionally. */
  bulk: boolean;
};

type IdbWriteDescription = { key?: IDBValidKey; fingerprint: string } | null;

const IDB_DELETED_FINGERPRINT = "deleted";
/** How many records' digests the tracker keeps, most recently written first. Exported for its test. */
export const IDB_FINGERPRINT_LIMIT = 4096;

// Kept on the fake-indexeddb prototype, so one tracker serves every copy of
// this module that shares that fake-indexeddb, and a module evaluated twice
// does not wrap the same methods twice.
const IDB_WRITE_TRACKER_KEY = Symbol.for("player-one.matrix.idb-write-tracker");

function recordIdbWrite(tracker: IdbWriteTracker, databaseName: string): void {
  tracker.seq += 1;
  tracker.lastWriteByDatabase.set(databaseName, tracker.seq);
}

function markIdbTrackingLost(tracker: IdbWriteTracker, err: unknown): void {
  if (!tracker.lost) {
    tracker.lost = true;
    LogService.warn(
      "IdbPersistence",
      "Lost track of an IndexedDB write; the crypto snapshot will be written on every interval:",
      err,
    );
  }
}

/** The prefix of every digest kept for a database, or for one of its stores. JSON quoting keeps one name from running into the next. */
function fingerprintPrefix(databaseName: string, storeName?: string): string {
  const databasePart = `${JSON.stringify(databaseName)}/`;
  return storeName === undefined ? databasePart : `${databasePart}${JSON.stringify(storeName)}/`;
}

function forgetFingerprints(tracker: IdbWriteTracker, prefix: string): void {
  for (const id of tracker.fingerprints.keys()) {
    if (id.startsWith(prefix)) {
      tracker.fingerprints.delete(id);
    }
  }
}

/** Remembers a record's new digest, and says whether it differs from the one before. */
function rememberFingerprint(tracker: IdbWriteTracker, id: string, fingerprint: string): boolean {
  const previous = tracker.fingerprints.get(id);
  tracker.fingerprints.delete(id);
  tracker.fingerprints.set(id, fingerprint);
  if (tracker.fingerprints.size > IDB_FINGERPRINT_LIMIT) {
    const oldest = tracker.fingerprints.keys().next();
    if (!oldest.done) {
      tracker.fingerprints.delete(oldest.value);
    }
  }
  return previous !== fingerprint;
}

/** One spelling for each IndexedDB key, so two keys share it only when IndexedDB treats them as the same; null for a key it cannot spell. */
function encodeIdbKey(key: unknown): string | null {
  if (typeof key === "string") {
    return `s${JSON.stringify(key)}`;
  }
  if (typeof key === "number") {
    return Number.isNaN(key) ? null : `n${key}`;
  }
  if (key instanceof Date) {
    const time = key.getTime();
    return Number.isNaN(time) ? null : `d${time}`;
  }
  if (key instanceof ArrayBuffer) {
    return `b${Buffer.from(key).toString("hex")}`;
  }
  if (ArrayBuffer.isView(key)) {
    return `b${Buffer.from(key.buffer, key.byteOffset, key.byteLength).toString("hex")}`;
  }
  if (Array.isArray(key)) {
    const parts: string[] = [];
    for (const part of key) {
      const encoded = encodeIdbKey(part);
      if (encoded === null) {
        return null;
      }
      parts.push(encoded);
    }
    return `a[${parts.join(",")}]`;
  }
  return null;
}

/** A digest of a value as the snapshot would store it, or null when JSON cannot serialise it. */
function fingerprintIdbValue(value: unknown): string | null {
  try {
    const json = JSON.stringify(value);
    return createHash("sha256")
      .update(json ?? "undefined")
      .digest("base64");
  } catch {
    return null;
  }
}

function describeIdbPut(value: unknown): () => IdbWriteDescription {
  return () => {
    const fingerprint = fingerprintIdbValue(value);
    // The key is the request's result, which also covers a key taken from the value.
    return fingerprint === null ? null : { fingerprint };
  };
}

function pendingIdbTransaction(tracker: IdbWriteTracker, transaction: IDBTransaction): PendingIdbTransaction {
  const existing = tracker.transactions.get(transaction);
  if (existing) {
    return existing;
  }
  const pending: PendingIdbTransaction = {
    database: transaction.db.name,
    writes: [],
    changesEverything: false,
    bulk: false,
  };
  tracker.transactions.set(transaction, pending);
  // An aborted transaction rolls its writes back, so only a commit counts.
  transaction.addEventListener("complete", () => commitIdbTransaction(tracker, pending));
  return pending;
}

function commitIdbTransaction(tracker: IdbWriteTracker, pending: PendingIdbTransaction): void {
  let changed = pending.changesEverything;
  if (pending.changesEverything) {
    // An upgrade can drop and recreate stores, and a bulk load writes records
    // whose values were never digested.
    forgetFingerprints(tracker, fingerprintPrefix(pending.database));
  }
  for (const write of pending.writes) {
    const storePrefix = fingerprintPrefix(pending.database, write.store);
    const encodedKey = write.record ? encodeIdbKey(write.record.key) : null;
    if (!write.record || encodedKey === null) {
      forgetFingerprints(tracker, storePrefix);
      changed = true;
    } else if (rememberFingerprint(tracker, `${storePrefix}${encodedKey}`, write.record.fingerprint)) {
      changed = true;
    }
  }
  if (changed) {
    recordIdbWrite(tracker, pending.database);
  }
}

/**
 * Notes a write request on its transaction, to be compared when that commits.
 * A request that fails is not noted, since it wrote nothing. Never throws into
 * the caller: a write it cannot note turns the tracking off.
 */
function trackIdbWrite(
  tracker: IdbWriteTracker,
  store: IDBObjectStore,
  request: IDBRequest,
  describe: () => IdbWriteDescription,
): void {
  try {
    const storeName = store.name;
    const pending = pendingIdbTransaction(tracker, store.transaction);
    if (pending.bulk) {
      return;
    }
    // Described now: the caller may change the value once the call returns.
    const description = describe();
    request.addEventListener("success", () => {
      pending.writes.push({
        store: storeName,
        record: description
          ? { key: description.key ?? (request.result as IDBValidKey), fingerprint: description.fingerprint }
          : undefined,
      });
    });
  } catch (err) {
    markIdbTrackingLost(tracker, err);
  }
}

/**
 * The object store a cursor writes to. Its transaction is taken from there:
 * fake-indexeddb leaves `transaction` unset on a cursor's write requests.
 */
function cursorObjectStore(cursor: IDBCursor): IDBObjectStore {
  const source = cursor.source;
  return "objectStore" in source ? source.objectStore : source;
}

function installIdbWriteTracker(tracker: IdbWriteTracker): void {
  const dbProto = FakeIDBDatabase.prototype;
  const factoryProto = FakeIDBFactory.prototype;
  const storeProto = FakeIDBObjectStore.prototype;
  const cursorProto = FakeIDBCursor.prototype;
  // oxlint-disable-next-line typescript/unbound-method -- each original is called with `.apply(this, ...)` by its wrapper below.
  const { transaction: originalTransaction } = dbProto;
  // oxlint-disable-next-line typescript/unbound-method
  const { deleteDatabase: originalDeleteDatabase } = factoryProto;
  // oxlint-disable-next-line typescript/unbound-method
  const { put: originalPut, add: originalAdd, delete: originalDelete, clear: originalClear } = storeProto;
  // oxlint-disable-next-line typescript/unbound-method
  const { update: originalCursorUpdate, delete: originalCursorDelete } = cursorProto;

  // Rust crypto opens its transactions through this method (the wasm glue
  // looks it up on each call), and so does an upgrade's versionchange.
  dbProto.transaction = function trackedTransaction(
    this: IDBDatabase,
    ...args: Parameters<IDBDatabase["transaction"]>
  ): IDBTransaction {
    const transaction = originalTransaction.apply(this, args);
    if (transaction.mode === "versionchange") {
      try {
        pendingIdbTransaction(tracker, transaction).changesEverything = true;
      } catch (err) {
        markIdbTrackingLost(tracker, err);
      }
    }
    return transaction;
  };
  factoryProto.deleteDatabase = function trackedDeleteDatabase(this: IDBFactory, name: string): IDBOpenDBRequest {
    const request = originalDeleteDatabase.call(this, name);
    const databaseName = String(name);
    request.addEventListener("success", () => {
      forgetFingerprints(tracker, fingerprintPrefix(databaseName));
      recordIdbWrite(tracker, databaseName);
    });
    return request;
  };
  storeProto.put = function trackedPut(this: IDBObjectStore, ...args: Parameters<IDBObjectStore["put"]>) {
    const request = originalPut.apply(this, args);
    trackIdbWrite(tracker, this, request, describeIdbPut(args[0]));
    return request;
  };
  storeProto.add = function trackedAdd(this: IDBObjectStore, ...args: Parameters<IDBObjectStore["add"]>) {
    const request = originalAdd.apply(this, args);
    trackIdbWrite(tracker, this, request, describeIdbPut(args[0]));
    return request;
  };
  storeProto.delete = function trackedDelete(this: IDBObjectStore, ...args: Parameters<IDBObjectStore["delete"]>) {
    const request = originalDelete.apply(this, args);
    const [query] = args;
    trackIdbWrite(tracker, this, request, () =>
      query instanceof FakeIDBKeyRange ? null : { key: query, fingerprint: IDB_DELETED_FINGERPRINT },
    );
    return request;
  };
  storeProto.clear = function trackedClear(this: IDBObjectStore) {
    const request = originalClear.call(this);
    trackIdbWrite(tracker, this, request, () => null);
    return request;
  };
  cursorProto.update = function trackedCursorUpdate(this: IDBCursor, ...args: Parameters<IDBCursor["update"]>) {
    const request = originalCursorUpdate.apply(this, args);
    trackIdbWrite(tracker, cursorObjectStore(this), request, describeIdbPut(args[0]));
    return request;
  };
  cursorProto.delete = function trackedCursorDelete(this: IDBCursor) {
    const request = originalCursorDelete.call(this);
    const key = this.primaryKey;
    trackIdbWrite(tracker, cursorObjectStore(this), request, () => ({ key, fingerprint: IDB_DELETED_FINGERPRINT }));
    return request;
  };
}

function resolveIdbWriteTracker(): IdbWriteTracker | null {
  const dbProto = FakeIDBDatabase.prototype as IDBDatabase & { [IDB_WRITE_TRACKER_KEY]?: IdbWriteTracker };
  const existing = dbProto[IDB_WRITE_TRACKER_KEY];
  if (existing) {
    return existing;
  }
  try {
    const tracker: IdbWriteTracker = {
      seq: 0,
      lastWriteByDatabase: new Map(),
      fingerprints: new Map(),
      transactions: new WeakMap(),
      lost: false,
      foreignGlobalReported: false,
    };
    installIdbWriteTracker(tracker);
    Object.defineProperty(dbProto, IDB_WRITE_TRACKER_KEY, { value: tracker });
    return tracker;
  } catch (err) {
    LogService.warn(
      "IdbPersistence",
      "IndexedDB write tracking is unavailable; the crypto snapshot will be written on every interval:",
      err,
    );
    return null;
  }
}

/** Marks a transaction of the restore's bulk load: it counts as a change, without each value being digested. */
function markBulkIdbTransaction(transaction: IDBTransaction): void {
  const tracker = resolveIdbWriteTracker();
  if (!tracker) {
    return;
  }
  try {
    const pending = pendingIdbTransaction(tracker, transaction);
    pending.bulk = true;
    pending.changesEverything = true;
  } catch (err) {
    markIdbTrackingLost(tracker, err);
  }
}

async function dumpIndexedDatabases(databasePrefix?: string): Promise<IdbDatabaseSnapshot[]> {
  const idb = fakeIndexedDB;
  const dbList = await idb.databases();
  const snapshot: IdbDatabaseSnapshot[] = [];

  for (const { name, version } of dbList) {
    if (!name || !version) continue;
    if (!matchesDatabasePrefix(name, databasePrefix)) continue;
    const db: IDBDatabase = await new Promise((resolve, reject) => {
      const r = idb.open(name, version);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });

    const stores: IdbStoreSnapshot[] = [];
    for (const storeName of db.objectStoreNames) {
      const tx = db.transaction(storeName, "readonly");
      const store = tx.objectStore(storeName);
      const storeInfo: IdbStoreSnapshot = {
        name: storeName,
        keyPath: store.keyPath as IDBObjectStoreParameters["keyPath"],
        autoIncrement: store.autoIncrement,
        indexes: [],
        records: [],
      };
      for (const idxName of store.indexNames) {
        const idx = store.index(idxName);
        storeInfo.indexes.push({
          name: idxName,
          keyPath: idx.keyPath as string | string[],
          multiEntry: idx.multiEntry,
          unique: idx.unique,
        });
      }
      const keys = await idbReq(store.getAllKeys());
      const values = await idbReq(store.getAll());
      storeInfo.records = keys.map((k, i) => ({ key: k, value: values[i] }));
      stores.push(storeInfo);
    }
    snapshot.push({ name, version, stores });
    db.close();
  }
  return snapshot;
}

async function restoreIndexedDatabases(snapshot: IdbDatabaseSnapshot[]): Promise<void> {
  const idb = fakeIndexedDB;
  for (const dbSnap of snapshot) {
    await new Promise<void>((resolve, reject) => {
      const r = idb.open(dbSnap.name, dbSnap.version);
      r.onupgradeneeded = () => {
        const db = r.result;
        for (const storeSnap of dbSnap.stores) {
          const opts: IDBObjectStoreParameters = {};
          if (storeSnap.keyPath !== null) opts.keyPath = storeSnap.keyPath;
          if (storeSnap.autoIncrement) opts.autoIncrement = true;
          const store = db.createObjectStore(storeSnap.name, opts);
          for (const idx of storeSnap.indexes) {
            store.createIndex(idx.name, idx.keyPath, {
              unique: idx.unique,
              multiEntry: idx.multiEntry,
            });
          }
        }
      };
      r.onsuccess = async () => {
        try {
          const db = r.result;
          for (const storeSnap of dbSnap.stores) {
            if (storeSnap.records.length === 0) continue;
            const tx = db.transaction(storeSnap.name, "readwrite");
            markBulkIdbTransaction(tx);
            const store = tx.objectStore(storeSnap.name);
            for (const rec of storeSnap.records) {
              if (storeSnap.keyPath !== null) {
                store.put(rec.value);
              } else {
                store.put(rec.value, rec.key);
              }
            }
            await new Promise<void>((res) => {
              tx.oncomplete = () => res();
            });
          }
          db.close();
          resolve();
        } catch (err) {
          reject(err);
        }
      };
      r.onerror = () => reject(r.error);
    });
  }
}

function resolveDefaultIdbSnapshotPath(): string {
  return path.join(resolveStateDir(), "matrix", "crypto-idb-snapshot.json");
}

export async function restoreIdbFromDisk(snapshotPath?: string): Promise<boolean> {
  const candidatePaths = snapshotPath ? [snapshotPath] : [resolveDefaultIdbSnapshotPath()];
  for (const resolvedPath of candidatePaths) {
    try {
      const data = fs.readFileSync(resolvedPath, "utf8");
      const snapshot = parseSnapshotPayload(data);
      if (!snapshot) {
        continue;
      }
      await restoreIndexedDatabases(snapshot);
      LogService.info("IdbPersistence", `Restored ${snapshot.length} IndexedDB database(s) from ${resolvedPath}`);
      return true;
    } catch (err) {
      LogService.warn("IdbPersistence", `Failed to restore IndexedDB snapshot from ${resolvedPath}:`, err);
      continue;
    }
  }
  return false;
}

/**
 * Which file sits at the snapshot path: its inode, size and last write. Another
 * writer replaces the snapshot by rename, which gives a new inode, or rewrites
 * or removes it, so a file that still matches what a persist left there is the
 * one that persist wrote.
 */
type IdbSnapshotFileIdentity = { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint };

function idbSnapshotFileIdentity(stat: fs.BigIntStats): IdbSnapshotFileIdentity {
  return { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs };
}

function sameIdbSnapshotFile(a: IdbSnapshotFileIdentity, b: IdbSnapshotFileIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs;
}

/**
 * Replace the snapshot without ever exposing a partial or readable copy: the
 * bytes go to a temp file beside it, created owner-only and exclusively, and
 * reach the real name only by rename once they are on disk. A failure at any
 * step leaves the previous snapshot as it was. The shared
 * `writeJsonFileAtomically` is not used because it pretty-prints, which would
 * change this file's format and roughly double its size.
 *
 * Returns the identity of the file it renamed into place, taken from the temp
 * file before the rename, which keeps the inode and the last write time. Only
 * this writer knows the temp name, so nothing else can change the file between
 * that stat and the rename, whereas a stat of the snapshot path after it could
 * catch another writer's file.
 */
async function writeSnapshotAtomically(snapshotPath: string, payload: string): Promise<IdbSnapshotFileIdentity> {
  await fs.promises.mkdir(path.dirname(snapshotPath), { recursive: true });
  const tempPath = `${snapshotPath}.${randomUUID()}.tmp`;
  let handle: fs.promises.FileHandle | undefined;
  try {
    // Created owner-only: the umask can only take bits away from 0600.
    handle = await fs.promises.open(tempPath, "wx", 0o600);
    // Best effort, as in the shared atomic writers: this restores exactly 0600
    // under a umask that took the owner's bits too, and a filesystem that
    // refuses chmod (vfat, some network mounts) must not cost the snapshot.
    await handle.chmod(0o600).catch(noop);
    await handle.writeFile(payload, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    // After the close, which is when some filesystems settle the last write time.
    const identity = idbSnapshotFileIdentity(await fs.promises.lstat(tempPath, { bigint: true }));
    await fs.promises.rename(tempPath, snapshotPath);
    return identity;
  } catch (err) {
    await handle?.close().catch(noop);
    await fs.promises.rm(tempPath, { force: true }).catch(noop);
    throw err;
  }
}

/** No persist takes anywhere near this long, so a temp file not written for this long belongs to a writer that died. */
const IDB_SNAPSHOT_TEMP_MAX_AGE_MS = 60 * 60 * 1000;

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Removes the temp files that a persist killed between open and rename
 * (SIGKILL, an OOM kill, power loss) left beside the snapshot, each a whole or
 * partial copy of the account's keys. Run before the restore, ahead of any
 * persist of this client's. It removes only a regular file in the snapshot's
 * own directory whose name is exactly one of this snapshot's temp names, and
 * only once nobody has written it for an hour, since another client for the
 * same account (a probe, say) may be writing a fresh one. Never throws.
 */
export async function sweepStaleIdbSnapshotTempFiles(snapshotPath?: string, nowMs = Date.now()): Promise<number> {
  const resolvedPath = snapshotPath ?? resolveDefaultIdbSnapshotPath();
  if (!path.isAbsolute(resolvedPath) || !Number.isFinite(nowMs)) {
    return 0;
  }
  const directory = path.dirname(resolvedPath);
  const tempName = new RegExp(
    `^${escapeRegExpLiteral(path.basename(resolvedPath))}\\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.tmp$`,
  );
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(directory, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      LogService.warn("IdbPersistence", `Could not list ${directory} for stale crypto snapshot temp files:`, err);
    }
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    // A symlink is not a file this writer made, wherever it points.
    if (!entry.isFile() || !tempName.test(entry.name)) {
      continue;
    }
    const tempPath = path.join(directory, entry.name);
    try {
      const stat = await fs.promises.lstat(tempPath);
      const ageMs = nowMs - stat.mtimeMs;
      if (stat.isFile() && Number.isFinite(ageMs) && ageMs > IDB_SNAPSHOT_TEMP_MAX_AGE_MS) {
        await fs.promises.unlink(tempPath);
        removed += 1;
        LogService.info(
          "IdbPersistence",
          `Removed ${tempPath}, a crypto snapshot temp file a dead writer left: ${stat.size} bytes, last written ${Math.round(ageMs / 60_000)} minutes ago`,
        );
      }
    } catch (err) {
      LogService.warn("IdbPersistence", `Could not remove the stale crypto snapshot temp file ${tempPath}:`, err);
    }
  }
  return removed;
}

/** What a persist did: wrote the snapshot, found no database to write, or failed and left the old one. */
export type IdbPersistResult = "written" | "empty" | "failed";

type IdbPersistOutcome =
  | { result: "written"; snapshotPath: string; file: IdbSnapshotFileIdentity }
  | { result: "empty" | "failed" };

async function persistIdbSnapshot(params?: {
  snapshotPath?: string;
  databasePrefix?: string;
}): Promise<IdbPersistOutcome> {
  try {
    const snapshotPath = params?.snapshotPath ?? resolveDefaultIdbSnapshotPath();
    const snapshot = await dumpIndexedDatabases(params?.databasePrefix);
    if (snapshot.length === 0) {
      return { result: "empty" };
    }
    const file = await writeSnapshotAtomically(snapshotPath, JSON.stringify(snapshot));
    LogService.debug("IdbPersistence", `Persisted ${snapshot.length} IndexedDB database(s) to ${snapshotPath}`);
    return { result: "written", snapshotPath, file };
  } catch (err) {
    LogService.warn("IdbPersistence", "Failed to persist IndexedDB snapshot:", err);
    return { result: "failed" };
  }
}

export async function persistIdbToDisk(params?: {
  snapshotPath?: string;
  databasePrefix?: string;
}): Promise<IdbPersistResult> {
  return (await persistIdbSnapshot(params)).result;
}

/**
 * Persists one account's crypto databases, and only when they changed.
 *
 * Dumping every store and serialising it costs in proportion to the Olm
 * sessions and room keys held, so the periodic persist asks the write tracker
 * whether any record under this account's prefix changed since the last
 * successful persist, and checks with one stat that the snapshot file is still
 * the one this persister last wrote. It does nothing when no record changed
 * and the file is its own. Persists run one at a time, in order, so an older
 * dump can never be renamed over a newer one.
 *
 * The tracker sees only this process's writes, and another process can write
 * the same file: a one-off client that a CLI command for the account builds
 * restores the snapshot, then writes its own copy back when crypto starts and
 * when it stops. That copy lacks anything the gateway persisted in between. The
 * file check puts this process's copy back within one interval, as the old
 * unconditional write every minute did, so a crash in that window costs no
 * more than it did before. It does not make two processes holding one device's
 * crypto store safe: whichever writes last wins, as before.
 */
export class MatrixIdbSnapshotPersister {
  private readonly snapshotPath?: string;
  private readonly databasePrefix?: string;
  private readonly tracker: IdbWriteTracker | null;
  /** The tracker `seq` the last successful persist started from; null until one succeeds. */
  private persistedThrough: number | null = null;
  /** The file the last successful persist wrote, and where; null when it found nothing to write. */
  private written: { snapshotPath: string; file: IdbSnapshotFileIdentity } | null = null;
  /** Whether the last tick's file check found the snapshot replaced, so a replacement found on several ticks in a row is logged once. */
  private replacementReported = false;
  private queue: Promise<unknown> = Promise.resolve();
  private queued = 0;

  constructor(params: { snapshotPath?: string; databasePrefix?: string } = {}) {
    this.snapshotPath = params.snapshotPath;
    this.databasePrefix = params.databasePrefix;
    this.tracker = resolveIdbWriteTracker();
  }

  /** Whether the store changed since the last successful persist, by this process's writes. It does not look at the file. */
  hasUnpersistedChanges(): boolean {
    if (!this.tracker || this.tracker.lost || this.persistedThrough === null) {
      return true;
    }
    // Rust crypto writes through the global indexedDB. If that is not the
    // fake-indexeddb this module watches and dumps, the tracker cannot see its
    // writes, so every persist counts as needed.
    if ((globalThis as { indexedDB?: unknown }).indexedDB !== fakeIndexedDB) {
      if (!this.tracker.foreignGlobalReported) {
        this.tracker.foreignGlobalReported = true;
        LogService.warn(
          "IdbPersistence",
          "The global indexedDB is not the fake-indexeddb whose writes are tracked; the crypto snapshot will be written on every interval",
        );
      }
      return true;
    }
    for (const [databaseName, seq] of this.tracker.lastWriteByDatabase) {
      if (seq > this.persistedThrough && matchesDatabasePrefix(databaseName, this.databasePrefix)) {
        return true;
      }
    }
    return false;
  }

  /**
   * The periodic persist: nothing happens unless the store changed or the
   * snapshot file is no longer the one this persister wrote, and a tick that
   * finds a persist still running leaves it to that one and the next tick.
   */
  persistIfChanged(): Promise<IdbPersistResult | "unchanged" | "busy"> {
    if (this.queued > 0) {
      return Promise.resolve("busy");
    }
    return this.enqueue(async () => {
      // The file is checked on every tick, changed or not, so a replacement
      // found on a tick that has changes of its own is logged too, and a tick
      // that finds this persister's file ends a run of replacements.
      const replaced = await this.snapshotReplaced();
      return replaced || this.hasUnpersistedChanges() ? await this.persistNow() : "unchanged";
    });
  }

  /** An unconditional persist, queued behind any running one: the start-up baseline and the final persist on stop. */
  persist(): Promise<IdbPersistResult> {
    return this.enqueue(() => this.persistNow());
  }

  /**
   * Whether the snapshot file was removed or replaced since this persister last
   * wrote it. False when the last persist found nothing to write, since there
   * is no file of its own to put back then. A stat that fails for any other
   * reason counts as replaced, so the persist that follows reports it.
   */
  private async snapshotReplaced(): Promise<boolean> {
    const written = this.written;
    if (!written) {
      return false;
    }
    let current: IdbSnapshotFileIdentity | null = null;
    let replaced = true;
    try {
      current = idbSnapshotFileIdentity(await fs.promises.lstat(written.snapshotPath, { bigint: true }));
      replaced = !sameIdbSnapshotFile(current, written.file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        return true;
      }
    }
    if (replaced && !this.replacementReported) {
      LogService.info(
        "IdbPersistence",
        `The crypto snapshot at ${written.snapshotPath} was ${current ? "replaced" : "removed"} since this client wrote it, by another client for the same account perhaps; writing it again`,
      );
    }
    this.replacementReported = replaced;
    return replaced;
  }

  private async persistNow(): Promise<IdbPersistResult> {
    // Read before the dump starts: a write that lands while it runs may be
    // missing from what is written, so it must still count as unpersisted.
    const through = this.tracker?.seq ?? 0;
    const outcome = await persistIdbSnapshot({
      snapshotPath: this.snapshotPath,
      databasePrefix: this.databasePrefix,
    });
    if (outcome.result === "written") {
      this.written = { snapshotPath: outcome.snapshotPath, file: outcome.file };
    } else if (outcome.result === "empty") {
      this.written = null;
    }
    if (outcome.result !== "failed") {
      this.persistedThrough = through;
    }
    return outcome.result;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    this.queued += 1;
    const run = this.queue.then(task).finally(() => {
      this.queued -= 1;
    });
    this.queue = run.catch(noop);
    return run;
  }
}
