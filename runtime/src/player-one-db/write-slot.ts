/**
 * Running a contended SQLite write without parking the event loop on it.
 *
 * ── THE DEFECT ───────────────────────────────────────────────────────────
 * Every store in this tree opens its connection with `PRAGMA busy_timeout =
 * 5000`. That pragma is not a hint to the caller: it is a sleep-retry loop
 * inside the C call, on the thread that runs the event loop. When another
 * connection holds the WAL single-writer lock -- another process, which on
 * this platform means a CLI invocation, a sandboxed runtime principal, or a
 * `player-one-vault` wrapper opening the same file -- a single `BEGIN IMMEDIATE`
 * takes the whole five seconds and then throws `database is locked` anyway.
 *
 * Measured on this box (lane fix-event-loop-block-193): a contended
 * `BEGIN IMMEDIATE` on a connection with `busy_timeout = 5000` spent 5008 ms
 * and blocked the event loop for 4856 ms in one unbroken span, with nothing
 * else able to run -- no timers, no I/O callbacks, no readiness probe. That
 * is the mechanism behind abnormality N3 of the 0.3.193 shakedown: a 9182 ms
 * block at 2026-09-05T22:00:09.315Z that took a Kubernetes readiness probe
 * with it, and the two blocks the log attributes directly to
 * `session_index.setProject` (4607 ms and 7454 ms of response time, each
 * exactly spanning a block warning). Two contended statements in one handler
 * is how a five-second timeout becomes a nine-second block.
 *
 * The readiness probe's own timeout is one second, so a single block of this
 * shape is already over budget by a factor of five before anything else on
 * the loop is counted. `F9` (probes answer before every other request stage,
 * landed at 0.3.190) cannot help: the stage never runs, because the loop
 * itself is stopped.
 *
 * ── THE FIX ──────────────────────────────────────────────────────────────
 * Do the waiting in JavaScript rather than in SQLite. Each attempt runs with
 * `busy_timeout = 0`, so it either takes the lock at once or fails at once --
 * bounded by the cost of the statement, never by the contention. Between
 * attempts we `await`, which hands the loop back: timers fire, sockets are
 * read, and the readiness probe is answered while we wait.
 *
 * The same reasoning, and the same `busy_timeout = 0` plus asynchronous poll,
 * is already used by `agents/auth-profiles/auth-store-transaction-lock.ts`
 * ("DatabaseSync busy waits block the runtime event loop. Poll asynchronously
 * instead so unrelated runtime work keeps moving."). This module is that
 * lesson applied to the ordinary application stores rather than to one
 * dedicated mutex file.
 *
 * Measured with the same probe: the cooperative wait sat out a nine-second
 * lock holder, the worst event-loop block over the whole wait was 1 ms, the
 * probe ticked 188 times during it, and the transaction then SUCCEEDED --
 * where the synchronous path had thrown. Nothing that works today stops: the
 * budget defaults to the same five seconds the pragma allowed, a busy that
 * outlives it raises the same `SQLITE_BUSY` the pragma raised, and any error
 * that is not a busy is rethrown on the first attempt, untouched.
 *
 * ── THE CONTRACT ON `run` ────────────────────────────────────────────────
 * `run` is retried, so it must be safe to run again after a busy failure.
 * `BEGIN IMMEDIATE` is what makes that true for the callers here: it takes
 * the write lock as its first act, so a transaction that fails busy has
 * failed before doing anything, and one whose `BEGIN` succeeded cannot then
 * fail busy. A `run` that writes outside a transaction does not qualify.
 */

import type { DatabaseSync } from "node:sqlite";

/**
 * `SQLITE_BUSY` (5) and `SQLITE_LOCKED` (6). `node:sqlite` puts the primary
 * result code on `errcode`; matching on it rather than on the message is what
 * `auth-store-transaction-lock.ts` does, and it survives a message the
 * library may reword ("database is locked", "database table is locked").
 */
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

type SqliteErrorWithCode = { errcode?: unknown };

/** Whether an error is SQLite refusing because someone else holds the lock. */
export function isSqliteBusyError(error: unknown): boolean {
  const code = (error as SqliteErrorWithCode | null | undefined)?.errcode;
  return code === SQLITE_BUSY || code === SQLITE_LOCKED;
}

/**
 * How long to keep retrying. The default matches the `busy_timeout = 5000`
 * every store sets, so the tolerance for contention is unchanged and only the
 * blocking is removed.
 */
export const DEFAULT_WRITE_SLOT_BUDGET_MS = 5_000;

/** First gap between attempts; doubles up to the cap. */
const INITIAL_BACKOFF_MS = 5;

/**
 * Cap on the gap between attempts.
 *
 * Deliberately short. SQLite's own busy handler retries far more eagerly than
 * a backoff does, so a lock that frees at the very end of the budget could be
 * caught by the pragma and missed by a poll that had backed off to hundreds
 * of milliseconds -- a write that succeeds today failing after the change,
 * which is the one outcome this must not produce. Fifty milliseconds keeps
 * the tail short while still costing at most twenty wake-ups a second.
 */
const MAX_BACKOFF_MS = 50;

export type RunSqliteWriteParams<T> = {
  /** The connection `run` writes through. Its busy timeout is set and restored. */
  db: DatabaseSync;
  /**
   * The connection's configured `busy_timeout`, restored after every attempt
   * so nothing outside this call sees a connection with the pragma cleared.
   */
  busyTimeoutMs: number;
  /** The write. Retried on a busy failure, so it must be safe to re-run. */
  run: () => T;
  /** Total time to keep retrying before giving up. */
  budgetMs?: number;
  /** Test seams. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
};

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function setBusyTimeout(db: DatabaseSync, ms: number): void {
  try {
    db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(ms))}`);
  } catch {
    // A closed connection is the caller's problem, raised by `run` itself
    // with a far better message than anything this line could add.
  }
}

/**
 * Run a write, waiting out a competing writer on the event loop's terms.
 *
 * Resolves with `run`'s value. Rejects with the last `SQLITE_BUSY` when the
 * budget is spent, and with any non-busy error on the attempt that raised it.
 */
export async function runSqliteWrite<T>(params: RunSqliteWriteParams<T>): Promise<T> {
  const {
    db,
    busyTimeoutMs,
    run,
    budgetMs = DEFAULT_WRITE_SLOT_BUDGET_MS,
    now = Date.now,
    sleep = defaultSleep,
    random = Math.random,
  } = params;

  const deadline = now() + Math.max(0, budgetMs);
  let backoff = INITIAL_BACKOFF_MS;

  for (;;) {
    // Zero, not the configured value: an attempt must cost the statement and
    // nothing else. This is the whole of the fix.
    setBusyTimeout(db, 0);
    try {
      const result = run();
      setBusyTimeout(db, busyTimeoutMs);
      return result;
    } catch (error) {
      setBusyTimeout(db, busyTimeoutMs);
      if (!isSqliteBusyError(error) || now() >= deadline) {
        throw error;
      }
    }
    // Jittered so that several handlers released by the same commit do not
    // all wake into the next attempt together and rebuild the convoy.
    await sleep(backoff + Math.floor(random() * backoff));
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
  }
}
