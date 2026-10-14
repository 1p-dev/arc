// Append-only audit log for backup exports and imports.

import { getOrchestrationDb as getDb, sqlParams } from "../player-one-db/orchestration-store.js";
import type { AuditActionV7, Page } from "./full-contracts.js";
import { clampLimit, encodeCursor, readCursor } from "./paging.js";

export type AuditAction =
  | "export.start"
  | "export.ready"
  | "export.failed"
  | "export.download"
  | "export.delete"
  | "export.expired"
  | "import.upload"
  | "import.staged"
  | "import.preview"
  | "import.apply"
  | "import.cancel"
  | "import.needs_attention"
  | "import.failed"
  | "import.unlock";

export interface AuditEntry {
  id: number;
  at: number;
  actor: string;
  action: AuditAction;
  targetId: string;
  details: Record<string, unknown> | null;
}

interface AuditRow {
  id: number;
  at: number;
  actor: string;
  action: string;
  targetId: string;
  detailsJson: string | null;
}

function rowToEntry(row: AuditRow): AuditEntry {
  return {
    id: row.id,
    at: row.at,
    actor: row.actor,
    action: row.action as AuditAction,
    targetId: row.targetId,
    details: row.detailsJson ? JSON.parse(row.detailsJson) : null,
  };
}

export function writeAudit(
  actor: string,
  action: AuditActionV7,
  targetId: string,
  details?: Record<string, unknown>,
): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO backup_audit (at, actor, action, targetId, detailsJson)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(...sqlParams(Date.now(), actor, action, targetId, details ? JSON.stringify(details) : null));
}

export function listAudit(
  limit = 100,
  offset = 0,
  filter?: { action?: AuditActionV7; targetId?: string },
): AuditEntry[] {
  const db = getDb();
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter?.action) {
    where.push("action = ?");
    params.push(filter.action);
  }
  if (filter?.targetId) {
    where.push("targetId = ?");
    params.push(filter.targetId);
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  params.push(limit, offset);
  const rows = db
    .prepare(
      `SELECT * FROM backup_audit ${whereSql}
       ORDER BY at DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...sqlParams(...params)) as unknown as AuditRow[];
  return rows.map(rowToEntry);
}

/**
 * One page of the ledger, newest first, keyset on `(at, id)`: an entry written
 * while someone pages cannot push a row onto the next page twice, as an offset
 * would. `total` counts every entry the filters match.
 */
export function listAuditPage(
  request: { cursor?: unknown; limit?: unknown; action?: string; targetId?: string } = {},
): Page<AuditEntry> {
  const db = getDb();
  const limit = clampLimit(request.limit);
  const after = readCursor(request.cursor, { key: "number", id: "number" });
  const where: string[] = [];
  const params: unknown[] = [];
  if (request.action) {
    where.push("action = ?");
    params.push(request.action);
  }
  if (request.targetId) {
    where.push("targetId = ?");
    params.push(request.targetId);
  }
  const { count } = db
    .prepare(`SELECT COUNT(*) AS count FROM backup_audit ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}`)
    .get(...sqlParams(...params)) as { count: number };
  if (after) {
    where.push("(at < ? OR (at = ? AND id < ?))");
    params.push(after.key, after.key, after.id);
  }
  const rows = db
    .prepare(
      `SELECT * FROM backup_audit ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY at DESC, id DESC
       LIMIT ?`,
    )
    .all(...sqlParams(...params, limit + 1)) as unknown as AuditRow[];
  const entries = rows.slice(0, limit).map(rowToEntry);
  const last = entries.at(-1);
  return {
    items: entries,
    nextCursor: rows.length > limit && last ? encodeCursor({ key: last.at, id: last.id }) : null,
    total: Number(count),
  };
}
