// CRUD for backup_exports, backup_export_parts, and backup_imports tables.

import { getOrchestrationDb as getDb, sqlParams } from "../player-one-db/orchestration-store.js";
import type {
  ExportAddition,
  ExportFailureCode,
  ExportStartRequest,
  ExportWarning,
  ImportStatusV7,
  PreparedPartState,
} from "./full-contracts.js";
import type { ExportFlags, ExportScope, Selection } from "./manifest.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ExportStatus = "building" | "ready" | "failed" | "expired";
export type ImportStatus =
  | "uploading"
  | "staged"
  | "previewed"
  | "applying"
  | "applied"
  | "failed"
  | "needs_attention"
  | "cancelled";

/** Non-secret delivery metadata for an agent- or host-started export (Vault refs and written paths, never secret values). */
export interface ExportAgentDelivery {
  target: "move" | "file";
  state: "pending" | "ready" | "failed";
  unlockCodeRef?: string;
  unlockCodeTitle?: string;
  moveCodeRef?: string;
  moveCodeTitle?: string;
  moveCodeExpiresAt?: string;
  workspaceId?: string;
  folder?: string;
  writtenFiles?: string[];
  error?: string;
}

export interface ExportRecord {
  id: string;
  createdAt: number;
  createdBy: string;
  selection: Selection;
  /** Ids left out of a selection key that stays `"all"`; resolved only when the export packs. */
  exclude?: NonNullable<ExportStartRequest["exclude"]>;
  scope: ExportScope;
  flags: ExportFlags;
  status: ExportStatus;
  partCount: number | null;
  totalBytes: number | null;
  ttlExpiresAt: number | null;
  error: string | null;
  /** What kind of failure, set with `error`. */
  errorCode: ExportFailureCode | null;
  /** What it carries beyond the selection, recorded once packed (`setExportAdditions`). */
  added?: ExportAddition[];
  /** Chat session that started an agent-driven export; null when started on the page or CLI. */
  startedBySessionKey?: string | null;
  /** Epoch ms when the end-of-job system notice was sent (or permanently suppressed). */
  endNoticeSentAt?: number | null;
  /** Non-secret delivery metadata (Vault refs / workspace paths) for agent/host exports. */
  agentDelivery?: ExportAgentDelivery | null;
}

export interface ExportPartRecord {
  exportId: string;
  partNumber: number;
  filename: string;
  sha256: string;
  bytes: number;
  serveToken: string;
  /** Where the part is in its life; rows from before the prepared set read `ready`. */
  state: PreparedPartState;
}

export interface ImportRecord {
  id: string;
  createdAt: number;
  createdBy: string;
  /** The workbench's statuses plus a full restore's `previewing` and `awaiting_restart`. */
  status: ImportStatusV7;
  exportId: string | null;
  partCount: number | null;
  partsReceived: number;
  appliedAt: number | null;
  diffJson: string | null;
  resolutionJson: string | null;
  error: string | null;
  /** A restore's own state (phase, preview summary, plan digest, hold, checklist), read through `restore-state.ts`. */
  restoreJson: string | null;
  /** Chat session that started an agent-driven import; null when started on the page. */
  startedBySessionKey?: string | null;
  /** Epoch ms when the end-of-job system notice was sent (or permanently suppressed). */
  endNoticeSentAt?: number | null;
}

// ---------------------------------------------------------------------------
// Row conversion
// ---------------------------------------------------------------------------

interface ExportRow {
  id: string;
  createdAt: number;
  createdBy: string;
  selectionJson: string;
  excludeJson?: string | null;
  scopeJson: string | null;
  includeSecrets: number;
  includeWorkspaceFiles: number;
  includeDependencies: number;
  status: string;
  partCount: number | null;
  totalBytes: number | null;
  ttlExpiresAt: number | null;
  error: string | null;
  errorCode?: string | null;
  addedJson?: string | null;
  startedBySessionKey?: string | null;
  endNoticeSentAt?: number | null;
  agentDeliveryJson?: string | null;
}

