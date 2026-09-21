import type { DatabaseSync } from "node:sqlite";
import { EASY_DB_BUSY_TIMEOUT_MS, getEasyDb, runEasyDbWrite } from "../easy-db/database.js";
import { runSqliteWrite } from "../easy-db/write-slot.js";
import { LIMITS } from "./contract.js";
import type {
  ManifestEntry,
  TransferOffer,
  TransferPurpose,
  TransferRefusalToken,
  TransferState,
  TransferStatus,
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
  failure?: TransferRefusalToken;
  servingRevoked?: boolean;
};

/** All writes use the normal owner; injected connections use the same nonblocking slot. */
export class TransferStore {
  readonly db: DatabaseSync;
  constructor(private readonly injected?: DatabaseSync) {
    this.db = injected ?? getEasyDb();
  }
  private write<T>(run: () => T): Promise<T> {
    return this.injected
      ? runSqliteWrite({ db: this.db, busyTimeoutMs: EASY_DB_BUSY_TIMEOUT_MS, run })
      : runEasyDbWrite(run);
  }
  get(setId: string, peerId?: string): SetRow | null {
    const row = this.db
      .prepare(
        `SELECT data, revision FROM instance_transfer_sets WHERE set_id = ?${peerId === undefined ? "" : " AND peer_id = ?"}`,
      )
      .get(...(peerId === undefined ? [setId] : [setId, peerId])) as { data: string; revision: number } | undefined;
    return row ? { ...(JSON.parse(row.data) as SetRow), revision: row.revision } : null;
  }
  list(): SetRow[] {
    return (
      this.db.prepare("SELECT data, revision FROM instance_transfer_sets").all() as Array<{
        data: string;
        revision: number;
      }>
    ).map((row) => ({ ...(JSON.parse(row.data) as SetRow), revision: row.revision }));
  }
  files(setId: string): FileRow[] {
    return (
      this.db
        .prepare("SELECT data FROM instance_transfer_files WHERE set_id = ? ORDER BY file_index")
        .all(setId) as Array<{ data: string }>
    ).map((row) => JSON.parse(row.data) as FileRow);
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
  async insert(row: SetRow, files: FileRow[] = []): Promise<boolean> {
    return this.write(() => {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const result = this.db
          .prepare(`INSERT OR IGNORE INTO instance_transfer_sets
          (set_id,direction,peer_id,purpose_kind,purpose_ref,state,manifest_sha256,file_count,total_bytes,attempts,next_attempt_at,receipt_state,revision,data)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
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
            JSON.stringify(row),
          );
        if (result.changes) {
          this.putFiles(row.setId, files);
        }
        this.db.exec("COMMIT");
        return Number(result.changes) === 1;
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    });
  }
  async change(setId: string, update: (row: SetRow, files: FileRow[]) => boolean | void): Promise<boolean> {
    return this.write(() => {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const row = this.get(setId);
        const files = row ? this.files(setId) : [];
        const before = files.map((file) => JSON.stringify(file));
        if (!row || update(row, files) === false) {
          this.db.exec("COMMIT");
          return false;
        }
        const result = this.db
          .prepare(
            `UPDATE instance_transfer_sets SET state=?, attempts=?, next_attempt_at=?, receipt_state=?, revision=revision+1, data=? WHERE set_id=? AND revision=?`,
          )
          .run(row.state, row.attempts, row.nextAttemptAt, row.receiptState, JSON.stringify(row), setId, row.revision);
        if (result.changes) {
          this.putFiles(
            setId,
            files.filter((file, index) => JSON.stringify(file) !== before[index]),
          );
        }
        this.db.exec("COMMIT");
        return Number(result.changes) === 1;
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    });
  }
}

export function projectStatus(row: SetRow, files: FileRow[]): TransferStatus {
  return {
    setId: row.setId,
    direction: row.direction,
    purpose: { ...row.purpose },
    state: row.state,
    filesDone: files.filter((f) => f.state === "arrived").length,
    filesTotal: row.offer.fileCount,
    bytesDone: files.reduce((n, f) => n + f.bytesDone, 0),
    bytesTotal: row.offer.totalBytes,
    receipt: row.receiptState,
    ...(row.failure ? { reason: row.failure } : {}),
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
  };
}
