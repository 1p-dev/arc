// CRUD + sweep for the flow_run_waits table.
//
// Each row records one rt.await registration. Single-shot: marked
// `matched` when the dispatcher resolves it. See SURFACE.md § 6.

import { randomUUID } from "node:crypto";
import type { SQLInputValue } from "node:sqlite";
import { getOrchestrationDb as getDb, sqlParams } from "../../player-one-db/orchestration-store.js";
import type { EventMatcher, FlowRunWait, FlowRunWaitStatus } from "./types.js";

type Row = Record<string, unknown>;

function rowToWait(row: Row): FlowRunWait {
  return {
    waitId: String(row.waitId),
    runId: String(row.runId),
    invocationId: String(row.invocationId),
    matcher: JSON.parse(String(row.matcher)) as EventMatcher,
    timeoutMs: row.timeoutMs == null ? null : Number(row.timeoutMs),
    awakeAt: (row.awakeAt as string | null) ?? null,
    status: String(row.status) as FlowRunWaitStatus,
    matchedEventId: (row.matchedEventId as string | null) ?? null,
    createdAt: String(row.createdAt),
    resolvedAt: (row.resolvedAt as string | null) ?? null,
  };
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

export interface CreateWaitParams {
  runId: string;
  invocationId: string;
  matcher: EventMatcher;
  timeoutMs?: number | null;
}

/**
 * Create an await registration. Computes `awakeAt` for timer / any_of
 * matchers so the sweep can find timer wakes cheaply.
 */
export function createWait(params: CreateWaitParams): FlowRunWait {
  const waitId = `wait_${randomUUID().replace(/-/g, "")}`;
  const now = nowIso();
  const awakeAt = computeAwakeAt(params.matcher, params.timeoutMs);

  getDb()
    .prepare(
      `INSERT INTO flow_run_waits (
        waitId, runId, invocationId, matcher,
        timeoutMs, awakeAt, status, matchedEventId,
        createdAt, resolvedAt
      ) VALUES (?, ?, ?, ?, ?, ?, 'open', NULL, ?, NULL)`,
    )
    .run(
      ...sqlParams(
        waitId,
        params.runId,
        params.invocationId,
        JSON.stringify(params.matcher),
        params.timeoutMs ?? null,
        awakeAt,
        now,
      ),
    );

  return getWait(waitId)!;
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

export function getWait(waitId: string): FlowRunWait | null {
  const row = getDb().prepare("SELECT * FROM flow_run_waits WHERE waitId = ?").get(waitId) as Row | undefined;
  return row ? rowToWait(row) : null;
}

export function listOpenWaits(filter: { runId?: string; limit?: number } = {}): FlowRunWait[] {
  const clauses: string[] = ["status = 'open'"];
  const args: SQLInputValue[] = [];
  if (filter.runId) {
    clauses.push("runId = ?");
    args.push(filter.runId);
  }
  const where = `WHERE ${clauses.join(" AND ")}`;
  const limit = Math.min(Math.max(filter.limit ?? 500, 1), 5000);
  const rows = getDb()
    .prepare(`SELECT * FROM flow_run_waits ${where} ORDER BY createdAt LIMIT ${limit}`)
    .all(...args) as Row[];
  return rows.map(rowToWait);
}

/**
 * EVERY wait for a run, whatever its status.
 *
 * Boot rehydration needs the consumed ones as well as the open ones: a
 * non-terminal run with no OPEN wait but a `matched` or `timed_out` one had a
 * wake taken by the dispatcher and handed to a process that is now gone, and
 * that is a different interruption from one that never had a wake at all
 * (run-rehydration.ts). `listOpenWaits` cannot tell the two apart -- both read
 * as zero.
 */
export function listWaitsForRun(runId: string, limit = 500): FlowRunWait[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM flow_run_waits WHERE runId = ? ORDER BY createdAt LIMIT ${Math.min(Math.max(limit, 1), 5000)}`,
    )
    .all(runId) as Row[];
  return rows.map(rowToWait);
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

export function markMatched(waitId: string, matchedEventId: string): FlowRunWait | null {
  const wait = getWait(waitId);
  if (!wait || wait.status !== "open") {
    return wait;
  }
  const now = nowIso();
  getDb()
    .prepare(
      `UPDATE flow_run_waits
         SET status = 'matched', matchedEventId = ?, resolvedAt = ?
         WHERE waitId = ? AND status = 'open'`,
    )
    .run(...sqlParams(matchedEventId, now, waitId));
  return getWait(waitId);
}

export function markTimedOut(waitId: string): FlowRunWait | null {
  const wait = getWait(waitId);
  if (!wait || wait.status !== "open") {
    return wait;
  }
  const now = nowIso();
  getDb()
    .prepare(
      `UPDATE flow_run_waits
         SET status = 'timed_out', resolvedAt = ?
         WHERE waitId = ? AND status = 'open'`,
    )
    .run(...sqlParams(now, waitId));
  return getWait(waitId);
}

export function markOrphaned(waitId: string): FlowRunWait | null {
  const now = nowIso();
  getDb()
    .prepare(
      `UPDATE flow_run_waits
         SET status = 'orphaned', resolvedAt = ?
         WHERE waitId = ? AND status = 'open'`,
    )
    .run(...sqlParams(now, waitId));
  return getWait(waitId);
}

// ---------------------------------------------------------------------------
// Sweep — find waits past their wallclock wake.
// ---------------------------------------------------------------------------

export function findDueWakes(): FlowRunWait[] {
  const now = nowIso();
  const rows = getDb()
    .prepare(
      `SELECT * FROM flow_run_waits
         WHERE status = 'open' AND awakeAt IS NOT NULL AND awakeAt <= ?`,
    )
    .all(now) as Row[];
  return rows.map(rowToWait);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Compute the wallclock time at which the dispatcher should consider
 * this wait as having fired its own deadline.
 *
 *   - timer matchers: at = matcher.at (absolute).
 *   - any_of with a timer child: earliest child timer.
 *   - other matchers with timeoutMs: now + timeoutMs.
 *   - others: null (only resolves on event match).
 */
function computeAwakeAt(matcher: EventMatcher, timeoutMs?: number | null): string | null {
  const ownTimer = earliestTimer(matcher);
  const ownTimeout = timeoutMs ? Date.now() + timeoutMs : null;

  const candidates = [ownTimer, ownTimeout].filter((x): x is number => typeof x === "number");
  if (candidates.length === 0) {
    return null;
  }
  return new Date(Math.min(...candidates)).toISOString();
}

function earliestTimer(matcher: EventMatcher): number | null {
  if (matcher.kind === "timer") {
    return Date.parse(matcher.at);
  }
  if (matcher.kind === "any_of") {
    const timers = matcher.matchers.map((m) => earliestTimer(m)).filter((x): x is number => typeof x === "number");
    return timers.length === 0 ? null : Math.min(...timers);
  }
  return null;
}