function rowToExport(row: ExportRow): ExportRecord {
  return {
    id: row.id,
    createdAt: row.createdAt,
    createdBy: row.createdBy,
    selection: JSON.parse(row.selectionJson) as Selection,
    ...(row.excludeJson ? { exclude: JSON.parse(row.excludeJson) as NonNullable<ExportStartRequest["exclude"]> } : {}),
    scope: row.scopeJson ? (JSON.parse(row.scopeJson) as ExportScope) : { kind: "allProjects" },
    flags: {
      includeSecrets: row.includeSecrets === 1,
      includeWorkspaceFiles: row.includeWorkspaceFiles === 1,
      includeDependencies: row.includeDependencies === 1,
    },
    status: row.status as ExportStatus,
    partCount: row.partCount,
    totalBytes: row.totalBytes,
    ttlExpiresAt: row.ttlExpiresAt,
    error: row.error,
    errorCode: row.status === "failed" ? ((row.errorCode as ExportFailureCode | null | undefined) ?? "failed") : null,
    ...(row.addedJson ? { added: JSON.parse(row.addedJson) as ExportAddition[] } : {}),
    startedBySessionKey: row.startedBySessionKey ?? null,
    endNoticeSentAt: row.endNoticeSentAt ?? null,
    ...(row.agentDeliveryJson ? { agentDelivery: JSON.parse(row.agentDeliveryJson) as ExportAgentDelivery } : {}),
  };
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

export function createExport(
  rec: Pick<ExportRecord, "id" | "createdBy" | "selection" | "exclude" | "scope" | "flags" | "startedBySessionKey">,
): ExportRecord {
  const db = getDb();
  const now = Date.now();
  const exclude = rec.exclude && Object.keys(rec.exclude).length > 0 ? rec.exclude : undefined;
  const startedBySessionKey = rec.startedBySessionKey?.trim() ? rec.startedBySessionKey.trim() : null;
  db.prepare(
    `INSERT INTO backup_exports
       (id, createdAt, createdBy, selectionJson, excludeJson, scopeJson, includeSecrets,
        includeWorkspaceFiles, includeDependencies, status, startedBySessionKey)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'building', ?)`,
  ).run(
    ...sqlParams(
      rec.id,
      now,
      rec.createdBy,
      JSON.stringify(rec.selection),
      exclude ? JSON.stringify(exclude) : null,
      JSON.stringify(rec.scope),
      rec.flags.includeSecrets ? 1 : 0,
      rec.flags.includeWorkspaceFiles ? 1 : 0,
      rec.flags.includeDependencies ? 1 : 0,
      startedBySessionKey,
    ),
  );
  return {
    id: rec.id,
    createdAt: now,
    createdBy: rec.createdBy,
    selection: rec.selection,
    ...(exclude ? { exclude } : {}),
    scope: rec.scope,
    flags: rec.flags,
    status: "building",
    partCount: null,
    totalBytes: null,
    ttlExpiresAt: null,
    error: null,
    errorCode: null,
    startedBySessionKey,
    endNoticeSentAt: null,
  };
}

export function getExport(id: string): ExportRecord | null {
  const db = getDb();
  const row = db.prepare(`SELECT * FROM backup_exports WHERE id = ?`).get(...sqlParams(id)) as ExportRow | undefined;
  return row ? rowToExport(row) : null;
}

export function listExports(limit = 50, offset = 0): ExportRecord[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT * FROM backup_exports
       ORDER BY createdAt DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...sqlParams(limit, offset)) as unknown as ExportRow[];
  return rows.map(rowToExport);
}

/**
 * One batch of a newest-first keyset scan: the exports strictly after
 * `before` in `(createdAt, id)` descending order, or the newest when it is null.
 */
export function listExportsBefore(before: { createdAt: number; id: string } | null, limit: number): ExportRecord[] {
  const where = before ? "WHERE createdAt < ? OR (createdAt = ? AND id < ?)" : "";
  const params = before ? [before.createdAt, before.createdAt, before.id, limit] : [limit];
  const rows = getDb()
    .prepare(`SELECT * FROM backup_exports ${where} ORDER BY createdAt DESC, id DESC LIMIT ?`)
    .all(...sqlParams(...params)) as unknown as ExportRow[];
  return rows.map(rowToExport);
}

export function markExportReady(id: string, partCount: number, totalBytes: number, ttlExpiresAt: number): void {
  const db = getDb();
  db.prepare(
    `UPDATE backup_exports
       SET status = 'ready', partCount = ?, totalBytes = ?, ttlExpiresAt = ?
       WHERE id = ?`,
  ).run(...sqlParams(partCount, totalBytes, ttlExpiresAt, id));
}

/** Records what an export carries beyond its selection, so its row can say so. */
export function setExportAdditions(id: string, added: readonly ExportAddition[]): void {
  getDb()
    .prepare(`UPDATE backup_exports SET addedJson = ? WHERE id = ?`)
    .run(...sqlParams(added.length > 0 ? JSON.stringify(added) : null, id));
}

