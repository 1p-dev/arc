import type { DatabaseSync } from "node:sqlite";
import { getOrchestrationDb, peekOrchestrationDb, sqlParams } from "../../player-one-db/orchestration-store.js";

function readWithheldFlag(db: DatabaseSync, jobId: string): boolean {
  const row = db.prepare("SELECT ownerAuthorityWithheld FROM jobs WHERE id = ?").get(...sqlParams(jobId)) as
    | { ownerAuthorityWithheld?: number | boolean | null }
    | undefined;
  return row?.ownerAuthorityWithheld === 1 || row?.ownerAuthorityWithheld === true;
}

function readJobIdForSessionFromDb(db: DatabaseSync, sessionKeyValue: string): string | null {
  const sessionKey = sessionKeyValue.trim();
  if (!sessionKey) {
    return null;
  }
  const coordinator = db
    .prepare("SELECT jobId FROM runs WHERE coordinatorSessionKey = ? ORDER BY createdAt DESC LIMIT 1")
    .get(...sqlParams(sessionKey)) as { jobId: string } | undefined;
  if (coordinator?.jobId) {
    return coordinator.jobId;
  }
  const worker = db
    .prepare(
      `SELECT jobId FROM job_worker_runs
        WHERE workerSessionKey = ?
        ORDER BY COALESCE(lastSeenAt, linkedAt, spawnedAt) DESC
        LIMIT 1`,
    )
    .get(...sqlParams(sessionKey)) as { jobId: string } | undefined;
  return worker?.jobId ?? null;
}

/**
 * Whether the turn that created `jobId` had owner authority withheld
 * (`Job.ownerAuthorityWithheld`), read from the orchestration store.
 *
 * Kept in its own leaf module (separate from `job-origin.ts`) so existing
 * tests that mock `job-origin.js` without `importOriginal` keep working.
 * A store that throws is left to throw, so callers can fail closed.
 */
export function readJobOwnerAuthorityWithheld(jobId: string): boolean {
  return readWithheldFlag(getOrchestrationDb(), jobId);
}

/**
 * Same check using an already-open orchestration store handle, returning
 * `false` when no store has been opened in this process (isolated tests that
 * mock `job-origin.js` and pass an in-memory `Job`). When the store is open
 * and refuses to read, throws so the caller can fail closed.
 */
export function readJobOwnerAuthorityWithheldIfStoreOpen(jobId: string): boolean {
  const db = peekOrchestrationDb();
  return db ? readWithheldFlag(db, jobId) : false;
}

/**
 * Whether the job owning a coordinator or worker session had owner authority
 * withheld at creation, read only when the orchestration store is already open
 * (avoiding opening a DB file during isolated tests that mock `job-origin.js`).
 */
export function readJobOwnerAuthorityWithheldForSessionIfStoreOpen(sessionKey: string): boolean {
  const db = peekOrchestrationDb();
  if (!db) {
    return false;
  }
  const jobId = readJobIdForSessionFromDb(db, sessionKey);
  return jobId ? readWithheldFlag(db, jobId) : false;
}
