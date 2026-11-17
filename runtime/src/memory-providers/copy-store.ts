/**
 * The `memory_copies` table of 1p.db: the latest copy of each Memory Space,
 * kept so that a restart in the middle of a copy reads as interrupted and
 * starting it again finds the space it was filling. The schema is
 * `player-one-db/memory-copies-schema.ts`. The live copy's own progress is in
 * `copy.ts`; this is what is left of it after a restart.
 */

import { getPlayerOneDb, runPlayerOneDbWrite } from "../player-one-db/database.js";

export type CopyFileNote = { path: string; why: string };

export type CopyRecord = {
  id: string;
  space: string;
  account: string;
  /** `running` here and no live copy of the space: a restart cut it off. */
  state: "running" | "done" | "failed";
  target?: string;
  sent: number;
  received: number;
  total: number;
  refused: CopyFileNote[];
  left: CopyFileNote[];
  sourceId?: string;
  error?: string;
  startedAt: number;
};

type Row = {
  space: string;
  id: string;
  account: string;
  target: string | null;
  state: string;
  sent: number;
  received: number;
  total: number;
  refused_json: string;
  left_json: string;
  source_id: string | null;
  error: string | null;
  started_at: number;
};

function notesOf(raw: string): CopyFileNote[] {
  try {
    const value = JSON.parse(raw) as unknown;
    return Array.isArray(value)
      ? value.filter(
          (note): note is CopyFileNote =>
            typeof note?.path === "string" && typeof (note as { why?: unknown }).why === "string",
        )
      : [];
  } catch {
    return [];
  }
}

function recordOf(row: Row): CopyRecord {
  return {
    id: row.id,
    space: row.space,
    account: row.account,
    // An unknown state is read as cut off, which offers to start again rather than claiming it finished.
    state: row.state === "done" || row.state === "failed" ? row.state : "running",
    ...(row.target ? { target: row.target } : {}),
    sent: row.sent,
    received: row.received,
    total: row.total,
    refused: notesOf(row.refused_json),
    left: notesOf(row.left_json),
    ...(row.source_id ? { sourceId: row.source_id } : {}),
    ...(row.error ? { error: row.error } : {}),
    startedAt: row.started_at,
  };
}

export function readCopyRecord(space: string): CopyRecord | null {
  const row = getPlayerOneDb().prepare("SELECT * FROM memory_copies WHERE space = ?").get(space) as Row | undefined;
  return row ? recordOf(row) : null;
}

/** Writes the copy as it stands now; a new copy of the same space replaces the last. */
export function saveCopyRecord(record: CopyRecord, now = Date.now()): Promise<void> {
  return runPlayerOneDbWrite(() => {
    getPlayerOneDb()
      .prepare(
        `INSERT INTO memory_copies (space, id, account, target, state, sent, received, total, refused_json, left_json, source_id, error, started_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(space) DO UPDATE SET
           id = excluded.id, account = excluded.account, target = excluded.target, state = excluded.state,
           sent = excluded.sent, received = excluded.received, total = excluded.total,
           refused_json = excluded.refused_json, left_json = excluded.left_json,
           source_id = excluded.source_id, error = excluded.error,
           started_at = excluded.started_at, updated_at = excluded.updated_at`,
      )
      .run(
        record.space,
        record.id,
        record.account,
        record.target ?? null,
        record.state,
        record.sent,
        record.received,
        record.total,
        JSON.stringify(record.refused),
        JSON.stringify(record.left),
        record.sourceId ?? null,
        record.error ?? null,
        record.startedAt,
        now,
      );
  });
}