/** Records non-secret delivery metadata (Vault refs / workspace paths) for an agent- or host-started export. */
export function setExportAgentDelivery(id: string, delivery: ExportAgentDelivery | null): void {
  getDb()
    .prepare(`UPDATE backup_exports SET agentDeliveryJson = ? WHERE id = ?`)
    .run(...sqlParams(delivery ? JSON.stringify(delivery) : null, id));
}

/** The most notes an export keeps; beyond them the counts say how many more there were. */
export const EXPORT_NOTES_KEPT = 20_000;

let notesKept = EXPORT_NOTES_KEPT;

/** Tests: how many notes an export keeps (null restores the default). */
export function setExportNotesKeptForTests(kept: number | null): void {
  notesKept = kept ?? EXPORT_NOTES_KEPT;
}

/** One thing a finished export recorded, as kept with it (`backup_export_notes`). */
export type ExportNoteRecord =
  | { kind: "skipped"; type: string; id: string; reason: string; group: string; secretName: boolean }
  | ExportWarning;

/**
 * Keeps everything an export recorded about itself with it, a row each, in
 * order, up to `EXPORT_NOTES_KEPT`; returns how many were kept.
 */
export function setExportNotes(id: string, notes: readonly ExportNoteRecord[]): number {
  const db = getDb();
  const insert = db.prepare(
    `INSERT INTO backup_export_notes (exportId, seq, kind, type, id, reason, archivePath, groupName, secretName)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const kept = notes.slice(0, notesKept);
  db.exec("BEGIN");
  try {
    db.prepare(`DELETE FROM backup_export_notes WHERE exportId = ?`).run(...sqlParams(id));
    kept.forEach((note, seq) => {
      if (note.kind === "skipped") {
        insert.run(
          ...sqlParams(id, seq, "skipped", note.type, note.id, note.reason, null, note.group, note.secretName ? 1 : 0),
        );
      } else {
        insert.run(...sqlParams(id, seq, note.kind, null, null, null, note.archivePath, note.group, 0));
      }
    });
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return kept.length;
}

/** The notes a caller who may not read paths is shown row by row (the rest are counted per store). */
const READER_ROWS = "AND secretName = 0 AND kind <> 'tokenShape'";

interface NoteRow {
  seq: number;
  kind: string;
  type: string | null;
  id: string | null;
  reason: string | null;
  archivePath: string | null;
  groupName: string;
  secretName: number;
}

/** True when an export kept its notes in their own rows (exports made before kept them in the audit entry). */
export function hasExportNotes(id: string): boolean {
  return Boolean(
    getDb()
      .prepare(`SELECT 1 FROM backup_export_notes WHERE exportId = ? LIMIT 1`)
      .get(...sqlParams(id)),
  );
}

/**
 * A page of an export's notes after `afterSeq`, in order. Without `paths`
 * (any caller but an administrator) the files left out for their names and
 * the files carried with text shaped like a credential are not among them.
 */
export function pageExportNotes(
  id: string,
  options: { afterSeq: number; limit: number; paths: boolean },
): Array<ExportNoteRecord & { seq: number }> {
  const rows = getDb()
    .prepare(
      `SELECT seq, kind, type, id, reason, archivePath, groupName, secretName FROM backup_export_notes
        WHERE exportId = ? AND seq > ? ${options.paths ? "" : READER_ROWS}
        ORDER BY seq LIMIT ?`,
    )
    .all(...sqlParams(id, options.afterSeq, options.limit)) as unknown as NoteRow[];
  return rows.map((row) =>
    row.kind === "skipped"
      ? {
          seq: row.seq,
          kind: "skipped" as const,
          type: row.type ?? "",
          id: row.id ?? "",
          reason: row.reason ?? "",
          group: row.groupName,
          secretName: row.secretName === 1,
        }
      : {
          seq: row.seq,
          kind: row.kind === "masked" ? ("masked" as const) : ("tokenShape" as const),
          archivePath: row.archivePath ?? "",
          group: row.groupName,
        },
  );
}

/** How many notes an export kept; without `paths`, only those a reader is shown (`pageExportNotes`). */
export function countExportNotes(id: string, paths: boolean): number {
  const row = getDb()
    .prepare(`SELECT count(*) AS n FROM backup_export_notes WHERE exportId = ? ${paths ? "" : READER_ROWS}`)
    .get(...sqlParams(id)) as { n: number };
  return row.n;
}

/**
 * Per store, the files an export left out for a credential store's name and
 * the files it carried holding text shaped like a credential: what a caller
 * who may not read their paths is told instead.
 */
export function readerNoteCountsByGroup(
  id: string,
): Array<{ group: string; secretFiles: number; flaggedFiles: number }> {
  return getDb()
    .prepare(
      `SELECT groupName AS "group",
              sum(CASE WHEN secretName = 1 THEN 1 ELSE 0 END) AS secretFiles,
              sum(CASE WHEN kind = 'tokenShape' THEN 1 ELSE 0 END) AS flaggedFiles
         FROM backup_export_notes
        WHERE exportId = ? AND (secretName = 1 OR kind = 'tokenShape')
        GROUP BY groupName ORDER BY groupName`,
    )
    .all(...sqlParams(id)) as unknown as Array<{ group: string; secretFiles: number; flaggedFiles: number }>;
}

export function markExportFailed(id: string, error: string, code: ExportFailureCode = "failed"): void {
  const db = getDb();
  db.prepare(`UPDATE backup_exports SET status = 'failed', error = ?, errorCode = ? WHERE id = ?`).run(
    ...sqlParams(error, code, id),
  );
}

/**
 * An export whose time is up: its row stays for the record, its notes go (up
 * to `EXPORT_NOTES_KEPT` rows nobody can act on any more). Its parts' rows
 * stay, a row each, for the history its status shows.
 */
export function markExportExpired(id: string): void {
  const db = getDb();
  db.exec("BEGIN");
  try {
    db.prepare(`UPDATE backup_exports SET status = 'expired' WHERE id = ?`).run(...sqlParams(id));
    db.prepare(`DELETE FROM backup_export_notes WHERE exportId = ?`).run(...sqlParams(id));
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/**
 * Deletes the notes of every export that has ended without them mattering:
 * expired or failed, or no longer there. The cleaner runs it on every pass,
 * its first at boot, so exports that expired before notes were deleted with
 * them are cleared once; afterwards it finds nothing. Returns the rows deleted.
 */
export function deleteNotesOfEndedExports(): number {
  const result = getDb()
    .prepare(
      `DELETE FROM backup_export_notes
        WHERE exportId NOT IN (SELECT id FROM backup_exports WHERE status NOT IN ('expired', 'failed'))`,
    )
    .run();
  return Number(result.changes);
}

export function deleteExport(id: string): void {
  const db = getDb();
  db.exec("BEGIN");
  try {
    db.prepare(`DELETE FROM backup_export_parts WHERE exportId = ?`).run(...sqlParams(id));
    db.prepare(`DELETE FROM backup_export_notes WHERE exportId = ?`).run(...sqlParams(id));
    db.prepare(`DELETE FROM backup_prepared_sets WHERE exportId = ?`).run(...sqlParams(id));
    db.prepare(`DELETE FROM backup_exports WHERE id = ?`).run(...sqlParams(id));
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function listExpiredExports(now = Date.now()): ExportRecord[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT * FROM backup_exports
       WHERE status = 'ready' AND ttlExpiresAt IS NOT NULL AND ttlExpiresAt <= ?`,
    )
    .all(...sqlParams(now)) as unknown as ExportRow[];
  return rows.map(rowToExport);
}

