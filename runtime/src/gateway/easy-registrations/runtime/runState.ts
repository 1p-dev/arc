// Per-run K/V state.
//
// Artifacts read/write durable run-scoped state via rt.state.get / set /
// delete. Used by compiler-emitted state machines to record __rt.step,
// correlation handles, and per-flow user state across exit-and-resume
// cycles. Stored in a single table keyed by (runId, key).
//
// `__rt.*` namespace policy: SURFACE.md § 8 says compilers may use
// `__rt.*` freely under any naming convention they choose
// (state-machine cursors, last-step markers, retry counters, etc.).
// At runtime the artifact IS the compiler's emitted code, so writes
// from there are legitimate. We don't enforce a write-side block —
// the namespace convention is purely a contract between the compiler
// and the artifact, not a security boundary.

import type { SQLInputValue } from "node:sqlite";
import { getOrchestrationDb as getDb, sqlParams } from "../../../easy-db/orchestration-store.js";

// The flow_run_state table is created by the orchestration store's one
// migrator (runtime/src/easy-db/orchestration-schema.ts) at open, like every
// other table in the store; this module only reads and writes it.

export type StateGetResult = { exists: boolean; value: unknown };

export function getState(runId: string, key: string): StateGetResult {
  const row = getDb().prepare("SELECT value FROM flow_run_state WHERE runId = ? AND key = ?").get(runId, key) as
    | { value?: string }
    | undefined;
  if (!row) {
    return { exists: false, value: null };
  }
  try {
    return { exists: true, value: JSON.parse(String(row.value)) };
  } catch {
    return { exists: true, value: row.value ?? null };
  }
}

export function setState(runId: string, key: string, value: unknown): void {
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

export function deleteState(runId: string, key: string): boolean {
  const result = getDb()
    .prepare("DELETE FROM flow_run_state WHERE runId = ? AND key = ?")
    .run(...sqlParams(runId, key));
  return Number(result.changes ?? 0) > 0;
}

/** Inspection helper for diagnostics. Not exposed to artifacts. */
export function listStateKeys(runId: string): string[] {
  const rows = getDb().prepare("SELECT key FROM flow_run_state WHERE runId = ? ORDER BY key").all(runId) as Array<{
    key: string;
  }>;
  return rows.map((r) => r.key);
}
