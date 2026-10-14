import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { PLAYER_ONE_DB_BUSY_TIMEOUT_MS, getPlayerOneDb, runPlayerOneDbWrite } from "../player-one-db/database.js";
import { runSqliteWrite } from "../player-one-db/write-slot.js";
import { LIMITS } from "./contract.js";
import type {
  ManifestEntry,
  TransferOffer,
  TransferListQuery,
  TransferPurpose,
  TransferRefusalToken,
  TransferState,
  TransferStatus,
  TransferSummary,
} from "./contract.js";
import type { PinnedSource } from "./source.js";

export type FileRow = ManifestEntry & {
  index: number;
  sourceRef?: string;
  pinned?: PinnedSource;
  state: "pending" | "arrived" | "failed";
  bytesDone: number;
  reason?: TransferRefusalToken;
  publishedRef?: string;
  outcome?: "received" | "skipped_identical";
};
export type SetRow = {
  setId: string;
  direction: "inbound" | "outbound";
  peerId: string;
  purpose: TransferPurpose;
  state: TransferState;
  offer: TransferOffer;
  manifest?: string;
  destination?: string;
  expiresAt: number;
  attempts: number;
  nextAttemptAt: number;
  receiptState: TransferStatus["receipt"];
  receiptAttempts: number;
  receiptNextAt: number;
  revision: number;
  updatedAt?: number;
  failure?: TransferRefusalToken;
  servingRevoked?: boolean;
  /** The consumer's own reference on an outbound set; also its own indexed column. Written once. */
  ref?: string;
};

type SetCounts = Pick<TransferStatus, "filesDone" | "filesFailed" | "bytesDone">;

const UPDATED = "json_extract(data, '$.updatedAt')";
const EXPIRES = "json_extract(data, '$.expiresAt')";
const RECEIPT_NEXT = "json_extract(data, '$.receiptNextAt')";
const RECEIPT_PENDING = `direction = 'inbound' AND receipt_state = 'pending' AND json_extract(data, '$.receiptAttempts') < ${LIMITS.attempts}`;
const ACTIVE = `((state IN ('offered','fetching') AND ${EXPIRES} > ?) OR (${RECEIPT_PENDING}))`;
type StoredRow = { data: string; revision: number; manifest?: string | null };
const decode = (row: StoredRow): SetRow => ({
  ...(JSON.parse(row.data) as SetRow),
  revision: row.revision,
  ...(row.manifest ? { manifest: row.manifest } : {}),
});
const encode = ({ manifest: _manifest, ...row }: SetRow): string => JSON.stringify(row);

/**
 * Keep the indexed reads and all write shapes together so checkpoints cannot bypass
 * the normal write owner or retention guards. Injected connections use the same slot.
 */