// ---------------------------------------------------------------------------
// Export parts
// ---------------------------------------------------------------------------

export function addExportPart(part: Omit<ExportPartRecord, "state"> & { state?: PreparedPartState }): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO backup_export_parts
       (exportId, partNumber, filename, sha256, bytes, serveToken, state)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    ...sqlParams(
      part.exportId,
      part.partNumber,
      part.filename,
      part.sha256,
      part.bytes,
      part.serveToken,
      part.state ?? "ready",
    ),
  );
}

/** Move a part along its life, or give it a new link. */
export function updateExportPart(
  exportId: string,
  partNumber: number,
  patch: Partial<Pick<ExportPartRecord, "state" | "serveToken">>,
): void {
  const db = getDb();
  if (patch.state !== undefined) {
    db.prepare(`UPDATE backup_export_parts SET state = ? WHERE exportId = ? AND partNumber = ?`).run(
      ...sqlParams(patch.state, exportId, partNumber),
    );
  }
  if (patch.serveToken !== undefined) {
    db.prepare(`UPDATE backup_export_parts SET serveToken = ? WHERE exportId = ? AND partNumber = ?`).run(
      ...sqlParams(patch.serveToken, exportId, partNumber),
    );
  }
}

export function getExportPart(exportId: string, partNumber: number): ExportPartRecord | null {
  const db = getDb();
  const row = db
    .prepare(`SELECT * FROM backup_export_parts WHERE exportId = ? AND partNumber = ?`)
    .get(...sqlParams(exportId, partNumber)) as ExportPartRecord | undefined;
  return row ?? null;
}

