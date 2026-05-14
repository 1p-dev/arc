// Per-run K/V state.
//
// Artifacts read/write durable run-scoped state via rt.state.get / set /
// delete. Used by compiler-emitted state machines to record __rt.step,
// correlation handles, and per-flow user state across exit-and-resume
// cycles. Stored in a single table keyed by (runId, key).
//
// Reserved namespace: keys starting with "__rt." are runtime-controlled.
// Writes to that namespace from artifact code are rejected unless the
// caller is internal (the runtime itself may write __rt.* during its
// own bookkeeping; artifacts may NOT).

import type { SQLInputValue } from "node:sqlite";
import { getDb, sqlParams } from "../db.js";

// One-time table creation: we add it here to keep all v4 schema in
// runtime-v4/. Idempotent CREATE TABLE IF NOT EXISTS.
let _schemaReady = false;
function ensureSchema(): void {
  if (_schemaReady) return;
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS flow_run_state (
      runId       TEXT NOT NULL,
      key         TEXT NOT NULL,
      value       TEXT NOT NULL,        -- JSON-serialised
      updatedAt   TEXT NOT NULL,
      PRIMARY KEY (runId, key)
    );
    CREATE INDEX IF NOT EXISTS idx_flow_run_state_run ON flow_run_state(runId);
  `);
  _schemaReady = true;
}

export type StateGetResult = { exists: boolean; value: unknown };

export function getState(runId: string, key: string): StateGetResult {
  ensureSchema();
  const row = getDb()
    .prepare("SELECT value FROM flow_run_state WHERE runId = ? AND key = ?")
    .get(runId, key) as { value?: string } | undefined;
  if (!row) return { exists: false, value: null };
  try {
    return { exists: true, value: JSON.parse(String(row.value)) };
  } catch {
    return { exists: true, value: row.value ?? null };
  }
}

export interface SetStateOptions {
  /**
   * If true, allow writes to the __rt.* reserved namespace (runtime-internal
   * callers). Artifact-side RPC must always set this to false.
   */
  allowReservedNamespace?: boolean;
}

export function setState(
  runId: string,
  key: string,
  value: unknown,
  options: SetStateOptions = {},
): void {
  ensureSchema();
  if (!options.allowReservedNamespace && key.startsWith("__rt.")) {
    throw new Error(`reserved_namespace: state key "${key}" is reserved for the runtime`);
  }
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO flow_run_state (runId, key, value, updatedAt)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(runId, key) DO UPDATE
         SET value = excluded.value, updatedAt = excluded.updatedAt`,
    )
    .run(...sqlParams(runId, key, JSON.stringify(value), now));
}

export function deleteState(
  runId: string,
  key: string,
  options: SetStateOptions = {},
): boolean {
  ensureSchema();
  if (!options.allowReservedNamespace && key.startsWith("__rt.")) {
    throw new Error(`reserved_namespace: state key "${key}" is reserved for the runtime`);
  }
  const result = getDb()
    .prepare("DELETE FROM flow_run_state WHERE runId = ? AND key = ?")
    .run(...sqlParams(runId, key));
  return Number(result.changes ?? 0) > 0;
}

/** Inspection helper for diagnostics. Not exposed to artifacts. */
export function listStateKeys(runId: string): string[] {
  ensureSchema();
  const rows = getDb()
    .prepare("SELECT key FROM flow_run_state WHERE runId = ? ORDER BY key")
    .all(runId) as Array<{ key: string }>;
  return rows.map((r) => r.key);
}