export class TransferStore {
  readonly db: DatabaseSync;
  constructor(
    private readonly injected?: DatabaseSync,
    private readonly now: () => number = Date.now,
  ) {
    this.db = injected ?? getPlayerOneDb();
  }
  private write<T>(run: () => T): Promise<T> {
    return this.injected
      ? runSqliteWrite({ db: this.db, busyTimeoutMs: PLAYER_ONE_DB_BUSY_TIMEOUT_MS, run })
      : runPlayerOneDbWrite(run);
  }
  get(setId: string, peerId?: string): SetRow | null {
    const row = this.db
      .prepare(
        `SELECT data, revision, manifest FROM instance_transfer_sets WHERE set_id = ?${peerId === undefined ? "" : " AND peer_id = ?"}`,
      )
      .get(...(peerId === undefined ? [setId] : [setId, peerId])) as StoredRow | undefined;
    return row ? decode(row) : null;
  }
  query(q: TransferListQuery = {}, bounded = true): SetRow[] {
    const clauses: string[] = [];
    const values: SQLInputValue[] = [];
    if (q.peerId !== undefined) {
      clauses.push("peer_id = ?");
      values.push(q.peerId);
    }
    if (q.purpose !== undefined) {
      clauses.push("purpose_kind = ? AND purpose_ref = ?");
      values.push(q.purpose.kind, q.purpose.ref);
    }
    if (q.direction !== undefined) {
      clauses.push("direction = ?");
      values.push(q.direction);
    }
    if (q.ref !== undefined) {
      clauses.push("ref = ?");
      values.push(q.ref);
    }
    if (q.active !== undefined) {
      clauses.push(q.active ? ACTIVE : `NOT ${ACTIVE}`);
      values.push(this.now());
    }
    return (
      this.db
        .prepare(`SELECT data, revision FROM instance_transfer_sets
      ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
      ORDER BY ${UPDATED} DESC, set_id DESC ${bounded ? `LIMIT ${LIMITS.listSets}` : ""}`)
        .all(...values) as StoredRow[]
    ).map(decode);
  }
  /** One indexed statement covers due receives, receipts, expiry and retention. */
  due(now: number): Array<{ row: SetRow; prune: boolean }> {
    const cutoff = now - LIMITS.retentionMs;
    const rows = this.db
      .prepare(`SELECT data, revision, MAX(prune) AS prune FROM (
      SELECT data, revision, 0 AS prune FROM instance_transfer_sets
        WHERE direction='inbound' AND state IN ('offered','fetching') AND next_attempt_at <= ?
      UNION ALL SELECT data, revision, 0 AS prune FROM instance_transfer_sets
        WHERE direction='inbound' AND receipt_state='pending' AND ${RECEIPT_NEXT} <= ?
      UNION ALL SELECT data, revision, 0 AS prune FROM instance_transfer_sets
        WHERE state IN ('offered','fetching') AND ${EXPIRES} <= ?
      UNION ALL SELECT data, revision, 1 AS prune FROM instance_transfer_sets
        WHERE ${UPDATED} <= ? AND NOT ${ACTIVE}
    ) GROUP BY json_extract(data, '$.setId') ORDER BY ${UPDATED}, json_extract(data, '$.setId') LIMIT ?`)
      .all(now, now, now, cutoff, now, LIMITS.batchSets) as Array<StoredRow & { prune: number }>;
    return rows.map((value) => ({ row: decode(value), prune: value.prune === 1 }));
  }
  async prune(setId: string, now: number): Promise<boolean> {
    return this.write(() => {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        // Recheck under the write lock; a late receipt may have just changed the row.
        const row = this.db
          .prepare(`SELECT set_id FROM instance_transfer_sets WHERE set_id=? AND ${UPDATED} <= ? AND NOT ${ACTIVE}`)
          .get(setId, now - LIMITS.retentionMs, now);
        if (row) {
          this.db.prepare("DELETE FROM instance_transfer_files WHERE set_id=?").run(setId);
          this.db.prepare("DELETE FROM instance_transfer_sets WHERE set_id=?").run(setId);
        }
        this.db.exec("COMMIT");
        return Boolean(row);
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    });
  }
  /**
   * The counts a summary needs, for many sets in ONE grouped statement over the
   * file table's state and byte columns. No file document is read or parsed.
   */
  counts(setIds: readonly string[]): Map<string, SetCounts> {
    const counts = new Map<string, SetCounts>();
    if (setIds.length === 0) {
      return counts;
    }
    const rows = this.db
      .prepare(`SELECT set_id, SUM(state='arrived') AS done, SUM(state='failed') AS failed, SUM(bytes_done) AS bytes
      FROM instance_transfer_files WHERE set_id IN (SELECT value FROM json_each(?)) GROUP BY set_id`)
      .all(JSON.stringify(setIds)) as Array<{ set_id: string; done: number; failed: number; bytes: number }>;
    for (const row of rows) {
      counts.set(row.set_id, { filesDone: row.done, filesFailed: row.failed, bytesDone: row.bytes });
    }
    return counts;
  }
  files(setId: string): FileRow[] {
    return (
      this.db
        .prepare("SELECT data, bytes_done FROM instance_transfer_files WHERE set_id = ? ORDER BY file_index")
        .all(setId) as Array<{ data: string; bytes_done: number }>
    ).map((row) => ({ ...(JSON.parse(row.data) as FileRow), bytesDone: row.bytes_done }));
  }
  /** A checkpoint writes one numeric column, never the set or a JSON document. */
  async checkpoint(setId: string, index: number, bytes: number): Promise<void> {
    await this.write(() => {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db
          .prepare(`UPDATE instance_transfer_files SET bytes_done=?
          WHERE set_id=? AND file_index=? AND state='pending' AND bytes_done<>?`)
          .run(bytes, setId, index, bytes);
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    });
  }
  async changeFile(
    setId: string,
    index: number,
    update: (file: FileRow, state: TransferState) => boolean | void,
  ): Promise<boolean> {
    return this.write(() => {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const raw = this.db
          .prepare(`SELECT f.data, f.bytes_done, s.state AS set_state FROM instance_transfer_files f
          JOIN instance_transfer_sets s ON s.set_id=f.set_id WHERE f.set_id=? AND f.file_index=?`)
          .get(setId, index) as { data: string; bytes_done: number; set_state: TransferState } | undefined;
        if (!raw) {
          this.db.exec("COMMIT");
          return false;
        }
        const file = { ...(JSON.parse(raw.data) as FileRow), bytesDone: raw.bytes_done };
        const before = JSON.stringify(file);
        if (update(file, raw.set_state) === false || JSON.stringify(file) === before) {
          this.db.exec("COMMIT");
          return false;
        }
        this.putFiles(setId, [file]);
        this.db.exec("COMMIT");
        return true;
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    });
  }
  private putFiles(setId: string, files: FileRow[]): void {
    const stmt = this.db.prepare(`INSERT INTO instance_transfer_files
      (set_id, file_index, relative_path, length, sha256, state, bytes_done, failure_token, data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(set_id, file_index) DO UPDATE SET
      state=excluded.state, bytes_done=excluded.bytes_done, failure_token=excluded.failure_token, data=excluded.data`);
    for (const file of files) {
      stmt.run(
        setId,
        file.index,
        file.relativePath,
        file.length,
        file.sha256,
        file.state,
        file.bytesDone,
        file.reason ?? null,
        JSON.stringify(file),
      );
    }
  }
  /**
   * The newest OUTBOUND set this peer and purpose were offered under `ref` that
   * is still live: offered or fetching, and not past its time. One indexed read.
   */
  liveByRef(peerId: string, purpose: TransferPurpose, ref: string, now: number): SetRow | null {
    const row = this.db
      .prepare(`SELECT data, revision, manifest FROM instance_transfer_sets
        WHERE peer_id = ? AND purpose_kind = ? AND purpose_ref = ? AND ref = ?
          AND direction = 'outbound' AND state IN ('offered','fetching') AND ${EXPIRES} > ?
        ORDER BY rowid DESC LIMIT 1`)
      .get(peerId, purpose.kind, purpose.ref, ref, now) as StoredRow | undefined;
    return row ? decode(row) : null;
  }
  /**
   * Insert a new outbound set unless a live one with the same peer, purpose and
   * `ref` exists, and hand back that one instead. The check and the insert are
   * one transaction under the write lock, so two offers of the same thing at
   * once make one set, across processes too.
   */
  async insertUnlessLive(row: SetRow, files: FileRow[], now: number): Promise<{ inserted: boolean; row: SetRow }> {
    const ref = row.ref;
    if (ref === undefined) {
      return { inserted: await this.insert(row, files), row };
    }
    return this.write(() => {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const live = this.liveByRef(row.peerId, row.purpose, ref, now);
        if (live) {
          this.db.exec("COMMIT");
          return { inserted: false, row: live };
        }
        const inserted = this.insertInTransaction(row, files);
        this.db.exec("COMMIT");
        return { inserted, row };
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    });
  }
  async insert(row: SetRow, files: FileRow[] = []): Promise<boolean> {
    return this.write(() => {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const inserted = this.insertInTransaction(row, files);
        this.db.exec("COMMIT");
        return inserted;
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    });
  }
  private insertInTransaction(row: SetRow, files: FileRow[]): boolean {
    row.updatedAt = this.now();
    const result = this.db
      .prepare(`INSERT OR IGNORE INTO instance_transfer_sets
          (set_id,direction,peer_id,purpose_kind,purpose_ref,state,manifest_sha256,file_count,total_bytes,attempts,next_attempt_at,receipt_state,revision,data,manifest,ref)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(
        row.setId,
        row.direction,
        row.peerId,
        row.purpose.kind,
        row.purpose.ref,
        row.state,
        row.offer.manifestSha256,
        row.offer.fileCount,
        row.offer.totalBytes,
        row.attempts,
        row.nextAttemptAt,
        row.receiptState,
        0,
        encode(row),
        row.manifest ?? null,
        row.ref ?? null,
      );
    if (result.changes) {
      this.putFiles(row.setId, files);
    }
    return Number(result.changes) === 1;
  }
  async change(setId: string, update: (row: SetRow, files: FileRow[]) => boolean | void): Promise<boolean> {
    return this.write(() => {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const row = this.get(setId);
        const files = row ? this.files(setId) : [];
        const beforeSet = row ? encode(row) : "";
        const beforeManifest = row?.manifest;
        const before = files.map((file) => JSON.stringify(file));
        if (!row || update(row, files) === false) {
          this.db.exec("COMMIT");
          return false;
        }
        const changedFiles = files.filter((file, index) => JSON.stringify(file) !== before[index]);
        let changed = changedFiles.length > 0;
        if (encode(row) !== beforeSet || (!beforeManifest && row.manifest)) {
          row.updatedAt = this.now();
          const manifestAdded = !beforeManifest && row.manifest;
          const result = this.db
            .prepare(
              `UPDATE instance_transfer_sets SET state=?, attempts=?, next_attempt_at=?, receipt_state=?, revision=revision+1, data=?${manifestAdded ? ", manifest=?" : ""} WHERE set_id=? AND revision=?`,
            )
            .run(
              row.state,
              row.attempts,
              row.nextAttemptAt,
              row.receiptState,
              encode(row),
              ...(manifestAdded ? [manifestAdded] : []),
              setId,
              row.revision,
            );
          if (!result.changes) {
            this.db.exec("COMMIT");
            return false;
          }
          changed = true;
        }
        this.putFiles(setId, changedFiles);
        this.db.exec("COMMIT");
        return changed;
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    });
  }
}

const NO_FILES: SetCounts = { filesDone: 0, filesFailed: 0, bytesDone: 0 };

/** One set's status without its files, from the set row and its counts. */
export function projectSummary(row: SetRow, counts: SetCounts = NO_FILES): TransferSummary {
  return {
    setId: row.setId,
    direction: row.direction,
    purpose: { ...row.purpose },
    state: row.state,
    retryAt:
      row.direction !== "inbound"
        ? null
        : row.receiptState === "pending" && row.receiptAttempts < LIMITS.attempts
          ? row.receiptNextAt
          : row.state === "offered"
            ? row.nextAttemptAt
            : null,
    filesDone: counts.filesDone,
    filesFailed: counts.filesFailed,
    filesTotal: row.offer.fileCount,
    bytesDone: counts.bytesDone,
    bytesTotal: row.offer.totalBytes,
    receipt: row.receiptState,
    ...(row.failure ? { reason: row.failure } : {}),
    ...(row.direction === "outbound" ? { offer: { ...row.offer } } : {}),
    ...(row.direction === "outbound" && row.ref !== undefined ? { ref: row.ref } : {}),
  };
}

export function projectStatus(row: SetRow, files: FileRow[]): TransferStatus {
  return {
    ...projectSummary(row, {
      filesDone: files.filter((f) => f.state === "arrived").length,
      filesFailed: files.filter((f) => f.state === "failed").length,
      bytesDone: files.reduce((n, f) => n + f.bytesDone, 0),
    }),
    files: files.map((f) => ({
      index: f.index,
      state: f.state,
      bytesDone: f.bytesDone,
      ...(f.reason ? { reason: f.reason } : {}),
      ...(f.publishedRef ? { publishedRef: f.publishedRef } : {}),
      ...(f.outcome ? { outcome: f.outcome } : {}),
    })),
  };
}

export function initialRow(p: {
  offer: TransferOffer;
  peerId: string;
  purpose: TransferPurpose;
  direction: SetRow["direction"];
  now: number;
}): SetRow {
  return {
    setId: p.offer.setId,
    direction: p.direction,
    peerId: p.peerId,
    purpose: { ...p.purpose },
    state: "offered",
    offer: p.offer,
    expiresAt: p.now + LIMITS.ttlMs,
    attempts: 0,
    nextAttemptAt: 0,
    receiptState: "none",
    receiptAttempts: 0,
    receiptNextAt: 0,
    revision: 0,
    updatedAt: p.now,
  };
}
