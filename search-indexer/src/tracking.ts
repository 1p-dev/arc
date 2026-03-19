import crypto from "node:crypto";
import type mysql from "mysql2/promise";
import type { SearchDocument, SearchRunSource, SearchRunStats } from "./types.js";

export function createRunId(): string {
  return crypto.randomUUID();
}

export async function beginRun(params: {
  pool: mysql.Pool;
  runId: string;
  runType: "full" | "incremental" | "scope" | "replace";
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

  await pruneOldRuns(params.pool, 50);
}

export async function loadExistingDocumentIds(pool: mysql.Pool): Promise<Set<string>> {
  const [rows] = await pool.query("SELECT doc_id FROM search_documents");
  return new Set((rows as Array<{ doc_id: string }>).map((row) => row.doc_id));
}

export async function loadExistingDocumentStates(pool: mysql.Pool): Promise<
  Map<string, { stalenessKey?: string; contentHash?: string }>
> {
  const [rows] = await pool.query(
    "SELECT doc_id, staleness_key, content_hash FROM search_documents",
  );

  return new Map(
    (rows as Array<{ doc_id: string; staleness_key?: string | null; content_hash?: string | null }>).map((row) => [
      row.doc_id,
      {
        stalenessKey: row.staleness_key ?? undefined,
        contentHash: row.content_hash ?? undefined,
      },
    ]),
  );
}

export async function upsertDocumentRows(params: {
  pool: mysql.Pool;
  documents: SearchDocument[];
}): Promise<void> {
  if (params.documents.length === 0) return;
  const now = new Date();
  for (const doc of params.documents) {
    const contentHash = hashDocument(doc);
    const stalenessKey = resolveStalenessKey(doc, contentHash);
    await params.pool.query(
      `INSERT INTO search_documents
        (doc_id, type, source_id, scope_key, staleness_key, content_hash, source_updated_at, indexed_at, status, last_error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'indexed', NULL)
       ON DUPLICATE KEY UPDATE
         type = VALUES(type),
         source_id = VALUES(source_id),
         scope_key = VALUES(scope_key),
         staleness_key = VALUES(staleness_key),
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
        stalenessKey,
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

export function resolveStalenessKey(doc: SearchDocument, contentHash = hashDocument(doc)): string {
  if (typeof doc.staleness_key === "string" && doc.staleness_key.trim()) {
    return doc.staleness_key.trim();
  }
  if (typeof doc.updated_at === "string" && doc.updated_at.trim()) {
    return `updated:${doc.updated_at.trim()}`;
  }
  return `hash:${contentHash}`;
}

async function pruneOldRuns(pool: mysql.Pool, keepLatest: number): Promise<void> {
  await pool.query(
    `
      DELETE FROM search_sync_runs
      WHERE id IN (
        SELECT id FROM (
          SELECT id
          FROM search_sync_runs
          ORDER BY COALESCE(finished_at, started_at) DESC
          LIMIT 18446744073709551615 OFFSET ?
        ) AS stale_runs
      )
    `,
    [keepLatest],
  );
}
