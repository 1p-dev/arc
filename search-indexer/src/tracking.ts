import crypto from "node:crypto";
import type mysql from "mysql2/promise";
import type { SearchDocument, SearchRunSource, SearchRunStats } from "./types.js";

export function createRunId(): string {
  return crypto.randomUUID();
}

export async function beginRun(params: {
  pool: mysql.Pool;
  runId: string;
  runType: "full" | "incremental";
  source: SearchRunSource;
}): Promise<void> {
  await params.pool.query(
    `INSERT INTO search_sync_runs
      (id, run_type, source, status, started_at, processed_count, upserted_count, deleted_count, error_count)
     VALUES (?, ?, ?, 'running', NOW(3), 0, 0, 0, 0)`,
    [params.runId, params.runType, params.source],
  );
}

export async function completeRun(params: {
  pool: mysql.Pool;
  runId: string;
  status: "done" | "failed";
  stats: SearchRunStats;
  errorText?: string;
}): Promise<void> {
  await params.pool.query(
    `UPDATE search_sync_runs
        SET status = ?,
            finished_at = NOW(3),
            processed_count = ?,
            upserted_count = ?,
            deleted_count = ?,
            error_count = ?,
            error_text = ?
      WHERE id = ?`,
    [
      params.status,
      params.stats.processed,
      params.stats.upserted,
      params.stats.deleted,
      params.stats.errors,
      params.errorText ?? null,
      params.runId,
    ],
  );
}

export async function loadExistingDocumentIds(pool: mysql.Pool): Promise<Set<string>> {
  const [rows] = await pool.query("SELECT doc_id FROM search_documents");
  return new Set((rows as Array<{ doc_id: string }>).map((row) => row.doc_id));
}

export async function upsertDocumentRows(params: {
  pool: mysql.Pool;
  documents: SearchDocument[];
}): Promise<void> {
  if (params.documents.length === 0) return;
  const now = new Date();
  for (const doc of params.documents) {
    const contentHash = hashDocument(doc);
    await params.pool.query(
      `INSERT INTO search_documents
        (doc_id, type, source_id, scope_key, content_hash, source_updated_at, indexed_at, status, last_error)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'indexed', NULL)
       ON DUPLICATE KEY UPDATE
         type = VALUES(type),
         source_id = VALUES(source_id),
         scope_key = VALUES(scope_key),
         content_hash = VALUES(content_hash),
         source_updated_at = VALUES(source_updated_at),
         indexed_at = VALUES(indexed_at),
         status = 'indexed',
         last_error = NULL`,
      [
        doc.id,
        doc.type,
        doc.source_id,
        doc.scope_key ?? null,
        contentHash,
        doc.updated_at ?? null,
        now,
      ],
    );
  }
}

export async function deleteStaleDocumentRows(params: {
  pool: mysql.Pool;
  activeIds: Set<string>;
}): Promise<string[]> {
  const existingIds = await loadExistingDocumentIds(params.pool);
  const staleIds = [...existingIds].filter((id) => !params.activeIds.has(id));
  if (staleIds.length === 0) return [];
  for (const id of staleIds) {
    await params.pool.query("DELETE FROM search_documents WHERE doc_id = ?", [id]);
  }
  return staleIds;
}

export async function deleteScopeRows(params: {
  pool: mysql.Pool;
  scopeKey: string;
}): Promise<void> {
  await params.pool.query("DELETE FROM search_documents WHERE scope_key = ?", [params.scopeKey]);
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
