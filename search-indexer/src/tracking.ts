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

export function upsertDocumentRows(params: {
  db: Database;
  documents: SearchDocument[];
}): void {
  if (params.documents.length === 0) return;
  const now = new Date().toISOString();
  const stmt = params.db.prepare(
    `INSERT INTO search_documents
      (doc_id, type, source_id, scope_key, staleness_key, content_hash, source_updated_at, indexed_at, status, last_error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'indexed', NULL)
     ON CONFLICT(doc_id) DO UPDATE SET
       type = excluded.type,
       source_id = excluded.source_id,
       scope_key = excluded.scope_key,
       staleness_key = excluded.staleness_key,
       content_hash = excluded.content_hash,
       source_updated_at = excluded.source_updated_at,
       indexed_at = excluded.indexed_at,
       status = 'indexed',
       last_error = NULL`,
  );
  for (const doc of params.documents) {
    const contentHash = hashDocument(doc);
    const stalenessKey = resolveStalenessKey(doc, contentHash);
    stmt.run(
      doc.id,
      doc.type,
      doc.source_id,
      doc.scope_key ?? null,
      stalenessKey,
      contentHash,
      doc.updated_at ?? null,
      now,
    );
  }
}

export function deleteStaleDocumentRows(params: {
  db: Database;
  activeIds: Set<string>;
}): string[] {
  const existingIds = loadExistingDocumentIds(params.db);
  const staleIds = [...existingIds].filter((id) => !params.activeIds.has(id));
  if (staleIds.length === 0) return [];
  const stmt = params.db.prepare("DELETE FROM search_documents WHERE doc_id = ?");
  for (const id of staleIds) {
    stmt.run(id);
  }
  return staleIds;
}

export function deleteScopeRows(params: {
  db: Database;
  scopeKey: string;
}): void {
  params.db.prepare("DELETE FROM search_documents WHERE scope_key = ?").run(params.scopeKey);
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
