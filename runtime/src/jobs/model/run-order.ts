import type { Job, Run } from "../../orchestration/types.js";

/**
 * Reconcile the denormalised job run order with the authoritative run rows.
 *
 * `job.runs` preserves the intended display order, but it must not define
 * membership: older full-job saves could drop an ID while leaving the real run
 * intact. Keep known IDs in their recorded order, then append every untracked
 * run by creation time so no stored work is hidden.
 */
export function orderJobRuns(job: Pick<Job, "runs">, runs: readonly Run[]): Run[] {
  const byId = new Map(runs.map((run) => [run.id, run]));
  const seen = new Set<string>();
  const ordered: Run[] = [];

  for (const id of job.runs) {
    const run = byId.get(id);
    if (!run) {
      continue;
    }
    ordered.push(run);
    seen.add(id);
  }

  ordered.push(
    ...runs
      .filter((run) => !seen.has(run.id))
      .toSorted((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()),
  );
  return ordered;
}