/** Exports still building: a restart ends their run, and the reaper fails them. */
export function listBuildingExports(): ExportRecord[] {
  const db = getDb();
  const rows = db.prepare(`SELECT * FROM backup_exports WHERE status = 'building'`).all() as unknown as ExportRow[];
  return rows.map(rowToExport);
}

export function listExportParts(exportId: string): ExportPartRecord[] {
  const db = getDb();
  return db
    .prepare(
      `SELECT * FROM backup_export_parts
       WHERE exportId = ?
       ORDER BY partNumber ASC`,
    )
    .all(...sqlParams(exportId)) as unknown as ExportPartRecord[];
}

// ---------------------------------------------------------------------------
// Imports
// ---------------------------------------------------------------------------

export function createImport(
  id: string,
  createdBy: string,
  options: { startedBySessionKey?: string | null } = {},
): ImportRecord {
  const db = getDb();
  const now = Date.now();
  const startedBySessionKey = options.startedBySessionKey?.trim() ? options.startedBySessionKey.trim() : null;
  db.prepare(
    `INSERT INTO backup_imports (id, createdAt, createdBy, status, partsReceived, startedBySessionKey)
     VALUES (?, ?, ?, 'uploading', 0, ?)`,
  ).run(...sqlParams(id, now, createdBy, startedBySessionKey));
  return {
    id,
    createdAt: now,
    createdBy,
    status: "uploading",
    exportId: null,
    partCount: null,
    partsReceived: 0,
    appliedAt: null,
    diffJson: null,
    resolutionJson: null,
    error: null,
    restoreJson: null,
    startedBySessionKey,
    endNoticeSentAt: null,
  };
}

export function getImport(id: string): ImportRecord | null {
  const db = getDb();
  const row = db.prepare(`SELECT * FROM backup_imports WHERE id = ?`).get(...sqlParams(id)) as ImportRecord | undefined;
  return row
    ? {
        ...row,
        restoreJson: row.restoreJson ?? null,
        startedBySessionKey: row.startedBySessionKey ?? null,
        endNoticeSentAt: row.endNoticeSentAt ?? null,
      }
    : null;
}

/**
 * Applied imports whose staging has not been deleted yet, oldest first: what
 * the applied-staging sweep has to do. One indexed query, so a sweep with
 * nothing to do reads no folder.
 */
