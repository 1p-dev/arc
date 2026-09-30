// Append-only audit log for backup exports and imports.

import { getOrchestrationDb as getDb, sqlParams } from "../easy-db/orchestration-store.js";
import type { AuditActionV7 } from "./full-contracts.js";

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
