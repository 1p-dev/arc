import crypto from "node:crypto";
import type { Database } from "./db.js";
import type { SearchDocument, SearchRunSource, SearchRunStats } from "./types.js";

export function createRunId(): string {
  return crypto.randomUUID();
}

export function beginRun(params: {
  db: Database;
  runId: string;
  runType: "full" | "incremental" | "scope" | "replace";
  source: SearchRunSource;
}): void {
  params.db.prepare(
    `INSERT INTO search_sync_runs
      (id, run_type, source, status, started_at, processed_count, upserted_count, deleted_count, error_count)
     VALUES (?, ?, ?, 'running', ?, 0, 0, 0, 0)`,
  ).run(params.runId, params.runType, params.source, new Date().toISOString());
}

export function completeRun(params: {
  db: Database;
  runId: string;
  status: "done" | "failed";
  stats: SearchRunStats;
  errorText?: string;
}): void {
  params.db.prepare(
    `UPDATE search_sync_runs
        SET status = ?,
            finished_at = ?,
            processed_count = ?,
            upserted_count = ?,
            deleted_count = ?,
            error_count = ?,
            error_text = ?
      WHERE id = ?`,
  ).run(
    params.status,
    new Date().toISOString(),
    params.stats.processed,
    params.stats.upserted,
    params.stats.deleted,
    params.stats.errors,
    params.errorText ?? null,
    params.runId,
  );

  pruneOldRuns(params.db, 50);
}

export function loadExistingDocumentIds(db: Database): Set<string> {
  const rows = db.prepare("SELECT doc_id FROM search_documents").all();
  return new Set(rows.map((row) => String(row.doc_id)));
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

const UPSERT_BATCH_SIZE = 200;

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
       message_index, message_role, message_created_at,
       tags, created_at_ts, updated_at_ts,
       source_updated_at, indexed_at, status, last_error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'indexed', NULL)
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
       message_index = excluded.message_index,
       message_role = excluded.message_role,
       message_created_at = excluded.message_created_at,
       tags = excluded.tags,
       created_at_ts = excluded.created_at_ts,
       updated_at_ts = excluded.updated_at_ts,
       source_updated_at = excluded.source_updated_at,
       indexed_at = excluded.indexed_at,
       status = 'indexed',
       last_error = NULL`,
  );

  for (let start = 0; start < params.documents.length; start += UPSERT_BATCH_SIZE) {
    const end = Math.min(start + UPSERT_BATCH_SIZE, params.documents.length);
    params.db.exec("BEGIN");
    try {
      for (let i = start; i < end; i++) {
        const doc = params.documents[i];
        const contentHash = hashDocument(doc);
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
          doc.message_index ?? null,
          doc.message_role ?? null,
          doc.message_created_at ?? null,
          doc.tags ? JSON.stringify(doc.tags) : null,
          doc.created_at_ts ?? null,
          doc.updated_at_ts ?? null,
          doc.updated_at ?? null,
          now,
        );
      }
      params.db.exec("COMMIT");
    } catch (err) {
      params.db.exec("ROLLBACK");
      throw err;
    }
    if (end < params.documents.length) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
}

const DELETE_BATCH_SIZE = 200;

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
  if (staleIds.length === 0) return [];
  const stmt = params.db.prepare("DELETE FROM search_documents WHERE doc_id = ?");
  for (let start = 0; start < staleIds.length; start += DELETE_BATCH_SIZE) {
    const end = Math.min(start + DELETE_BATCH_SIZE, staleIds.length);
    params.db.exec("BEGIN");
    try {
      for (let i = start; i < end; i++) {
        stmt.run(staleIds[i]);
      }
      params.db.exec("COMMIT");
    } catch (err) {
      params.db.exec("ROLLBACK");
      throw err;
    }
    if (end < staleIds.length) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  return staleIds;
}

export function deleteScopeRows(params: {
  db: Database;
  scopeKey: string;
}): void {
  params.db.prepare("DELETE FROM search_documents WHERE scope_key = ?").run(params.scopeKey);
}

export function deleteDocumentsByType(params: {
  db: Database;
  types: string[];
}): void {
  if (params.types.length === 0) return;
  const placeholders = params.types.map(() => "?").join(", ");
  params.db.prepare(`DELETE FROM search_documents WHERE type IN (${placeholders})`).run(...params.types);
}

function hashDocument(doc: SearchDocument): string {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        type: doc.type,
        source_id: doc.source_id,
        title: doc.title,
        body: doc.body,
        updated_at: doc.updated_at,
        tags: doc.tags ?? [],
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
  db.prepare(
    `DELETE FROM search_sync_runs
     WHERE id NOT IN (
       SELECT id FROM search_sync_runs
       ORDER BY COALESCE(finished_at, started_at) DESC
       LIMIT ?
     )`,
  ).run(keepLatest);
}
