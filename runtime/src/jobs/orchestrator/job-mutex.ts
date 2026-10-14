/**
 * Per-job async mutex.
 *
 * Many tool handlers follow a read-modify-write pattern (listRuns → mutate →
 * saveRuns) that is not atomic. When multiple concurrent calls operate on the
 * same job, interleaved awaits cause lost updates -- the last writer wins and
 * silently drops every other caller's changes.
 *
 * `withJobLock` serialises async work per job ID so that only one
 * read-modify-write cycle runs at a time for a given job.
 */

import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

// ONE lock table per process, and the reason is the whole point of the module.
// The plugin loader evaluates every module behind a seam a second time, so a
// module-scoped Map gives the runtime's orchestrator one table and the job
// tools still inside the plugin another. Two callers mutating the same job
// would each hold "the" lock, neither would wait, and the interleaved
// read-modify-write is exactly the lost update this file exists to prevent --
// silently, and only under concurrency. `job-mutex.plugin-graph.test.ts`
// proves the two graphs share this table in both directions.
const locks = resolveGlobalSingleton(
  Symbol.for("player-one.jobs.orchestrator.job-locks"),
  () => new Map<string, Promise<void>>(),
);

/**
 * Execute `fn` while holding an exclusive async lock for `jobId`.
 * Concurrent callers for the same job queue behind the current holder.
 */
export async function withJobLock<T>(jobId: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(jobId) ?? Promise.resolve();

  let resolve!: () => void;
  const current = new Promise<void>((r) => {
    resolve = r;
  });
  locks.set(jobId, current);

  // Wait for the previous holder to finish
  await prev;

  try {
    return await fn();
  } finally {
    resolve();
    // Clean up if we are the last in the chain
    if (locks.get(jobId) === current) {
      locks.delete(jobId);
    }
  }
}

/**
 * Drop every queued lock. TEST ONLY, and deliberately NOT on the plugin-sdk
 * seam: the table is process-wide, so a plugin file that could clear it would
 * release a lock the runtime's orchestrator is mid-cycle on. `resetModules()`
 * hands a suite a fresh module but the same table, so a suite that needs a
 * clean one asks for it here.
 */
export function clearJobLocksForTests(): void {
  locks.clear();
}
