import crypto from "node:crypto";
import type { Database } from "./db.js";
import type { SearchDocument, SearchRunSource, SearchRunStats } from "./types.js";

function readPositiveIntEnv(envName: string, fallback: number): number {
  const raw = process.env[envName];
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const MAX_UPSERT_BATCH_SIZE = readPositiveIntEnv("SEARCH_INDEXER_UPSERT_BATCH_SIZE", 200);
const MAX_DELETE_BATCH_SIZE = readPositiveIntEnv("SEARCH_INDEXER_DELETE_BATCH_SIZE", 200);
const TARGET_BATCH_MS = readPositiveIntEnv("SEARCH_INDEXER_TARGET_BATCH_MS", 40);
const BATCH_CHECK_EVERY = readPositiveIntEnv("SEARCH_INDEXER_BATCH_CHECK_EVERY", 25);
const PROFILE_WRITE_BATCHES = process.env.SEARCH_INDEXER_PROFILE_WRITE_BATCHES === "1";
const SLOW_WRITE_BATCH_MS = readPositiveIntEnv("SEARCH_INDEXER_SLOW_WRITE_BATCH_MS", 250);

function logWriteBatch(kind: "upsert" | "delete", params: {
  start: number;
  end: number;
  total: number;
  elapsedMs: number;
  label?: string;
}): void {
  if (!PROFILE_WRITE_BATCHES && params.elapsedMs < SLOW_WRITE_BATCH_MS) return;
  const label = params.label ? `:${params.label}` : "";
  console.log(
    `[write-batch] ${kind}${label} batch=${params.start + 1}-${params.end}/${params.total} `
      + `size=${params.end - params.start} elapsed=${Math.round(params.elapsedMs)}ms`,
  );
}

export function createRunId(): string {
  return crypto.randomUUID();
}

export function beginRun(params: {
  db: Database;
  runId: string;
  runType: "full" | "incremental" | "scope" | "replace" | "patch";
  source: SearchRunSource;
}): void {
  const startedAt = new Date().toISOString();
  params.db.prepare(
    `INSERT INTO search_sync_runs
      (id, run_type, source, status, started_at, progress_at, processed_count, upserted_count, deleted_count, error_count)
     VALUES (?, ?, ?, 'running', ?, ?, 0, 0, 0, 0)`,
  ).run(params.runId, params.runType, params.source, startedAt, startedAt);
}

/**
 * Drop a run that turned out to do nothing worth recording, while it is still
 * running. A finished run is never removed.
 */
export function discardRun(db: Database, runId: string): void {
  db.prepare("DELETE FROM search_sync_runs WHERE id = ? AND status = 'running'").run(runId);
}

/**
 * Publish what a still-running sweep has done so far. Without this a run row keeps its
 * opening zeros until it completes, so `search_index_status` shows a healthy multi-minute
 * reindex and a wedged one identically -- zero work, no errors, status running (issue #402).
 * Writes are throttled by the caller and are pure observability: the indexed documents and
 * the resume cursors are already durable by the time progress is reported.
 *
 * Scoped to `status = 'running'` so a late write can never reopen or overwrite a run that
 * has already recorded its final counts.
 */
export function recordRunProgress(params: {
  db: Database;
  runId: string;
  stats: SearchRunStats;
}): void {
  params.db.prepare(
    `UPDATE search_sync_runs
        SET processed_count = ?,
            upserted_count = ?,
            deleted_count = ?,
            error_count = ?,
            held_back_count = ?,
            progress_at = ?
      WHERE id = ? AND status = 'running'`,
  ).run(
    params.stats.processed,
    params.stats.upserted,
    params.stats.deleted,
    params.stats.errors,
    params.stats.heldBack ?? 0,
    new Date().toISOString(),
    params.runId,
  );
}

export function completeRun(params: {
  db: Database;
  runId: string;
  status: "done" | "failed";
  stats: SearchRunStats;
  errorText?: string;
}): void {
  const finishedAt = new Date().toISOString();
  const updated = params.db.prepare(
    `UPDATE search_sync_runs
        SET status = ?,
            finished_at = ?,
            processed_count = ?,
            upserted_count = ?,
            deleted_count = ?,
            error_count = ?,
            held_back_count = ?,
            error_text = ?
      WHERE id = ?`,
  ).run(
    params.status,
    finishedAt,
    params.stats.processed,
    params.stats.upserted,
    params.stats.deleted,
    params.stats.errors,
    params.stats.heldBack ?? 0,
    params.errorText ?? null,
    params.runId,
  ).changes;

  // Belt-and-braces: if the row is gone (it should no longer be -- pruning preserves
  // running rows), completion still leaves a record. A failed sweep that vanishes
  // entirely is the worst observability outcome, so recreate the row rather than no-op.
  if (updated === 0) {
    params.db.prepare(
      `INSERT INTO search_sync_runs
        (id, run_type, source, status, started_at, finished_at, progress_at,
         processed_count, upserted_count, deleted_count, error_count, held_back_count, error_text)
       VALUES (?, 'unknown', 'unknown', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      params.runId,
      params.status,
      finishedAt,
      finishedAt,
      finishedAt,
      params.stats.processed,
      params.stats.upserted,
      params.stats.deleted,
      params.stats.errors,
      params.stats.heldBack ?? 0,
      params.errorText ?? null,
    );
  }

  pruneOldRuns(params.db, 50);
}

export function loadExistingDocumentIds(db: Database): Set<string> {
  const rows = db.prepare("SELECT doc_id FROM search_documents").all();
  return new Set(rows.map((row) => String(row.doc_id)));
}

/**
 * Load the stored change marker (`staleness_key`) per scope for a given document type --
 * one row per scope, not per document. The streaming delta sweep compares these to the
 * freshly-computed transcript `rev` to decide which sessions to skip without parsing.
 */
export function loadScopeMarkers(db: Database, type: string): Map<string, string> {
  const rows = db.prepare(
    "SELECT scope_key, staleness_key FROM search_documents WHERE type = ? AND scope_key IS NOT NULL",
  ).all(type);
  const markers = new Map<string, string>();
  for (const row of rows) {
    if (row.staleness_key != null) markers.set(String(row.scope_key), String(row.staleness_key));
  }
  return markers;
}

export type SearchSyncCursor = {
  value?: string;
  seenRunId?: string;
  updatedAt: string;
};

export function readSyncCursor(db: Database, source: string): SearchSyncCursor | null {
  const row = db
    .prepare(
      "SELECT cursor_value, seen_run_id, updated_at FROM search_sync_cursors WHERE source = ?",
    )
    .get(source);
  if (!row) return null;
  return {
    ...(row.cursor_value == null ? {} : { value: String(row.cursor_value) }),
    ...(row.seen_run_id == null ? {} : { seenRunId: String(row.seen_run_id) }),
    updatedAt: String(row.updated_at),
  };
}

export function writeSyncCursor(params: {
  db: Database;
  source: string;
  value?: string;
  seenRunId?: string;
  preserveSeenRunId?: boolean;
}): void {
  params.db.prepare(
    `INSERT INTO search_sync_cursors (source, cursor_value, seen_run_id, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(source) DO UPDATE SET
       cursor_value = excluded.cursor_value,
       seen_run_id = CASE
         WHEN ? THEN search_sync_cursors.seen_run_id
         ELSE excluded.seen_run_id
       END,
       updated_at = excluded.updated_at`,
  ).run(
    params.source,
    params.value ?? null,
    params.seenRunId ?? null,
    new Date().toISOString(),
    params.preserveSeenRunId ? 1 : 0,
  );
}

export function deleteSyncCursor(db: Database, source: string): void {
  db.prepare("DELETE FROM search_sync_cursors WHERE source = ?").run(source);
}

/**
 * Stamp a cursor row as seen by a catalogue sweep without touching its value,
 * creating an empty row if there is none. A sweep stamps every session it
 * visits; a session it held back or failed on must be stamped too, or the
 * missing-scope sweep would visit it again in the same run.
 */
export function touchSyncCursorSeen(db: Database, source: string, seenRunId: string): void {
  db.prepare(
    `INSERT INTO search_sync_cursors (source, cursor_value, seen_run_id, updated_at)
     VALUES (?, NULL, ?, ?)
     ON CONFLICT(source) DO UPDATE SET seen_run_id = excluded.seen_run_id`,
  ).run(source, seenRunId, new Date().toISOString());
}

/** An item a sweep could not index, from `search_index_failures`. */
export type IndexFailure = {
  scopeKey: string;
  errorCode: string;
  /** The item's revision when it last failed (a session's catalogue `rev`). */
  itemRev: string | null;
  attempts: number;
  firstFailedAt: string;
  lastFailedAt: string;
  nextRetryAt: string;
};

const INDEX_FAILURE_COLUMNS =
  "scope_key, error_code, item_rev, attempts, first_failed_at, last_failed_at, next_retry_at";

function indexFailureFromRow(row: Record<string, unknown>): IndexFailure {
  return {
    scopeKey: String(row.scope_key),
    errorCode: String(row.error_code),
    itemRev: row.item_rev == null ? null : String(row.item_rev),
    attempts: Number(row.attempts),
    firstFailedAt: String(row.first_failed_at),
    lastFailedAt: String(row.last_failed_at),
    nextRetryAt: String(row.next_retry_at),
  };
}

export function readIndexFailure(db: Database, scopeKey: string): IndexFailure | null {
  const row = db
    .prepare(`SELECT ${INDEX_FAILURE_COLUMNS} FROM search_index_failures WHERE scope_key = ?`)
    .get(scopeKey);
  return row ? indexFailureFromRow(row) : null;
}

export function writeIndexFailure(db: Database, failure: IndexFailure): void {
  db.prepare(
    `INSERT INTO search_index_failures (${INDEX_FAILURE_COLUMNS})
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(scope_key) DO UPDATE SET
       error_code = excluded.error_code,
       item_rev = excluded.item_rev,
       attempts = excluded.attempts,
       first_failed_at = excluded.first_failed_at,
       last_failed_at = excluded.last_failed_at,
       next_retry_at = excluded.next_retry_at`,
  ).run(
    failure.scopeKey,
    failure.errorCode,
    failure.itemRev,
    failure.attempts,
    failure.firstFailedAt,
    failure.lastFailedAt,
    failure.nextRetryAt,
  );
}

export function clearIndexFailure(db: Database, scopeKey: string): void {
  db.prepare("DELETE FROM search_index_failures WHERE scope_key = ?").run(scopeKey);
}

/** Forget every failure under a scope prefix, e.g. when a forced sweep starts. */
export function clearIndexFailures(db: Database, scopePrefix: string): number {
  return db
    .prepare("DELETE FROM search_index_failures WHERE substr(scope_key, 1, ?) = ?")
    .run(scopePrefix.length, scopePrefix).changes;
}

/** The most recent failures, newest first. */
export function listIndexFailures(db: Database, limit: number): IndexFailure[] {
  return db
    .prepare(
      `SELECT ${INDEX_FAILURE_COLUMNS} FROM search_index_failures
       ORDER BY last_failed_at DESC, scope_key ASC LIMIT ?`,
    )
    .all(limit)
    .map(indexFailureFromRow);
}

export function countIndexFailures(db: Database): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM search_index_failures").get();
  return Number(row?.n ?? 0);
}

/**
 * Session scopes the indexer holds anything for (a cursor, documents or a
 * failure mark) that the sweep `seenRunId` has not visited. A mark counts: a
 * session that failed in the live trigger before it was ever indexed has no
 * cursor and no documents, and without it the mark would outlive the session.
 */
export function listSessionScopesNotSeen(params: {
  db: Database;
  seenRunId: string;
  limit?: number;
}): string[] {
  return params.db
    .prepare(
      `SELECT scope_key
       FROM (
         SELECT source AS scope_key
         FROM search_sync_cursors
         WHERE source LIKE 'session:%'
           AND COALESCE(seen_run_id, '') != ?
         UNION
         SELECT DISTINCT d.scope_key
         FROM search_documents d
         LEFT JOIN search_sync_cursors c ON c.source = d.scope_key
         WHERE d.scope_key LIKE 'session:%'
           AND COALESCE(c.seen_run_id, '') != ?
         UNION
         SELECT f.scope_key
         FROM search_index_failures f
         LEFT JOIN search_sync_cursors c ON c.source = f.scope_key
         WHERE f.scope_key LIKE 'session:%'
           AND COALESCE(c.seen_run_id, '') != ?
       )
       LIMIT ?`,
    )
    .all(
      params.seenRunId,
      params.seenRunId,
      params.seenRunId,
      params.limit ?? MAX_DELETE_BATCH_SIZE,
    )
    .map((row) => String(row.scope_key));
}

/** Every distinct, non-null scope_key currently in the index -- used for the orphan sweep. */
export function listDistinctScopeKeys(db: Database): string[] {
  return db
    .prepare("SELECT DISTINCT scope_key FROM search_documents WHERE scope_key IS NOT NULL")
    .all()
    .map((row) => String(row.scope_key));
}

export function loadExistingDocumentStates(db: Database): Map<string, { stalenessKey?: string; contentHash?: string }> {
  const rows = db.prepare(
    "SELECT doc_id, staleness_key, content_hash FROM search_documents",
  ).all();

  return new Map(
    rows.map((row) => [
      String(row.doc_id),
      {
        stalenessKey: row.staleness_key != null ? String(row.staleness_key) : undefined,
        contentHash: row.content_hash != null ? String(row.content_hash) : undefined,
      },
    ]),
  );
}

export function loadScopeDocumentStates(
  db: Database,
  scopeKey: string,
): Map<string, { stalenessKey?: string; contentHash?: string }> {
  const rows = db.prepare(
    "SELECT doc_id, staleness_key, content_hash FROM search_documents WHERE scope_key = ?",
  ).all(scopeKey);

  return new Map(
    rows.map((row) => [
      String(row.doc_id),
      {
        stalenessKey: row.staleness_key != null ? String(row.staleness_key) : undefined,
        contentHash: row.content_hash != null ? String(row.content_hash) : undefined,
      },
    ]),
  );
}

/**
 * Stored states for a handful of named documents, for a partial payload whose
 * contract is "compare the documents you were given against their stored state".
 * Loading the whole scope would be O(scope) work for an O(change) request, which
 * is the shape #535 exists to remove.
 */
export function loadDocumentStatesByIds(
  db: Database,
  docIds: string[],
): Map<string, { stalenessKey?: string; contentHash?: string }> {
  const states = new Map<string, { stalenessKey?: string; contentHash?: string }>();
  const CHUNK = 500;
  for (let start = 0; start < docIds.length; start += CHUNK) {
    const chunk = docIds.slice(start, start + CHUNK);
    const rows = db.prepare(
      `SELECT doc_id, staleness_key, content_hash FROM search_documents WHERE doc_id IN (${chunk.map(() => "?").join(",")})`,
    ).all(...chunk);
    for (const row of rows) {
      states.set(String(row.doc_id), {
        stalenessKey: row.staleness_key != null ? String(row.staleness_key) : undefined,
        contentHash: row.content_hash != null ? String(row.content_hash) : undefined,
      });
    }
  }
  return states;
}

/** Rows currently held for one scope: what a partial writer compares against its own view. */
export function countScopeDocuments(db: Database, scopeKey: string): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM search_documents WHERE scope_key = ?").get(scopeKey);
  return Number(row?.n ?? 0);
}

export function loadScopeTypeDocumentStates(
  db: Database,
  scopeKey: string,
  type: string,
): Map<string, { stalenessKey?: string; contentHash?: string }> {
  const rows = db.prepare(
    `SELECT doc_id, staleness_key, content_hash
     FROM search_documents
     WHERE scope_key = ? AND type = ?`,
  ).all(scopeKey, type);

  return new Map(
    rows.map((row) => [
      String(row.doc_id),
      {
        stalenessKey: row.staleness_key != null ? String(row.staleness_key) : undefined,
        contentHash: row.content_hash != null ? String(row.content_hash) : undefined,
      },
    ]),
  );
}

export function classifyDocumentsToUpsert(params: {
  documents: SearchDocument[];
  existingStates: Map<string, { stalenessKey?: string; contentHash?: string }>;
}): {
  activeIds: Set<string>;
  documentsToUpsert: SearchDocument[];
} {
  const activeIds = new Set<string>();
  const documentsToUpsert: SearchDocument[] = [];

  for (const doc of params.documents) {
    activeIds.add(doc.id);
    const existing = params.existingStates.get(doc.id);
    if (!existing) {
      documentsToUpsert.push(doc);
      continue;
    }

    const contentHash = hashDocument(doc);
    const nextStalenessKey = resolveStalenessKey(doc, contentHash);
    if (
      existing.stalenessKey !== nextStalenessKey ||
      existing.contentHash !== contentHash
    ) {
      documentsToUpsert.push(doc);
    }
  }

  return { activeIds, documentsToUpsert };
}

export async function upsertDocumentRows(params: {
  db: Database;
  documents: SearchDocument[];
}): Promise<void> {
  if (params.documents.length === 0) return;
  const now = new Date().toISOString();
  const stmt = params.db.prepare(
    `INSERT INTO search_documents
      (doc_id, type, source_id, title, body, scope_key, staleness_key, content_hash,
       created_at, updated_at, job_id, run_id, task_id, agent_id,
       workspace_id, workspace_path, skill_key, session_key, session_title,
       lineage, seq, entry_id, entry_ts, turn_no, chunk_no, chunk_count,
       message_role, message_speaker, public_chat, message_created_at,
       tags, created_at_ts, updated_at_ts,
       source_updated_at, indexed_at, status, last_error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'indexed', NULL)
     ON CONFLICT(doc_id) DO UPDATE SET
       type = excluded.type,
       source_id = excluded.source_id,
       title = excluded.title,
       body = excluded.body,
       scope_key = excluded.scope_key,
       staleness_key = excluded.staleness_key,
       content_hash = excluded.content_hash,
       created_at = excluded.created_at,
       updated_at = excluded.updated_at,
       job_id = excluded.job_id,
       run_id = excluded.run_id,
       task_id = excluded.task_id,
       agent_id = excluded.agent_id,
       workspace_id = excluded.workspace_id,
       workspace_path = excluded.workspace_path,
       skill_key = excluded.skill_key,
       session_key = excluded.session_key,
       session_title = excluded.session_title,
       lineage = excluded.lineage,
       seq = excluded.seq,
       entry_id = excluded.entry_id,
       entry_ts = excluded.entry_ts,
       turn_no = excluded.turn_no,
       chunk_no = excluded.chunk_no,
       chunk_count = excluded.chunk_count,
       message_role = excluded.message_role,
       message_speaker = excluded.message_speaker,
       public_chat = excluded.public_chat,
       message_created_at = excluded.message_created_at,
       tags = excluded.tags,
       created_at_ts = excluded.created_at_ts,
       updated_at_ts = excluded.updated_at_ts,
       source_updated_at = excluded.source_updated_at,
       indexed_at = excluded.indexed_at,
       status = 'indexed',
       last_error = NULL`,
  );

  for (let start = 0; start < params.documents.length;) {
    let end = start;
    const batchStartedAt = performance.now();
    params.db.exec("BEGIN");
    try {
      for (; end < params.documents.length; end++) {
        const doc = params.documents[end];
        // content_hash override: see SearchDocument.content_hash -- enriched workspace
        // docs pin the hash of their unenriched base so path-only payloads still match.
        const contentHash = doc.content_hash ?? hashDocument(doc);
        const stalenessKey = resolveStalenessKey(doc, contentHash);
        stmt.run(
          doc.id,
          doc.type,
          doc.source_id,
          doc.title ?? "",
          doc.body ?? "",
          doc.scope_key ?? null,
          stalenessKey,
          contentHash,
          doc.created_at ?? null,
          doc.updated_at ?? null,
          doc.job_id ?? null,
          doc.run_id ?? null,
          doc.task_id ?? null,
          doc.agent_id ?? null,
          doc.workspace_id ?? null,
          doc.workspace_path ?? null,
          doc.skill_key ?? null,
          doc.session_key ?? null,
          doc.session_title ?? null,
          doc.lineage ?? null,
          doc.seq ?? null,
          doc.entry_id ?? null,
          doc.entry_ts ?? null,
          doc.turn_no ?? null,
          doc.chunk_no ?? null,
          doc.chunk_count ?? null,
          doc.message_role ?? null,
          doc.message_speaker ?? null,
          doc.public_chat ?? null,
          doc.message_created_at ?? null,
          doc.tags ? JSON.stringify(doc.tags) : null,
          doc.created_at_ts ?? null,
          doc.updated_at_ts ?? null,
          doc.updated_at ?? null,
          now,
        );

        const processed = end - start + 1;
        if (processed >= MAX_UPSERT_BATCH_SIZE) {
          end += 1;
          break;
        }
        if (processed % BATCH_CHECK_EVERY === 0 && performance.now() - batchStartedAt >= TARGET_BATCH_MS) {
          end += 1;
          break;
        }
      }
      writeMetaCursorValue(params.db, LAST_INDEXED_AT_CURSOR, now);
      params.db.exec("COMMIT");
    } catch (err) {
      params.db.exec("ROLLBACK");
      throw err;
    }
    logWriteBatch("upsert", {
      start,
      end,
      total: params.documents.length,
      elapsedMs: performance.now() - batchStartedAt,
    });
    start = end;
    if (start < params.documents.length) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
}

export async function deleteStaleDocumentRows(params: {
  db: Database;
  activeIds: Set<string>;
  existingIds?: Map<string, unknown> | Set<string>;
}): Promise<string[]> {
  const knownIds = params.existingIds instanceof Set
    ? params.existingIds
    : params.existingIds
      ? new Set(params.existingIds.keys())
      : loadExistingDocumentIds(params.db);
  const staleIds: string[] = [];
  for (const id of knownIds) {
    if (!params.activeIds.has(id)) staleIds.push(id);
  }
  await deleteDocumentIdsInBatches({
    db: params.db,
    docIds: staleIds,
    label: "stale",
  });
  return staleIds;
}

/**
 * Delete exactly the named documents, and only where they belong to `scopeKey`.
 * This is the delete half of the partial verb (`/ingest/patch`): a payload that
 * arrives over HTTP with the API key speaks for ITS scope, so an id that lives in
 * another scope is not its to remove, and absence from the payload means nothing.
 * Returns the number of rows actually deleted.
 */
export async function deleteScopeDocumentIds(params: {
  db: Database;
  scopeKey: string;
  docIds: string[];
}): Promise<number> {
  return await deleteDocumentIdsInBatches({
    db: params.db,
    docIds: params.docIds,
    label: "patch",
    scopeKey: params.scopeKey,
  });
}

async function deleteDocumentIdsInBatches(params: {
  db: Database;
  docIds: string[];
  label?: string;
  /** When set, a row is deleted only if it also sits in this scope. */
  scopeKey?: string;
}): Promise<number> {
  if (params.docIds.length === 0) return 0;
  const stmt = params.scopeKey === undefined
    ? params.db.prepare("DELETE FROM search_documents WHERE doc_id = ?")
    : params.db.prepare("DELETE FROM search_documents WHERE doc_id = ? AND scope_key = ?");
  let deleted = 0;
  for (let start = 0; start < params.docIds.length;) {
    let end = start;
    const batchStartedAt = performance.now();
    params.db.exec("BEGIN");
    try {
      for (; end < params.docIds.length; end++) {
        deleted += params.scopeKey === undefined
          ? stmt.run(params.docIds[end]).changes
          : stmt.run(params.docIds[end], params.scopeKey).changes;
        const processed = end - start + 1;
        if (processed >= MAX_DELETE_BATCH_SIZE) {
          end += 1;
          break;
        }
        if (processed % BATCH_CHECK_EVERY === 0 && performance.now() - batchStartedAt >= TARGET_BATCH_MS) {
          end += 1;
          break;
        }
      }
      params.db.exec("COMMIT");
    } catch (err) {
      params.db.exec("ROLLBACK");
      throw err;
    }
    logWriteBatch("delete", {
      start,
      end,
      total: params.docIds.length,
      elapsedMs: performance.now() - batchStartedAt,
      label: params.label,
    });
    start = end;
    if (start < params.docIds.length) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  return deleted;
}

export async function deleteScopeRows(params: {
  db: Database;
  scopeKey: string;
}): Promise<number> {
  let deleted = 0;
  for (;;) {
    const docIds = params.db
      .prepare("SELECT doc_id FROM search_documents WHERE scope_key = ? LIMIT ?")
      .all(params.scopeKey, MAX_DELETE_BATCH_SIZE)
      .map((row) => String(row.doc_id));
    if (docIds.length === 0) return deleted;
    await deleteDocumentIdsInBatches({ db: params.db, docIds, label: "scope" });
    deleted += docIds.length;
  }
}

export async function deleteSessionMessageRowsOutsideLineage(params: {
  db: Database;
  scopeKey: string;
  lineage: string;
  latestSeq: number;
}): Promise<number> {
  let deleted = 0;
  for (;;) {
    const docIds = params.db
      .prepare(
        `SELECT doc_id
         FROM search_documents
         WHERE scope_key = ?
           AND type = 'session_message'
           AND (
             lineage IS NULL OR lineage != ? OR seq IS NULL OR seq > ?
           )
         LIMIT ?`,
      )
      .all(params.scopeKey, params.lineage, params.latestSeq, MAX_DELETE_BATCH_SIZE)
      .map((row) => String(row.doc_id));
    if (docIds.length === 0) return deleted;
    await deleteDocumentIdsInBatches({
      db: params.db,
      docIds,
      label: "session-lineage",
    });
    deleted += docIds.length;
  }
}

/**
 * Delete the message rows of a seq window this read went through whole that it
 * did not build: a row the indexer no longer emits (a system entry the gateway
 * now marks unsearchable) or a chunk a shortened message no longer has. The
 * lineage and seq-range delete above cannot see these, since they keep the
 * chat's lineage and sit inside its range; index version 6 recorded itself on
 * mai with 23,093 such rows left in place. Rows outside the window were not
 * read, so they stay.
 */
export async function deleteSessionMessageRowsNotEmitted(params: {
  db: Database;
  scopeKey: string;
  lineage: string;
  afterSeq: number;
  throughSeq: number;
  emitted: ReadonlySet<string>;
}): Promise<number> {
  if (params.throughSeq <= params.afterSeq) return 0;
  const docIds = params.db
    .prepare(
      `SELECT doc_id
       FROM search_documents
       WHERE scope_key = ?
         AND type = 'session_message'
         AND lineage = ?
         AND seq > ?
         AND seq <= ?`,
    )
    .all(params.scopeKey, params.lineage, params.afterSeq, params.throughSeq)
    .map((row) => String(row.doc_id))
    .filter((docId) => !params.emitted.has(docId));
  if (docIds.length === 0) return 0;
  await deleteDocumentIdsInBatches({ db: params.db, docIds, label: "session-not-emitted" });
  return docIds.length;
}

export async function deleteScopeRowsByType(params: {
  db: Database;
  scopeKey: string;
  type: string;
}): Promise<number> {
  let deleted = 0;
  for (;;) {
    const docIds = params.db
      .prepare(
        "SELECT doc_id FROM search_documents WHERE scope_key = ? AND type = ? LIMIT ?",
      )
      .all(params.scopeKey, params.type, MAX_DELETE_BATCH_SIZE)
      .map((row) => String(row.doc_id));
    if (docIds.length === 0) return deleted;
    await deleteDocumentIdsInBatches({ db: params.db, docIds, label: params.type });
    deleted += docIds.length;
  }
}

export async function deleteDocumentsByType(params: {
  db: Database;
  types: string[];
}): Promise<number> {
  if (params.types.length === 0) return 0;
  const placeholders = params.types.map(() => "?").join(", ");
  let deleted = 0;
  for (;;) {
    const docIds = params.db
      .prepare(
        `SELECT doc_id FROM search_documents WHERE type IN (${placeholders}) LIMIT ?`,
      )
      .all(...params.types, MAX_DELETE_BATCH_SIZE)
      .map((row) => String(row.doc_id));
    if (docIds.length === 0) return deleted;
    await deleteDocumentIdsInBatches({ db: params.db, docIds, label: "type" });
    deleted += docIds.length;
  }
}

export function hashDocument(doc: SearchDocument): string {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        type: doc.type,
        source_id: doc.source_id,
        title: doc.title,
        body: doc.body,
        tags: doc.tags ?? [],
        session_title: doc.session_title,
        message_role: doc.message_role,
        message_speaker: doc.message_speaker,
        public_chat: doc.public_chat,
        lineage: doc.lineage,
        seq: doc.seq,
        entry_id: doc.entry_id,
        entry_ts: doc.entry_ts,
        turn_no: doc.turn_no,
        chunk_no: doc.chunk_no,
        chunk_count: doc.chunk_count,
      }),
    )
    .digest("hex");
}

export function resolveStalenessKey(doc: SearchDocument, contentHash = hashDocument(doc)): string {
  if (typeof doc.staleness_key === "string" && doc.staleness_key.trim()) {
    return doc.staleness_key.trim();
  }
  if (typeof doc.updated_at === "string" && doc.updated_at.trim()) {
    return `updated:${doc.updated_at.trim()}`;
  }
  return `hash:${contentHash}`;
}

function pruneOldRuns(db: Database, keepLatest: number): void {
  // Never prune a running row. A long full sweep starts before the churn of scope and
  // replace runs that completes around it, so retention-by-recency would delete its row
  // mid-run: status stops showing the sweep, and its eventual completeRun updates a row
  // that no longer exists -- the run (and any failure it records) vanishes without trace.
  // Observed live on tenant-1a2b3c4e 2026-08-17: full run 60c85088 was invisible to two
  // separate status observers and its "socket hang up" failure left no record.
  //
  // The keep-set is built from FINISHED rows only. Retention is a budget for the runs a
  // reader can still look at; a running row is never a deletion candidate, so letting it
  // sit in the keep-set spends a slot that would otherwise hold a completed run, and the
  // window silently shrinks to 49 (or to 50 minus however many sweeps happen to be in
  // flight). That is the whole of the CI red "expected 49 to be 50".
  //
  // Ties are broken by rowid, newest first. Every timestamp here is
  // `new Date().toISOString()`, so a burst of runs shares a millisecond and the ordering
  // key repeats; with no tiebreak SQLite may return the tied group in any order, and it
  // returns it OLDEST-first in practice -- retention-by-recency then keeps the oldest
  // rows and deletes the newest, which is the opposite of what it is for. rowid is the
  // order the run rows were inserted, which for the short runs that make up a burst is
  // also the order they completed, so it settles a tie the way the clock would have. A
  // long sweep that both starts and finishes inside one tied millisecond would rank by
  // its start instead; that is a run of no duration, and it is one row at the boundary.
  db.prepare(
    `DELETE FROM search_sync_runs
     WHERE status != 'running'
       AND id NOT IN (
         SELECT id FROM search_sync_runs
         WHERE status != 'running'
         ORDER BY COALESCE(finished_at, started_at) DESC, rowid DESC
         LIMIT ?
       )`,
  ).run(keepLatest);
}

/**
 * Mark rows left in 'running' by a previous process as failed. Nothing is running at
 * startup -- the active-run slot is in-memory -- and now that pruning preserves running
 * rows, an indexer killed mid-sweep would otherwise leave a phantom row running forever.
 * Call once at boot, before the server starts taking traffic.
 */
export function markInterruptedRuns(db: Database): number {
  return db.prepare(
    `UPDATE search_sync_runs
        SET status = 'failed',
            finished_at = ?,
            error_text = COALESCE(error_text, 'interrupted: indexer restarted mid-run')
      WHERE status = 'running'`,
  ).run(new Date().toISOString()).changes;
}

/** Read a small named meta value stored in the sync-cursor table (null when unset). */
export function readMetaCursorValue(db: Database, source: string): string | null {
  const row = db.prepare(
    "SELECT cursor_value FROM search_sync_cursors WHERE source = ?",
  ).get(source);
  return row?.cursor_value != null ? String(row.cursor_value) : null;
}

/** Holds when a document was last written, so status never has to look for it. */
const LAST_INDEXED_AT_CURSOR = "last-indexed-at";

/**
 * When a document was last written (ISO), or null for an index that never held one.
 * Kept on write: `indexed_at` has no index, so MAX() over it reads every document,
 * bodies included, on the server's only thread. An index written before the value was
 * kept answers with its newest row's time until the next write.
 */
export function lastIndexedAt(db: Database): string | null {
  const kept = readMetaCursorValue(db, LAST_INDEXED_AT_CURSOR);
  if (kept) return kept;
  const row = db.prepare("SELECT indexed_at FROM search_documents ORDER BY rowid DESC LIMIT 1").get();
  return row?.indexed_at != null ? String(row.indexed_at) : null;
}

/** Write a small named meta value into the sync-cursor table. */
export function writeMetaCursorValue(db: Database, source: string, value: string): void {
  db.prepare(
    `INSERT INTO search_sync_cursors (source, cursor_value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(source) DO UPDATE SET cursor_value = excluded.cursor_value, updated_at = excluded.updated_at`,
  ).run(source, value, new Date().toISOString());
}