export function listAppliedImportsWithStaging(): string[] {
  const rows = getDb()
    .prepare(
      `SELECT id FROM backup_imports WHERE status = 'applied' AND stagingClearedAt IS NULL ORDER BY createdAt ASC`,
    )
    .all() as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

/** Records that an applied import's staging is gone (`listAppliedImportsWithStaging` no longer lists it). */
export function markImportStagingCleared(id: string, at: number = Date.now()): void {
  getDb()
    .prepare(`UPDATE backup_imports SET stagingClearedAt = ? WHERE id = ?`)
    .run(...sqlParams(at, id));
}

/** Imports in any of `statuses`, oldest first: what the boot reconcile settles after a restart. */
export function listImportsByStatus(statuses: readonly ImportStatusV7[]): ImportRecord[] {
  if (statuses.length === 0) {
    return [];
  }
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT * FROM backup_imports WHERE status IN (${statuses.map(() => "?").join(", ")}) ORDER BY createdAt ASC`,
    )
    .all(...sqlParams(...statuses)) as unknown as ImportRecord[];
  return rows.map((row) => ({
    ...row,
    restoreJson: row.restoreJson ?? null,
    startedBySessionKey: row.startedBySessionKey ?? null,
    endNoticeSentAt: row.endNoticeSentAt ?? null,
  }));
}

export function updateImportStatus(
  id: string,
  status: ImportStatusV7,
  patch: Partial<
    Pick<
      ImportRecord,
      "exportId" | "partCount" | "partsReceived" | "diffJson" | "resolutionJson" | "error" | "appliedAt" | "restoreJson"
    >
  > = {},
): void {
  const db = getDb();
  const sets: string[] = ["status = ?"];
  const params: unknown[] = [status];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) {
      continue;
    }
    sets.push(`${key} = ?`);
    params.push(value);
  }
  params.push(id);
  db.prepare(`UPDATE backup_imports SET ${sets.join(", ")} WHERE id = ?`).run(...sqlParams(...params));
}

/** Rewrite a restore's own state without touching the import's status. */
export function updateImportRestoreJson(id: string, restoreJson: string): void {
  const db = getDb();
  db.prepare(`UPDATE backup_imports SET restoreJson = ? WHERE id = ?`).run(...sqlParams(restoreJson, id));
}

export function incrementImportPartsReceived(id: string): number {
  const db = getDb();
  db.prepare(`UPDATE backup_imports SET partsReceived = partsReceived + 1 WHERE id = ?`).run(...sqlParams(id));
  const row = db.prepare(`SELECT partsReceived FROM backup_imports WHERE id = ?`).get(...sqlParams(id)) as
    | { partsReceived: number }
    | undefined;
  return row?.partsReceived ?? 0;
}

/**
 * Recent imports, newest first, as `listExports` lists exports; the `backup_status` agent tool
 * reads them here. Each row is read through `getImport`, so every import is shaped one way.
 */
export function listImports(limit = 50, offset = 0): ImportRecord[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT id FROM backup_imports
       ORDER BY createdAt DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...sqlParams(limit, offset)) as unknown as Array<{ id: string }>;
  return rows.map((row) => getImport(row.id)).filter((record): record is ImportRecord => record !== null);
}

// ---------------------------------------------------------------------------
// End-of-job chat notices
// ---------------------------------------------------------------------------

/** Records the starting chat on an import that does not already have one; never overwrites an existing starting chat. */
export function setImportStartedBySessionKeyIfUnset(id: string, sessionKey: string): void {
  const trimmed = sessionKey.trim();
  if (!trimmed) {
    return;
  }
  getDb()
    .prepare(`UPDATE backup_imports SET startedBySessionKey = ? WHERE id = ? AND startedBySessionKey IS NULL`)
    .run(...sqlParams(trimmed, id));
}

/**
 * Atomically claims the one end-of-job notice for an agent-started export or
 * import. Returns true only on the first claim, so concurrent paths or a boot
 * recovery pass can never deliver a second notice.
 */
export function claimBackupEndNotice(kind: "export" | "import", id: string, at: number = Date.now()): boolean {
  const table = kind === "export" ? "backup_exports" : "backup_imports";
  const result = getDb()
    .prepare(
      `UPDATE ${table}
          SET endNoticeSentAt = ?
        WHERE id = ? AND startedBySessionKey IS NOT NULL AND endNoticeSentAt IS NULL`,
    )
    .run(...sqlParams(at, id));
  return Number(result.changes) === 1;
}

/** Releases a claimed end-of-job notice after a transient delivery failure so boot recovery can retry. */
export function unclaimBackupEndNotice(kind: "export" | "import", id: string): void {
  const table = kind === "export" ? "backup_exports" : "backup_imports";
  getDb()
    .prepare(`UPDATE ${table} SET endNoticeSentAt = NULL WHERE id = ?`)
    .run(...sqlParams(id));
}

/** Terminal agent-started exports whose end-of-job notice has not been sent yet, oldest first. */
export function listExportsPendingEndNotice(): ExportRecord[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM backup_exports
        WHERE startedBySessionKey IS NOT NULL
          AND endNoticeSentAt IS NULL
          AND status IN ('ready', 'failed', 'expired')
        ORDER BY createdAt ASC`,
    )
    .all() as unknown as ExportRow[];
  return rows.map(rowToExport);
}

/** Terminal agent-started imports whose end-of-job notice has not been sent yet, oldest first. */
export function listImportsPendingEndNotice(): ImportRecord[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM backup_imports
        WHERE startedBySessionKey IS NOT NULL
          AND endNoticeSentAt IS NULL
          AND status IN ('applied', 'failed', 'needs_attention', 'cancelled')
        ORDER BY createdAt ASC`,
    )
    .all() as unknown as ImportRecord[];
  return rows.map((row) => ({
    ...row,
    restoreJson: row.restoreJson ?? null,
    startedBySessionKey: row.startedBySessionKey ?? null,
    endNoticeSentAt: row.endNoticeSentAt ?? null,
  }));
}
